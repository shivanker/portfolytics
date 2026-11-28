/**
 * The at-rest canary guardrail (docs/PRIVACY_MODEL.md "Guardrail tests"). A file full of
 * unique canary values goes through the real import path (raw payload, preview, commit,
 * valuation rebuild); then every column of every table is dumped as text, bytea as hex, and
 * searched.
 *
 * - No private canary (amounts, quantities, prices, fees, the account's name and durable key,
 *   external ids, descriptions, the file name, CSV metadata) appears in any table, in plain
 *   text or as hex bytes. The models WP5b still has to encrypt (`notYetEncryptedModels()`)
 *   are left out of that assertion and listed, so the gap stays visible.
 * - Instrument canaries (name, ticker, ISIN, and the catalogue id) and the institution slug
 *   appear only in the shared catalogue tables (`sharedModels()`; the slug is also an alias
 *   source there), and are found there (a positive control showing the dump can see a value).
 *
 * All values are synthetic.
 */
import { AccountType, PrismaClient, RawPayloadKind, TransactionSource } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseTransactionsCsv } from "@/lib/import/csv";
import { commitImportBatch, createImportPreview } from "@/lib/ledger/ingestion";
import { storeRawPayload } from "@/lib/raw-payloads";
import { rebuildAfterLedgerChange } from "@/lib/valuation/jobs";
import { notYetEncryptedModels, sharedModels } from "@/lib/vault/manifest";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
if (new URL(testDatabaseUrl).pathname.replace(/^\//, "") !== "portfolytics_test") throw new Error("Refusing to run against a non-test database");

const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

const PRIVATE = {
  accountName: "Canary Account Name b6d0",
  durableKey: "canary-durable-key-0c4f",
  filename: "canary-file-name-3e8b.csv",
  externalBuy: "ext-canary-id-91c2",
  externalDeposit: "ext-canary-id-02d7",
  description: "Market buy canary-desc-6a1f",
  note: "metadata-canary-55e1",
  quantity: "13579.246813579",
  price: "86420.97531",
  total: "1173593871.0987",
  fee: "7.654321",
  deposit: "2468135797.53"
};

const INSTRUMENT = { name: "Canary Instrument Name 7f3a", ticker: "CNRYTKR", isin: "XS0CANARY001" };
const INSTITUTION = "canary-broker-slug-4d2e";

const CSV = [
  "Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),Total,Currency (Total),Fee,ID,Note",
  `Deposit,2024-03-01T09:00:00Z,,,,,,GBP,${PRIVATE.deposit},GBP,,${PRIVATE.externalDeposit},${PRIVATE.note}`,
  `${PRIVATE.description},2024-03-04T10:00:00Z,${INSTRUMENT.isin},${INSTRUMENT.ticker},${INSTRUMENT.name},${PRIVATE.quantity},${PRIVATE.price},GBP,${PRIVATE.total},GBP,${PRIVATE.fee},${PRIVATE.externalBuy},${PRIVATE.note}`
].join("\n");

type Dump = Map<string, string[]>;

async function dumpEveryTable(): Promise<Dump> {
  const tables = await prisma.$queryRaw<Array<{ name: string }>>`
    SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> '_prisma_migrations'
    ORDER BY table_name`;
  const dump: Dump = new Map();
  for (const { name } of tables) {
    // row_to_json renders every column as text; bytea becomes "\\x<hex>".
    const rows = await prisma.$queryRawUnsafe<Array<{ row: string }>>(`SELECT row_to_json(t)::text AS row FROM "${name}" t`);
    dump.set(name, rows.map((r) => r.row));
  }
  return dump;
}

/** The tables in which `value` appears, as text or as the hex of its UTF-8 bytes. */
function tablesContaining(dump: Dump, value: string): string[] {
  const hex = Buffer.from(value, "utf8").toString("hex");
  return [...dump.entries()].filter(([, rows]) => rows.some((row) => row.includes(value) || row.toLowerCase().includes(hex))).map(([table]) => table);
}

let dump: Dump;
let instrumentId: string;

beforeAll(async () => {
  await prisma.user.deleteMany({ where: { email: "at-rest-canary@example.test" } });
  const { user, vault } = await createVaultUser(prisma, { email: "at-rest-canary@example.test" });
  const raw = await storeRawPayload({ prisma, vault, kind: RawPayloadKind.CSV_TEXT, provider: INSTITUTION, sourceRef: PRIVATE.filename, content: CSV, metadata: { filename: PRIVATE.filename, note: PRIVATE.note } });
  const transactions = parseTransactionsCsv(CSV, {
    institutionSlug: INSTITUTION,
    accountName: PRIVATE.accountName,
    accountType: AccountType.ISA,
    accountCurrency: "GBP",
    durableAccountKey: PRIVATE.durableKey
  });
  const preview = await createImportPreview({ prisma, vault, filename: PRIVATE.filename, rawPayloadId: raw.id, provider: INSTITUTION, source: TransactionSource.CSV, transactions });
  const committed = await commitImportBatch(prisma, vault, preview.id);
  expect(committed.insertedCount).toBe(2);
  expect((await rebuildAfterLedgerChange(prisma, vault, { backfill: false })).valuation.status).toBe("BUILT");
  instrumentId = (await prisma.instrument.findFirstOrThrow({ where: { isin: INSTRUMENT.isin } })).id;
  void user;
  dump = await dumpEveryTable();
}, 60_000);

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: "at-rest-canary@example.test" } });
  await prisma.instrument.deleteMany({ where: { isin: INSTRUMENT.isin } });
  await prisma.institution.deleteMany({ where: { slug: INSTITUTION } });
  await prisma.$disconnect();
});

describe("at rest", () => {
  it("dumps every table the schema has", () => {
    for (const table of ["Account", "RawPayload", "ImportBatch", "ImportRow", "Transaction", "Instrument", "InstrumentAlias", "User"]) {
      expect(dump.get(table)?.length, table).toBeGreaterThan(0);
    }
  });

  it.each(Object.entries(PRIVATE))("no private canary (%s) appears in any table", (_field, value) => {
    const pending = new Set(notYetEncryptedModels());
    expect(tablesContaining(dump, value).filter((table) => !pending.has(table))).toEqual([]);
  });

  it("instrument canaries appear only in the shared catalogue, and are found there", () => {
    const shared = new Set(sharedModels());
    const pending = new Set(notYetEncryptedModels());
    for (const value of [INSTRUMENT.name, INSTRUMENT.ticker, INSTRUMENT.isin, instrumentId]) {
      const found = tablesContaining(dump, value);
      expect(found.length, value).toBeGreaterThan(0);
      expect(found.filter((table) => !shared.has(table) && !pending.has(table)), value).toEqual([]);
    }
  });

  it("the institution slug appears only in the shared catalogue (the broker, and alias sources)", () => {
    const shared = new Set(sharedModels());
    const pending = new Set(notYetEncryptedModels());
    const found = tablesContaining(dump, INSTITUTION);
    expect(found).toContain("Institution");
    expect(found.filter((table) => !shared.has(table) && !pending.has(table))).toEqual([]);
  });

  it("names the tables still stored in plaintext, which WP5b converts", () => {
    expect(notYetEncryptedModels()).toEqual(["BrokerSnapshotSet", "CashBalanceSnapshot", "PositionSnapshot", "ReconciliationItem", "ReconciliationRun", "UserInstrumentClassification", "ValuationSnapshot"]);
  });
});
