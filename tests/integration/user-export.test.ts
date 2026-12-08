/**
 * The user's own export (`streamUserExport`, `GET /api/export`): complete, decrypted for its
 * owner, exact, and nobody else's; streamed a page at a time, with the same text whatever the
 * page size. All values are synthetic.
 */
import { AccountType, PrismaClient, RawPayloadKind, TransactionSource } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import { parseTransactionsCsv } from "@/lib/import/csv";
import { USER_EXPORT_FORMAT, streamUserExport, type UserExportOptions } from "@/lib/export/user-export";
import { commitImportBatch, createImportPreview } from "@/lib/ledger/ingestion";
import { ingestManualSnapshot } from "@/lib/ledger/manual-snapshots";
import { runReconciliation } from "@/lib/ledger/reconciliation";
import { storeRawPayload } from "@/lib/raw-payloads";
import type { VaultContext } from "@/lib/vault/context";
import { saveClassification } from "@/lib/vault/repos/classifications";
import { saveListingChoice } from "@/lib/vault/repos/listing-choices";
import { listLedger } from "@/lib/vault/repos/transactions";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl || !isTestDatabase(new URL(testDatabaseUrl).pathname.replace(/^\//, ""))) {
  throw new Error("TEST_DATABASE_URL must point to the portfolytics_test database");
}
const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

const EMAILS = ["export-owner@example.test", "export-other@example.test"];
const CSV = [
  "Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),Total,Currency (Total),ID",
  "Deposit,2024-04-01T09:00:00Z,,,,,,GBP,1000.000000000001,GBP,exp-0",
  "Market buy,2024-04-02T10:00:00Z,XS0EXPORT000,EXPT,Export Example plc,3.5,100.123456,GBP,350.432096,GBP,exp-1"
].join("\n");

async function importCsv(vault: VaultContext, durableKey: string, filename: string) {
  const raw = await storeRawPayload({ prisma, vault, kind: RawPayloadKind.CSV_TEXT, provider: "export-broker", sourceRef: filename, content: CSV, metadata: { filename } });
  const transactions = parseTransactionsCsv(CSV, { institutionSlug: "export-broker", accountName: `Export ${durableKey}`, accountType: AccountType.ISA, accountCurrency: "GBP", durableAccountKey: durableKey });
  const preview = await createImportPreview({ prisma, vault, filename, rawPayloadId: raw.id, provider: "export-broker", source: TransactionSource.CSV, transactions });
  return commitImportBatch(prisma, vault, preview.id);
}

async function reset() {
  await prisma.user.deleteMany({ where: { email: { in: EMAILS } } });
  await prisma.instrument.deleteMany({ where: { isin: { in: ["XS0EXPORT000", "XS0EXPORT018"] } } });
  await prisma.institution.deleteMany({ where: { slug: "export-broker" } });
}

/** The whole streamed export as text. */
async function exportText(vault: VaultContext, options: UserExportOptions = {}): Promise<string> {
  let text = "";
  for await (const piece of streamUserExport(prisma, vault, options)) text += piece;
  return text;
}

let owner: VaultContext;
let other: VaultContext;
/** The owner's two listing choices' revisions as saved (a new choice's revision is random, `firstRevision`). */
let heldChoiceRevision: number;
let goneChoiceRevision: number;

beforeAll(async () => {
  await reset();
  owner = (await createVaultUser(prisma, { email: EMAILS[0] })).vault;
  other = (await createVaultUser(prisma, { email: EMAILS[1] })).vault;
  const batch = await importCsv(owner, "owner-isa", "owner-statement.csv");
  await importCsv(other, "other-isa", "other-statement.csv");
  const instrument = await prisma.instrument.findFirstOrThrow({ where: { isin: "XS0EXPORT000" } });
  const accountId = (await prisma.transaction.findFirstOrThrow({ where: { importBatchId: batch.id }, select: { accountId: true } })).accountId;
  await ingestManualSnapshot({
    prisma,
    vault: owner,
    accountId,
    content: JSON.stringify({ asOf: "2024-04-03T12:00:00.000Z", positions: [{ instrumentId: instrument.id, quantity: "3.5", marketValue: "360.25", currency: "GBP" }], cashBalances: [{ currency: "GBP", balance: "649.567904000001" }] })
  });
  await runReconciliation(prisma, owner);
  await saveClassification(prisma, owner, instrument.id, { assetClass: null, vehicle: null, sector: "ENERGY", region: null, country: null });
  // A listing choice for the held instrument, and one for an instrument the ledger no longer
  // holds (kept, and exported with its catalogue row).
  heldChoiceRevision = (await saveListingChoice(prisma, owner, { instrumentId: instrument.id, choice: { kind: "LISTING", provider: "yahoo", symbol: "EXPT.L" }, origin: "LOOKUP", checkAtChoice: "PASSED", chosenAt: new Date("2024-04-04T08:30:00.000Z"), expectedRevision: null })).revision;
  const gone = await prisma.instrument.create({ data: { name: "Export Former Holding plc", isin: "XS0EXPORT018", currency: "GBP" } });
  goneChoiceRevision = (await saveListingChoice(prisma, owner, { instrumentId: gone.id, choice: { kind: "NO_MARKET_DATA" }, origin: null, checkAtChoice: null, chosenAt: new Date("2024-04-05T08:30:00.000Z"), expectedRevision: null })).revision;
  await saveListingChoice(prisma, other, { instrumentId: instrument.id, choice: { kind: "LISTING", provider: "yahoo", symbol: "OTHRCHC" }, origin: "CANDIDATE", checkAtChoice: "PASSED", chosenAt: new Date("2024-04-06T08:30:00.000Z"), expectedRevision: null });
});

afterAll(async () => {
  await reset();
  await prisma.$disconnect();
});

describe("the user's export", () => {
  it("is complete, exact, and decrypted for its owner", async () => {
    const text = await exportText(owner);
    const exported = JSON.parse(text);
    expect(text).toBe(JSON.stringify(exported, null, 2)); // the same text a whole-document JSON.stringify gives
    expect(exported.format).toBe(USER_EXPORT_FORMAT);
    expect(exported.user).toMatchObject({ id: owner.userId, email: EMAILS[0] });
    expect(exported.accounts).toEqual([expect.objectContaining({ name: "Export owner-isa", durableKey: "export-broker:owner-isa", institution: { slug: "export-broker", name: expect.any(String) } })]);
    expect(exported.transactions.map((tx: { amount: string; quantity: string | null; price: string | null }) => [tx.amount, tx.quantity, tx.price])).toEqual([
      ["1000.000000000001", null, null],
      ["-350.432096", "3.5", "100.123456"]
    ]);
    expect(exported.rawPayloads.map((raw: { kind: string; content: string; sourceRef: string | null }) => [raw.kind, raw.sourceRef])).toEqual([
      ["CSV_TEXT", "owner-statement.csv"],
      ["MANUAL_JSON", expect.stringMatching(/^manual-snapshot:/)]
    ]);
    expect(exported.rawPayloads[0].content).toBe(CSV);
    expect(exported.importBatches).toHaveLength(1);
    expect(exported.importBatches[0].rows.map((row: { disposition: string }) => row.disposition)).toEqual(["NEW", "NEW"]);
    expect(exported.brokerEvidence).toHaveLength(1);
    expect(exported.brokerEvidence[0].positions).toEqual([{ instrumentId: expect.any(String), quantity: "3.5", marketValue: "360.25", currency: "GBP" }]);
    expect(exported.brokerEvidence[0].cashBalances).toEqual([{ currency: "GBP", balance: "649.567904000001" }]);
    expect(exported.reconciliationRuns).toHaveLength(1);
    expect(exported.reconciliationRuns[0].items.every((item: { brokerSnapshotSetId: string | null }) => item.brokerSnapshotSetId === exported.brokerEvidence[0].id)).toBe(true);
    expect(exported.classificationOverrides).toEqual([expect.objectContaining({ sector: "ENERGY" })]);
    expect(exported.transferDecisions).toEqual([]); // filled in tests/integration/own-transfers.test.ts
    const held = exported.instruments.find((i: { isin: string }) => i.isin === "XS0EXPORT000");
    const gone = exported.instruments.find((i: { isin: string }) => i.isin === "XS0EXPORT018");
    expect(
      exported.listingChoices
        .map((c: { instrumentId: string; choice: unknown; origin: string | null; checkAtChoice: string | null; chosenAt: string; revision: number }) => [c.instrumentId, c.choice, c.origin, c.checkAtChoice, c.chosenAt, c.revision])
        .sort((a: [string], b: [string]) => (a[0] === held.id ? -1 : b[0] === held.id ? 1 : 0))
    ).toEqual([
      [held.id, { kind: "LISTING", provider: "yahoo", symbol: "EXPT.L" }, "LOOKUP", "PASSED", "2024-04-04T08:30:00.000Z", heldChoiceRevision],
      [gone.id, { kind: "NO_MARKET_DATA" }, null, null, "2024-04-05T08:30:00.000Z", goneChoiceRevision]
    ]);
    expect(exported.instruments.map((i: { isin: string }) => i.isin).sort()).toEqual(["XS0EXPORT000", "XS0EXPORT018"]);
  });

  it("holds nothing of another user's and no key material", async () => {
    const text = await exportText(owner);
    expect(text).not.toContain(other.userId);
    expect(text).not.toContain("other-statement.csv");
    expect(text).not.toContain("other-isa");
    expect(text).not.toContain("OTHRCHC");
    for (const field of ["passwordWrappedDataKey", "recoveryWrappedDataKey", "wrappedPrivateKey", "authVerifierHash", "kdfSalt", "inputsHash"]) expect(text).not.toContain(field);
    for (const key of [owner.keys.payloadKey, owner.keys.indexKey, owner.keys.privateKeyWrappingKey]) {
      expect(text).not.toContain(key.toString("hex"));
      expect(text).not.toContain(key.toString("base64"));
    }
  });

  it("is the same document whatever the page size, with the ledger in ledger order", async () => {
    const now = () => new Date("2024-05-01T00:00:00.000Z");
    const whole = await exportText(owner, { now });
    for (const pageSize of [1, 2, 3]) expect(await exportText(owner, { now, pageSize, chunkChars: 1 })).toBe(whole);
    const exported = JSON.parse(whole);
    expect(exported.transactions.map((tx: { id: string }) => tx.id)).toEqual((await listLedger(prisma, owner)).map((tx) => tx.id));
    expect(exported.exportedAt).toBe("2024-05-01T00:00:00.000Z");
  });
});
