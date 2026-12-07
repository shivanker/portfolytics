/**
 * Interactive Brokers statements through the upload flow against Postgres (WP13): an option and a
 * mutual fund commit and reconcile, a ticker renamed between statements resolves to the same
 * catalogue instrument by its contract id, and a statement that does not open where the
 * account's previous statement ended is warned about. Every statement is synthetic.
 */
import { PrismaClient, RawPayloadKind, TransactionSource } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import { readStatementSummary } from "@/lib/import/statement-summary";
import { previewStatementUpload } from "@/lib/import/statements";
import { commitImportBatch, createImportPreview, rollbackImportBatch } from "@/lib/ledger/ingestion";
import { storeRawPayload } from "@/lib/raw-payloads";
import type { JsonValue } from "@/lib/vault/repos/json";
import { getImportBatch, markImportCommitted } from "@/lib/vault/repos/import-batches";
import { findInstrumentByIdentity } from "@/lib/ledger/instruments";
import { runReconciliation } from "@/lib/ledger/reconciliation";
import { getLedgerHoldings } from "@/lib/ledger/holdings";
import type { VaultContext } from "@/lib/vault/context";
import { listLedger } from "@/lib/vault/repos/transactions";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl || !isTestDatabase(new URL(testDatabaseUrl).pathname.replace(/^\//, ""))) {
  throw new Error("TEST_DATABASE_URL must point to the portfolytics_test database");
}
const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

const EMAIL_PREFIX = "ibkr-statements-";
const CONIDS = ["910001", "910002", "910003"];

/** A synthetic statement of account U9100001 (base USD) for the given period and body. */
function statement(period: string, body: string[]): string {
  return [
    "Statement,Header,Field Name,Field Value",
    "Statement,Data,Title,Activity Statement",
    `Statement,Data,Period,"${period}"`,
    "Account Information,Header,Field Name,Field Value",
    "Account Information,Data,Account,U9100001",
    "Account Information,Data,Base Currency,USD",
    ...body
  ].join("\n");
}

const OPTION_INFO = [
  "Financial Instrument Information,Header,Asset Category,Symbol,Description,Conid,Underlying,Listing Exch,Multiplier,Expiry,Delivery Month,Type,Strike,Code",
  "Financial Instrument Information,Data,Equity and Index Options,XYZ   250620C00050000,XYZ 20JUN25 50 C,910002,XYZ,CBOE,100,2025-06-20,2025-06,C,50,"
];
const FUND_INFO = [
  "Financial Instrument Information,Header,Asset Category,Symbol,Description,Conid,Security ID,Underlying,Listing Exch,Multiplier,Code",
  "Financial Instrument Information,Data,Mutual Funds,FNDX,SYNTHETIC GLOBAL FUND ACC,910003,IE0000000012,FNDX,,1,"
];
const stockInfo = (symbols: string) => [
  "Financial Instrument Information,Header,Asset Category,Symbol,Description,Conid,Security ID,Underlying,Listing Exch,Multiplier,Type,Code",
  `Financial Instrument Information,Data,Stocks,"${symbols}",SYNTHETIC TRADING CORP,910001,US0000000001,,NASDAQ,1,COMMON,`
];

/** Opens with nothing; buys 10 shares, one call option contract of 100, and 5 fund units. */
const FIRST = statement("January 1, 2025 - March 31, 2025", [
  "Cash Report,Header,Currency Summary,Currency,Total,Securities,Futures",
  "Cash Report,Data,Starting Cash,USD,0,0,0",
  "Cash Report,Data,Ending Cash,USD,8648,8648,0",
  "Deposits & Withdrawals,Header,Currency,Settle Date,Description,Amount",
  "Deposits & Withdrawals,Data,USD,2025-01-02,Electronic Fund Transfer,10000",
  "Trades,Header,DataDiscriminator,Asset Category,Currency,Symbol,Date/Time,Quantity,T. Price,C. Price,Proceeds,Comm/Fee,Basis,Code",
  'Trades,Data,Order,Stocks,USD,OLDT,"2025-01-06, 10:00:00",10,100,100,-1000,-1,1001,O',
  'Trades,Data,Order,Equity and Index Options,USD,XYZ 20JUN25 50 C,"2025-01-07, 11:00:00",1,2.5,2.5,-250,-1,251,O',
  "Trades,Header,DataDiscriminator,Asset Category,Currency,Symbol,Trade Date,Quantity,T. Price,C. Price,Proceeds,Comm/Fee,Basis,Code",
  "Trades,Data,Order,Mutual Funds,USD,FNDX,2025-01-08,5,20,20,-100,0,100,O",
  "Open Positions,Header,DataDiscriminator,Asset Category,Currency,Symbol,Quantity,Mult,Value",
  "Open Positions,Data,Summary,Stocks,USD,OLDT,10,1,1050",
  "Open Positions,Data,Summary,Equity and Index Options,USD,XYZ 20JUN25 50 C,1,100,300",
  "Open Positions,Data,Summary,Mutual Funds,USD,FNDX,5,1,105",
  ...stockInfo("OLDT"),
  ...OPTION_INFO,
  ...FUND_INFO
]);

/** The next quarter: the stock is renamed to NEWT (same contract id), nothing trades. */
function second(options: { period?: string; openingCash?: string } = {}): string {
  const cash = options.openingCash ?? "8648";
  return statement(options.period ?? "April 1, 2025 - June 30, 2025", [
    "Cash Report,Header,Currency Summary,Currency,Total,Securities,Futures",
    `Cash Report,Data,Starting Cash,USD,${cash},${cash},0`,
    `Cash Report,Data,Ending Cash,USD,${cash},${cash},0`,
    "Mark-to-Market Performance Summary,Header,Asset Category,Symbol,Prior Quantity,Current Quantity,Prior Price",
    "Mark-to-Market Performance Summary,Data,Stocks,NEWT,10,10,105",
    "Mark-to-Market Performance Summary,Data,Equity and Index Options,XYZ 20JUN25 50 C,1,1,3",
    "Mark-to-Market Performance Summary,Data,Mutual Funds,FNDX,5,5,21",
    "Open Positions,Header,DataDiscriminator,Asset Category,Currency,Symbol,Quantity,Mult,Value",
    "Open Positions,Data,Summary,Stocks,USD,NEWT,10,1,1100",
    "Open Positions,Data,Summary,Equity and Index Options,USD,XYZ 20JUN25 50 C,1,100,320",
    "Open Positions,Data,Summary,Mutual Funds,USD,FNDX,5,1,110",
    ...stockInfo("OLDT, NEWT"),
    ...OPTION_INFO,
    ...FUND_INFO
  ]);
}

let vault: VaultContext;
let userCounter = 0;

async function cleanUp() {
  await prisma.user.deleteMany({ where: { email: { startsWith: EMAIL_PREFIX } } });
  await prisma.instrument.deleteMany({ where: { aliases: { some: { source: "ibkr", aliasType: "conid", aliasValue: { in: CONIDS } } } } });
}

const upload = (content: string, fileName: string) => previewStatementUpload(prisma, vault, { content, fileName });

/** The user's ledger rows, each with its catalogue instrument. */
async function ledgerWithInstruments() {
  const ledger = await listLedger(prisma, vault);
  const ids = ledger.map((tx) => tx.instrumentId).filter((id): id is string => id !== null);
  const instruments = new Map((await prisma.instrument.findMany({ where: { id: { in: ids } } })).map((instrument) => [instrument.id, instrument]));
  return ledger.map((tx) => ({ ...tx, instrument: tx.instrumentId ? (instruments.get(tx.instrumentId) ?? null) : null }));
}

beforeAll(cleanUp);
beforeEach(async () => {
  await cleanUp();
  userCounter += 1;
  vault = (await createVaultUser(prisma, { email: `${EMAIL_PREFIX}${userCounter}-${Date.now()}@example.test` })).vault;
});
afterAll(async () => {
  await cleanUp();
  await prisma.$disconnect();
});

describe("Interactive Brokers options, funds, and renamed tickers", () => {
  it("commits an option in contracts times its multiplier and a fund by its ISIN, and reconciles them with the statement", async () => {
    const preview = await upload(FIRST, "first.csv");
    expect(preview.heldOut).toEqual([]);
    expect(preview.selfCheck?.passed).toBe(true);
    await commitImportBatch(prisma, vault, preview.id);

    const ledger = await ledgerWithInstruments();
    const option = ledger.find((tx) => tx.instrument?.assetType === "option")!;
    expect(option).toMatchObject({ type: "BUY", currency: "USD" });
    expect([option.quantity?.toFixed(), option.price?.toFixed(), option.amount.toFixed()]).toEqual(["100", "2.5", "-251"]);
    expect(option.instrument).toMatchObject({ symbol: null, isin: null, name: "XYZ 20JUN25 50 C" });
    const fund = ledger.find((tx) => tx.instrument?.assetType === "fund")!;
    expect(fund.instrument).toMatchObject({ symbol: "FNDX", isin: "IE0000000012", name: "SYNTHETIC GLOBAL FUND ACC" });

    const holdings = await getLedgerHoldings(prisma, vault);
    expect(holdings.cash.map((c) => [c.currency, c.balance.toFixed()])).toEqual([["USD", "8648"]]);
    const run = await runReconciliation(prisma, vault);
    expect(run.status).toBe("MATCHED");
  });

  it("resolves a ticker renamed between statements to the same instrument, and warns of nothing when the next statement opens where the last ended", async () => {
    await commitImportBatch(prisma, vault, (await upload(FIRST, "first.csv")).id);
    const before = (await ledgerWithInstruments()).find((tx) => tx.instrument?.symbol === "OLDT")!.instrumentId;

    const next = await upload(second(), "second.csv");
    expect(next.heldOut).toEqual([]);
    expect(next.selfCheck?.passed).toBe(true);
    expect(next.warnings).toEqual([]);
    await commitImportBatch(prisma, vault, next.id);

    const lookup = await findInstrumentByIdentity(prisma, {
      symbol: "NEWT",
      exchange: "NASDAQ",
      aliases: [{ source: "ibkr", aliasType: "conid", aliasValue: "910001" }]
    });
    expect(lookup).toMatchObject({ status: "RESOLVED", instrumentId: before });
    // The second statement's evidence names the renamed instrument, and still matches the ledger.
    const run = await runReconciliation(prisma, vault);
    expect(run.status).toBe("MATCHED");
  });

  it("warns when the next statement does not open where the account's previous statement ended, or leaves days between them", async () => {
    await commitImportBatch(prisma, vault, (await upload(FIRST, "first.csv")).id);

    const differs = await upload(second({ openingCash: "8000" }), "second.csv");
    expect(differs.warnings).toEqual([
      'This statement does not open where the previous statement of "Interactive Brokers U9100001" (2025-01-01 to 2025-03-31) ended: USD cash ended at 8648 and opens at 8000. Check that both files belong to this account and that nothing between them is missing.'
    ]);

    const gap = await upload(second({ period: "April 7, 2025 - June 30, 2025" }), "later.csv");
    expect(gap.warnings).toEqual([
      'The previous statement of "Interactive Brokers U9100001" ends on 2025-03-31, but this one starts on 2025-04-07, so rows from the days between are missing. Each statement should start the day after the last one ends.'
    ]);
  });

  it("compares the opening with the previous statement's evidence the ledger accepted, not evidence that conflicted with it", async () => {
    await commitImportBatch(prisma, vault, (await upload(FIRST, "first.csv")).id);
    // A narrower statement of March ending on the same day with other cash: its evidence
    // conflicts with the stored set, so it is never stored.
    const march = statement("March 1, 2025 - March 31, 2025", [
      "Cash Report,Header,Currency Summary,Currency,Total,Securities,Futures",
      "Cash Report,Data,Starting Cash,USD,9000,9000,0",
      "Cash Report,Data,Ending Cash,USD,9100,9100,0",
      "Deposits & Withdrawals,Header,Currency,Settle Date,Description,Amount",
      "Deposits & Withdrawals,Data,USD,2025-03-14,Electronic Fund Transfer,100",
      "Mark-to-Market Performance Summary,Header,Asset Category,Symbol,Prior Quantity,Current Quantity,Prior Price",
      "Mark-to-Market Performance Summary,Data,Stocks,OLDT,10,10,100",
      "Mark-to-Market Performance Summary,Data,Equity and Index Options,XYZ 20JUN25 50 C,1,1,3",
      "Mark-to-Market Performance Summary,Data,Mutual Funds,FNDX,5,5,21",
      "Open Positions,Header,DataDiscriminator,Asset Category,Currency,Symbol,Quantity,Mult,Value",
      "Open Positions,Data,Summary,Stocks,USD,OLDT,10,1,1050",
      "Open Positions,Data,Summary,Equity and Index Options,USD,XYZ 20JUN25 50 C,1,100,300",
      "Open Positions,Data,Summary,Mutual Funds,USD,FNDX,5,1,105",
      ...stockInfo("OLDT"),
      ...OPTION_INFO,
      ...FUND_INFO
    ]);
    const overlapping = await upload(march, "march.csv");
    await commitImportBatch(prisma, vault, overlapping.id);
    const stored = readStatementSummary((await getImportBatch(prisma, vault, overlapping.id))!.statement)!;
    expect(stored.evidence.map((ev) => ev.result?.disposition)).toEqual(["CONFLICT"]);

    // The next statement opens where the accepted evidence ended: nothing to warn about.
    expect((await upload(second(), "second.csv")).warnings).toEqual([]);
    expect((await upload(second({ openingCash: "9100" }), "second-again.csv")).warnings).toEqual([
      'This statement does not open where the previous statement of "Interactive Brokers U9100001" (2025-01-01 to 2025-03-31) ended: USD cash ended at 8648 and opens at 9100. Check that both files belong to this account and that nothing between them is missing.'
    ]);
  });

  it("refuses a statement for an account holding one imported under the earlier trade identities, until it is rolled back", async () => {
    const first = await upload(FIRST, "first.csv");
    await commitImportBatch(prisma, vault, first.id);
    // A batch committed under summary version 2, as an import made before trades were identified by contract id would be.
    const raw = await storeRawPayload({ prisma, vault, kind: RawPayloadKind.CSV_TEXT, provider: "ibkr-statement", content: "an older statement" });
    const summary = { ...readStatementSummary((await getImportBatch(prisma, vault, first.id))!.statement)!, version: 2 as const, evidence: [] };
    const old = await createImportPreview({ prisma, vault, filename: "old.csv", rawPayloadId: raw.id, provider: "ibkr-statement", source: TransactionSource.CSV, transactions: [], statement: summary as unknown as JsonValue });
    // Committed by the earlier code: today's commit refuses a batch staged under earlier rules.
    await markImportCommitted(prisma, vault, old.id, { insertedCount: 0, duplicateCount: 0, conflictCount: 0, errorCount: 0 });

    await expect(upload(second(), "second.csv")).rejects.toMatchObject({ status: 409, message: expect.stringContaining("made before the importer changed how it identifies rows (old.csv)") });
    await rollbackImportBatch(prisma, vault, old.id);
    await expect(upload(second(), "second.csv")).resolves.toMatchObject({ warnings: [] });
  });
});
