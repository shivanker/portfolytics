/**
 * The field manifest guardrail (docs/PRIVACY_MODEL.md "Guardrail tests"): every stored field
 * of every Prisma model is classified, nothing is classified that the schema lacks, and each
 * class fits its column. Also checks that the lint rule's list of vault-only models is the
 * manifest's list of converted models.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { convertedPrivateModels, indexOnlyPrivateModels, sharedModels, VAULT_MANIFEST } from "@/lib/vault/manifest";

type SchemaField = { name: string; type: string; optional: boolean; list: boolean };

function parseSchema(text: string): { models: Map<string, SchemaField[]>; enums: Set<string> } {
  const enums = new Set([...text.matchAll(/^enum\s+(\w+)\s*\{/gm)].map((match) => match[1]));
  const blocks = [...text.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)];
  const modelNames = new Set(blocks.map((match) => match[1]));
  const models = new Map<string, SchemaField[]>();
  for (const [, name, body] of blocks) {
    const fields: SchemaField[] = [];
    for (const raw of body.split("\n")) {
      const line = raw.replace(/\/\/.*$/, "").trim();
      if (!line || line.startsWith("@@")) continue;
      const match = /^(\w+)\s+(\w+)(\[\])?(\?)?/.exec(line);
      if (!match) continue;
      const [, fieldName, type, list, optional] = match;
      if (modelNames.has(type)) continue; // a relation field: no column of its own
      fields.push({ name: fieldName, type, optional: Boolean(optional), list: Boolean(list) });
    }
    models.set(name, fields);
  }
  return { models, enums };
}

const schema = parseSchema(fs.readFileSync(path.join(process.cwd(), "prisma/schema.prisma"), "utf8"));

describe("vault manifest", () => {
  it("parses a schema with models and fields", () => {
    expect(schema.models.size).toBeGreaterThan(20);
    expect(schema.models.get("User")?.some((field) => field.name === "email")).toBe(true);
  });

  it("classifies every model in the schema and no other", () => {
    expect(Object.keys(VAULT_MANIFEST).sort()).toEqual([...schema.models.keys()].sort());
  });

  it.each([...schema.models.keys()])("classifies every field of %s and no other", (model) => {
    const fields = schema.models.get(model)!.map((field) => field.name).sort();
    expect(Object.keys(VAULT_MANIFEST[model].fields).sort()).toEqual(fields);
  });

  it("gives every metadata and index field a reason", () => {
    for (const [model, entry] of Object.entries(VAULT_MANIFEST)) {
      for (const [field, classification] of Object.entries(entry.fields)) {
        if (classification.class === "metadata" || classification.class === "index") {
          expect(classification.reason.trim().length, `${model}.${field}`).toBeGreaterThan(0);
        }
      }
    }
  });

  it("uses classes that fit the model kind and the column type", () => {
    for (const [model, entry] of Object.entries(VAULT_MANIFEST)) {
      const columns = new Map(schema.models.get(model)!.map((field) => [field.name, field]));
      for (const [field, classification] of Object.entries(entry.fields)) {
        const where = `${model}.${field}`;
        const column = columns.get(field)!;
        if (entry.kind === "shared") expect(classification.class, where).toBe("shared");
        if (entry.kind === "private") expect(["metadata", "index", "private"], where).toContain(classification.class);
        if (classification.class === "private") expect(column.type, where).toBe("Bytes");
        if (classification.class === "index") expect(column.type, where).toBe("String");
        if (classification.class === "private" && "sealed" in classification && classification.sealed) {
          expect(classification.sealed.length, where).toBeGreaterThan(0);
        }
      }
    }
  });

  it("keeps money, quantities, and free text out of the plaintext columns of converted models", () => {
    for (const model of convertedPrivateModels()) {
      for (const field of schema.models.get(model)!) {
        const classification = VAULT_MANIFEST[model].fields[field.name];
        if (classification.class !== "metadata") continue;
        expect(["Decimal", "Json"], `${model}.${field.name}`).not.toContain(field.type);
      }
    }
  });

  it("lists the vault-only models in the lint rule exactly as the manifest does", () => {
    const config = fs.readFileSync(path.join(process.cwd(), "eslint.config.mjs"), "utf8");
    const match = /const VAULT_ONLY_MODELS = \[([^\]]*)\]/.exec(config);
    expect(match).not.toBeNull();
    const listed = [...match![1].matchAll(/"(\w+)"/g)].map((m) => m[1]).sort();
    expect(listed).toEqual([...convertedPrivateModels(), ...indexOnlyPrivateModels()].sort());
  });

  it("seals every private model that holds a user's rows; only the account row, its sessions, and its preferences have no sealed column", () => {
    const privateModels = Object.entries(VAULT_MANIFEST).filter(([, entry]) => entry.kind === "private").map(([model]) => model).sort();
    // The user and session rows hold wrapped keys (private, opening nothing without the user's
    // secret or the session cookie's key), not sealed payloads.
    // A link's ends hold only the blind index the link row already carries, for the database's
    // one-link-per-row rule.
    expect(privateModels.filter((model) => !convertedPrivateModels().includes(model))).toEqual(["Session", "TransferLinkEnd", "User", "UserAnalyticsSettings"]);
    expect(indexOnlyPrivateModels()).toEqual(["TransferLinkEnd"]);
    expect(convertedPrivateModels()).toEqual([
      "Account",
      "BrokerSnapshotSet",
      "ImportBatch",
      "ImportRow",
      "RawPayload",
      "ReconciliationRun",
      "Transaction",
      "TransferDecision",
      "UserInstrumentClassification",
      "UserListingChoice",
      "ValuationSnapshot"
    ]);
  });

  // Review guardrail gap: a new field on a shared model could hold user-derived data (finding 1
  // passed every other check). Every free-text and JSON field of a shared model names where its
  // value comes from, and none comes from a user's private data.
  it("names the source of every String and Json field of a shared model, and none is derived from a user", () => {
    const allowed = ["provider", "operator", "statement", "system", "need"];
    const checked: string[] = [];
    for (const model of sharedModels()) {
      for (const field of schema.models.get(model)!) {
        const classification = VAULT_MANIFEST[model].fields[field.name] as { class: string; source?: string };
        const where = `${model}.${field.name}`;
        if (field.type === "String" || field.type === "Json") {
          expect(classification.source, `${where} names no source`).toBeDefined();
          expect(allowed, `${where} is derived from a user`).toContain(classification.source);
          checked.push(where);
        } else {
          expect(classification.source, `${where} holds no text, so it names no source`).toBeUndefined();
        }
      }
    }
    expect(checked).toEqual(expect.arrayContaining(["InstrumentMarketLink.candidates", "InstrumentMarketLink.providerHints", "MarketDataFetch.report", "Instrument.name"]));
  });

  it("names the shared catalogue tables", () => {
    expect(sharedModels()).toEqual([
      "Benchmark",
      "FxCurrencyNeed",
      "FxRate",
      "Institution",
      "Instrument",
      "InstrumentAlias",
      "InstrumentMarketLink",
      "InstrumentMarketNeed",
      "ListingNeed",
      "ListingSuggestion",
      "LiveFxRate",
      "MarketDataFetch",
      "MarketPrice",
      "MarketQuote",
      "MarketSplit",
      "MarketSymbol"
    ]);
  });
});
