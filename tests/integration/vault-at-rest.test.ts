/**
 * The at-rest canary guardrail (docs/PRIVACY_MODEL.md "Guardrail tests"). Files and documents
 * full of unique canary values go through the real paths (raw payload, preview, commit,
 * manual broker evidence, a reconciliation run, a classification override, analytics
 * settings, a valuation rebuild); then every column of every table is dumped as text, bytea as
 * hex, and searched. Nothing is excluded.
 *
 * - No private canary appears in any table, in plain text or as hex bytes: the uploaded file's
 *   amounts, quantities, prices, fees, account name and durable key, external ids,
 *   descriptions, file name, and CSV metadata; the broker evidence's quantities, market values,
 *   and cash balances, from a manual document and from an uploaded activity statement (its
 *   account number, ending positions and cash, held-out row, and file name, through the
 *   statement upload and commit path); the reconciliation results' deltas; the classification override's
 *   fields; and the valuation figures. Each derived canary is first found by decrypting through
 *   its repository (a positive control showing it exists), then searched for in the dump.
 * - Instrument canaries (name, ticker, ISIN, and the catalogue id) appear only in the shared
 *   catalogue tables (`sharedModels()`), and are found there (a positive control showing the
 *   dump can see a value). The institution slug the user gave appears in no table at all, and
 *   no catalogue row carries a time finer than a day. The valuation issues name the
 *   instrument, so this also covers issue text.
 * - A listing choice (WP28): the chosen listing's symbol appears only in the shared tables (the
 *   listing row), and the listing's need (`ListingNeed`) carries no user id and day dates only.
 * - Every private table holds rows, so none is checked vacuously.
 *
 * All values are synthetic.
 */
import { AccountType, PrismaClient, RawPayloadKind, TransactionSource } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import { updateAnalyticsSettings } from "@/lib/analytics/services/mutations";
import { parseTransactionsCsv } from "@/lib/import/csv";
import { commitImportBatch, createImportPreview } from "@/lib/ledger/ingestion";
import { readStatementSummary } from "@/lib/import/statement-summary";
import { previewStatementUpload } from "@/lib/import/statements";
import { getImportBatch } from "@/lib/vault/repos/import-batches";
import { ingestManualSnapshot } from "@/lib/ledger/manual-snapshots";
import { runReconciliation } from "@/lib/ledger/reconciliation";
import { storeRawPayload } from "@/lib/raw-payloads";
import { rebuildAfterLedgerChange } from "@/lib/valuation/jobs";
import { decodeAllRows } from "@/lib/valuation/snapshot";
import { readSnapshotBlobs, readSnapshotState } from "@/lib/valuation/snapshot-store";
import type { VaultContext } from "@/lib/vault/context";
import { isCatalogueInstitution } from "@/lib/ledger/institutions";
import { sharedModels, VAULT_MANIFEST } from "@/lib/vault/manifest";
import { listSnapshotSets } from "@/lib/vault/repos/broker-evidence";
import { listClassifications, saveClassification } from "@/lib/vault/repos/classifications";
import { listListingChoices, saveListingChoice } from "@/lib/vault/repos/listing-choices";
import { listReconciliationRuns } from "@/lib/vault/repos/reconciliation-runs";
import { createVaultUser } from "./helpers/vault-user";
import { seedTransaction } from "./helpers/ledger-seed";
import { recordTransferDecisions } from "@/lib/ledger/transfer-links";
import { listTransferDecisions } from "@/lib/vault/repos/transfer-decisions";
import { listLedger } from "@/lib/vault/repos/transactions";
import { createSession } from "@/lib/security/session-store";
import { generateDataKey } from "@/lib/vault/crypto";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
if (!isTestDatabase(new URL(testDatabaseUrl).pathname.replace(/^\//, ""))) throw new Error("Refusing to run against a non-test database");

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
  deposit: "2468135797.53",
  // Broker evidence (the manual document) and the classification override.
  brokerQuantity: "24680.135791357",
  brokerMarketValue: "1357924680.1234",
  brokerCash: "97531.864208642",
  overrideSector: "canary-sector-7d21",
  overrideRegion: "canary-region-3a90",
  // An uploaded activity statement and the evidence it states.
  statementAccount: "UCNRY50617",
  statementFile: "canary-statement-file-a41c.csv",
  statementDeposit: "6802461357.91",
  statementQuantity: "31415.926535897",
  statementValue: "2718281828.4591",
  statementHeldOut: "canary-held-out-cell-77b3",
  statementDescription: "canary-statement-desc-1e5d",
  // The next statement: an opening that differs from the first one's ending (so the upload warns),
  // a contract id and an exchange that are not of their shape (so their rows are held out), and an
  // option whose description is free text (never its catalogue name).
  nextStatementFile: "canary-next-statement-file-0b6d.csv",
  nextOpening: "5791357913.57",
  rejectedConid: "canary-conid-text-6e21",
  rejectedExchange: "CANARY EXCH 8F12",
  optionDescription: "CANARY OPTION NOTE 3D9A",
  // A withdrawal matching the statement's deposit, linked as a transfer between the accounts.
  transferDedupKey: "canary-transfer-dedup-5b3e"
};

/** A listing the user chose for the uploaded instrument (shared reference data: a provider symbol). */
const CHOSEN_SYMBOL = "CNRYCHS.L";

const STATEMENT_INSTRUMENT = { name: "Canary Statement Holding 9c04", symbol: "CNRYSTM", isin: "XS0CANARY022" };

const STATEMENT = [
  "Statement,Header,Field Name,Field Value",
  "Statement,Data,Title,Activity Statement",
  'Statement,Data,Period,"March 1, 2024 - March 31, 2024"',
  "Account Information,Header,Field Name,Field Value",
  `Account Information,Data,Account,${PRIVATE.statementAccount}`,
  "Account Information,Data,Base Currency,GBP",
  "Cash Report,Header,Currency Summary,Currency,Total",
  "Cash Report,Data,Starting Cash,GBP,0",
  `Cash Report,Data,Ending Cash,GBP,${PRIVATE.statementDeposit}`,
  "Open Positions,Header,DataDiscriminator,Asset Category,Currency,Symbol,Quantity,Mult,Value",
  `Open Positions,Data,Summary,Stocks,GBP,${STATEMENT_INSTRUMENT.symbol},${PRIVATE.statementQuantity},1,${PRIVATE.statementValue}`,
  "Deposits & Withdrawals,Header,Currency,Settle Date,Description,Amount",
  `Deposits & Withdrawals,Data,GBP,2024-03-06,${PRIVATE.statementDescription},${PRIVATE.statementDeposit}`,
  "Unknown Canary Section,Header,Value",
  `Unknown Canary Section,Data,${PRIVATE.statementHeldOut}`,
  "Financial Instrument Information,Header,Asset Category,Symbol,Description,Conid,Security ID,Underlying,Listing Exch,Multiplier,Type,Code",
  `Financial Instrument Information,Data,Stocks,${STATEMENT_INSTRUMENT.symbol},${STATEMENT_INSTRUMENT.name},987650099,${STATEMENT_INSTRUMENT.isin},${STATEMENT_INSTRUMENT.symbol},LSE,1,COMMON,`
].join("\n");

const OPTION_CONID = "987650098";

const NEXT_STATEMENT = [
  "Statement,Header,Field Name,Field Value",
  "Statement,Data,Title,Activity Statement",
  'Statement,Data,Period,"April 1, 2024 - April 30, 2024"',
  "Account Information,Header,Field Name,Field Value",
  `Account Information,Data,Account,${PRIVATE.statementAccount}`,
  "Account Information,Data,Base Currency,GBP",
  "Cash Report,Header,Currency Summary,Currency,Total",
  `Cash Report,Data,Starting Cash,GBP,${PRIVATE.nextOpening}`,
  "Cash Report,Data,Ending Cash,GBP,5791357903.57",
  "Trades,Header,DataDiscriminator,Asset Category,Currency,Symbol,Date/Time,Quantity,T. Price,C. Price,Proceeds,Comm/Fee,Basis,Code",
  `Trades,Data,Order,Equity and Index Options,GBP,${PRIVATE.optionDescription},"2024-04-10, 11:00:00",1,0.1,0.1,-10,0,10,O`,
  "Mark-to-Market Performance Summary,Header,Asset Category,Symbol,Prior Quantity,Current Quantity,Prior Price",
  `Mark-to-Market Performance Summary,Data,Stocks,${STATEMENT_INSTRUMENT.symbol},${PRIVATE.statementQuantity},${PRIVATE.statementQuantity},1`,
  "Open Positions,Header,DataDiscriminator,Asset Category,Currency,Symbol,Quantity,Mult,Value",
  `Open Positions,Data,Summary,Stocks,GBP,${STATEMENT_INSTRUMENT.symbol},${PRIVATE.statementQuantity},1,${PRIVATE.statementValue}`,
  "Open Positions,Data,Summary,Stocks,GBP,CNRYRJC,5,1,50",
  "Open Positions,Data,Summary,Stocks,GBP,CNRYRJX,7,1,70",
  `Open Positions,Data,Summary,Equity and Index Options,GBP,${PRIVATE.optionDescription},1,100,10`,
  "Financial Instrument Information,Header,Asset Category,Symbol,Description,Conid,Security ID,Underlying,Listing Exch,Multiplier,Type,Code",
  `Financial Instrument Information,Data,Stocks,${STATEMENT_INSTRUMENT.symbol},${STATEMENT_INSTRUMENT.name},987650099,${STATEMENT_INSTRUMENT.isin},${STATEMENT_INSTRUMENT.symbol},LSE,1,COMMON,`,
  `Financial Instrument Information,Data,Stocks,CNRYRJC,CANARY REJECTED ONE,${PRIVATE.rejectedConid},,CNRYRJC,LSE,1,COMMON,`,
  `Financial Instrument Information,Data,Stocks,CNRYRJX,CANARY REJECTED TWO,987650097,,CNRYRJX,${PRIVATE.rejectedExchange},1,COMMON,`,
  "Financial Instrument Information,Header,Asset Category,Symbol,Description,Conid,Underlying,Listing Exch,Multiplier,Expiry,Delivery Month,Type,Strike,Code",
  `Financial Instrument Information,Data,Equity and Index Options,CNRYSTM 240621C00050000,${PRIVATE.optionDescription},${OPTION_CONID},${STATEMENT_INSTRUMENT.symbol},CBOE,100,2024-06-21,2024-06,C,50,`
].join("\n");

const INSTRUMENT = { name: "Canary Instrument Name 7f3a", ticker: "CNRYTKR", isin: "XS0CANARY014" };
const INSTITUTION = "canary-broker-slug-4d2e";
const EMAIL = "at-rest-canary@example.test";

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

/** Decimal text distinctive enough to search for (a short value such as "0" would match anything). */
const distinctive = (value: string) => value.replace(/[^0-9]/g, "").length >= 9;

let dump: Dump;
let instrumentId: string;
let vault: VaultContext;
/** Canaries derived by the application (evidence, reconciliation, valuation), found by decrypting. */
const derived: Record<string, string> = {};
let issueText = "";
/** The session's data key and session key, as text, which must appear nowhere at rest. */
const sessionSecrets: string[] = [];

beforeAll(async () => {
  await prisma.user.deleteMany({ where: { email: EMAIL } });
  await prisma.instrument.deleteMany({ where: { symbol: STATEMENT_INSTRUMENT.symbol } });
  ({ vault } = await createVaultUser(prisma, { email: EMAIL }));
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
  instrumentId = (await prisma.instrument.findFirstOrThrow({ where: { isin: INSTRUMENT.isin } })).id;
  const accountId = (await prisma.transaction.findFirstOrThrow({ where: { userId: vault.userId }, select: { accountId: true } })).accountId;

  await ingestManualSnapshot({
    prisma,
    vault,
    accountId,
    content: JSON.stringify({
      asOf: "2024-03-05T12:00:00.000Z",
      positions: [{ instrumentId, quantity: PRIVATE.brokerQuantity, marketValue: PRIVATE.brokerMarketValue, currency: "GBP" }],
      cashBalances: [{ currency: "GBP", balance: PRIVATE.brokerCash }]
    })
  });
  await runReconciliation(prisma, vault);

  // An activity statement through the upload path: its rows, held-out row, and evidence.
  const statement = await previewStatementUpload(prisma, vault, { content: STATEMENT, fileName: PRIVATE.statementFile });
  expect(statement.selfCheck?.passed).toBe(false); // a position the rows do not explain
  await commitImportBatch(prisma, vault, statement.id, { acceptSelfCheckFailure: true });
  const statementBatch = (await getImportBatch(prisma, vault, statement.id))!;
  const statementSummary = readStatementSummary(statementBatch.statement)!;
  expect(statementSummary.heldOut[0].text).toBe(PRIVATE.statementHeldOut);
  const [statementSet] = await listSnapshotSets(prisma, vault, { rawPayloadId: statementBatch.rawPayloadId });
  expect(statementSet.positions[0].quantity.toString()).toBe(PRIVATE.statementQuantity);
  expect(statementSet.positions[0].marketValue!.toString()).toBe(PRIVATE.statementValue);
  expect(statementSet.cashBalances[0].balance.toString()).toBe(PRIVATE.statementDeposit);

  // The next statement: a warning, two held-out rows, and an option named from its parts, all
  // sealed in the batch's summary; none of their text reaches a plaintext column.
  const next = await previewStatementUpload(prisma, vault, { content: NEXT_STATEMENT, fileName: PRIVATE.nextStatementFile });
  expect(next.warnings.join(" ")).toContain(`GBP cash ended at ${PRIVATE.statementDeposit} and opens at ${PRIVATE.nextOpening}`);
  await commitImportBatch(prisma, vault, next.id, { acceptSelfCheckFailure: true });
  const nextSummary = readStatementSummary((await getImportBatch(prisma, vault, next.id))!.statement)!;
  expect(nextSummary.warnings.join(" ")).toContain(PRIVATE.nextOpening);
  // The positions of both rejected instruments are held out with the reason; the rejected text itself
  // is only in the sealed raw payload.
  expect(nextSummary.heldOut.map((row) => [row.text.split(", ")[3], row.reason.split(" (")[0].split(";")[0]])).toEqual([
    ["CNRYRJC", "The contract id of an instrument in Financial Instrument Information is not a number of at most 12 digits"],
    ["CNRYRJX", "The listing exchange of an instrument in Financial Instrument Information is not an exchange code"]
  ]);
  const option = await prisma.instrument.findFirstOrThrow({ where: { aliases: { some: { source: "ibkr", aliasType: "conid", aliasValue: OPTION_CONID } } } });
  expect(option.name).toBe(`${STATEMENT_INSTRUMENT.symbol} 21JUN24 50 C`);

  await saveClassification(prisma, vault, instrumentId, { assetClass: null, vehicle: null, sector: PRIVATE.overrideSector, region: PRIVATE.overrideRegion, country: null });
  await updateAnalyticsSettings(prisma, vault.userId, { timeZone: "Europe/London" });
  // The user's own listing choice, its listing, and the listing's shared need, as the choose
  // route writes them (the listing has no closes, so the valuation names it in a sealed issue).
  await prisma.marketSymbol.deleteMany({ where: { provider: "yahoo", symbol: CHOSEN_SYMBOL } });
  const chosenListing = await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: CHOSEN_SYMBOL, quoteCurrency: "GBP" } });
  await prisma.listingNeed.create({ data: { marketSymbolId: chosenListing.id, neededFrom: new Date("2024-01-01T00:00:00.000Z") } });
  await saveListingChoice(prisma, vault, { instrumentId, choice: { kind: "LISTING", provider: "yahoo", symbol: CHOSEN_SYMBOL }, origin: "LOOKUP", checkAtChoice: "NOT_CHECKED", chosenAt: new Date("2024-03-07T10:11:12.000Z"), expectedRevision: null });
  // A transfer between the two accounts: the upload's account sends what the statement's
  // account receives; the pair is linked, and a second withdrawal of the same amount is
  // dismissed as its match, so both decision kinds (and the link's ends) are stored.
  const statementDeposit = (await listLedger(prisma, vault)).find((tx) => tx.accountId !== accountId && tx.type === "DEPOSIT")!;
  const sent = await seedTransaction(prisma, vault, { accountId, type: "WITHDRAWAL", tradeDate: new Date("2024-03-05T12:00:00.000Z"), currency: "GBP", amount: `-${PRIVATE.statementDeposit}`, dedupKey: PRIVATE.transferDedupKey });
  const notSent = await seedTransaction(prisma, vault, { accountId, type: "WITHDRAWAL", tradeDate: new Date("2024-03-06T12:00:00.000Z"), currency: "GBP", amount: `-${PRIVATE.statementDeposit}`, dedupKey: `${PRIVATE.transferDedupKey}-other` });
  const pair = { outTransactionId: sent.id, inTransactionId: statementDeposit.id };
  const notPair = { outTransactionId: notSent.id, inTransactionId: statementDeposit.id };
  expect(await recordTransferDecisions(prisma, vault, { approve: [pair], dismiss: [], unlink: [] })).toEqual({ linked: 1, dismissed: 0, unlinked: 0, undismissed: 0 });
  expect(await recordTransferDecisions(prisma, vault, { approve: [], dismiss: [notPair], unlink: [] })).toEqual({ linked: 0, dismissed: 1, unlinked: 0, undismissed: 0 });
  expect((await listTransferDecisions(prisma, vault)).map((d) => [d.kind, d.out.dedupKey, d.in.amount.toString()])).toEqual([
    ["LINK", PRIVATE.transferDedupKey, PRIVATE.statementDeposit],
    ["DISMISSAL", `${PRIVATE.transferDedupKey}-other`, PRIVATE.statementDeposit]
  ]);
  expect((await rebuildAfterLedgerChange(prisma, vault, { backfill: false })).valuation.status).toBe("BUILT");

  // Positive controls: each derived canary decrypts from its repository.
  const [set] = await listSnapshotSets(prisma, vault);
  expect(set.positions[0].quantity.toString()).toBe(PRIVATE.brokerQuantity);
  expect(set.cashBalances[0].balance.toString()).toBe(PRIVATE.brokerCash);
  const [run] = await listReconciliationRuns(prisma, vault);
  const positionItem = run.items.find((item) => item.kind === "POSITION")!;
  const cashItem = run.items.find((item) => item.kind === "CASH")!;
  derived.reconciliationDeltaQuantity = positionItem.deltaQuantity!.toString();
  derived.reconciliationLedgerCash = cashItem.ledgerAmount!.toString();
  derived.reconciliationDeltaCash = cashItem.deltaAmount!.toString();
  expect((await listClassifications(prisma, vault))[0]).toMatchObject({ sector: PRIVATE.overrideSector });
  const { snapshot } = await readSnapshotState(prisma, vault);
  const rows = decodeAllRows((await readSnapshotBlobs(prisma, vault, snapshot!.id))!);
  const lastDay = rows.portfolioDays.at(-1)!;
  const lastPosition = rows.positionDays.filter((day) => day.instrumentId === instrumentId).at(-1)!;
  derived.valuationTotal = lastDay.totalValue.toFixed();
  derived.valuationCash = lastDay.cashValue.toFixed();
  derived.valuationCostBasis = lastPosition.costBasis.toFixed();
  derived.valuationPositionValue = lastPosition.value.toFixed();
  for (const [name, value] of Object.entries(derived)) expect(distinctive(value), `${name} = ${value}`).toBe(true);
  issueText = JSON.stringify(rows.summary.issues);
  expect((await listListingChoices(prisma, vault))[0].choice).toEqual({ kind: "LISTING", provider: "yahoo", symbol: CHOSEN_SYMBOL });
  expect(issueText).toContain(CHOSEN_SYMBOL);

  // A signed-in session (review finding 9): its row holds the data key wrapped under a session
  // key that exists only in the cookie; neither key may appear at rest.
  const sessionDataKey = generateDataKey();
  const { sessionEpoch } = await prisma.user.findUniqueOrThrow({ where: { id: vault.userId }, select: { sessionEpoch: true } });
  const session = await createSession(prisma, vault.userId, sessionDataKey, sessionEpoch);
  sessionSecrets.push(sessionDataKey.toString("hex"), session.sessionKey.toString("hex"), session.sessionKey.toString("base64url"));

  dump = await dumpEveryTable();
}, 60_000);

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: EMAIL } });
  await prisma.instrument.deleteMany({ where: { isin: INSTRUMENT.isin } });
  await prisma.instrument.deleteMany({ where: { symbol: STATEMENT_INSTRUMENT.symbol } });
  await prisma.instrument.deleteMany({ where: { aliases: { some: { source: "ibkr", aliasType: "conid", aliasValue: OPTION_CONID } } } });
  await prisma.institution.deleteMany({ where: { slug: INSTITUTION } });
  await prisma.marketSymbol.deleteMany({ where: { provider: "yahoo", symbol: CHOSEN_SYMBOL } });
  await prisma.$disconnect();
});

describe("at rest", () => {
  it("dumps every table, and every private table holds this user's rows", () => {
    const privateTables = Object.entries(VAULT_MANIFEST).filter(([, entry]) => entry.kind === "private").map(([model]) => model);
    expect(privateTables.length).toBeGreaterThanOrEqual(11);
    for (const table of [...privateTables, "Instrument", "InstrumentAlias"]) {
      expect(dump.get(table)?.length, table).toBeGreaterThan(0);
    }
  });

  it.each(Object.entries(PRIVATE))("no private canary (%s) appears in any table", (_field, value) => {
    expect(tablesContaining(dump, value)).toEqual([]);
  });

  it("no derived canary (broker evidence, reconciliation results, valuation figures) appears in any table", () => {
    for (const [name, value] of Object.entries(derived)) expect(tablesContaining(dump, value), name).toEqual([]);
  });

  it("instrument canaries appear only in the shared catalogue, and are found there", () => {
    const shared = new Set(sharedModels());
    for (const value of [INSTRUMENT.name, INSTRUMENT.ticker, INSTRUMENT.isin, instrumentId, STATEMENT_INSTRUMENT.name, STATEMENT_INSTRUMENT.symbol]) {
      const found = tablesContaining(dump, value);
      expect(found.length, value).toBeGreaterThan(0);
      expect(found.filter((table) => !shared.has(table)), value).toEqual([]);
    }
  });

  it("a chosen listing's symbol appears only in the shared tables, and its need names no user and no time of day", () => {
    const shared = new Set(sharedModels());
    const found = tablesContaining(dump, CHOSEN_SYMBOL);
    expect(found).toContain("MarketSymbol");
    expect(found.filter((table) => !shared.has(table))).toEqual([]);
    const needs = dump.get("ListingNeed") ?? [];
    expect(needs.length).toBeGreaterThan(0);
    for (const row of needs) {
      expect(row).not.toContain(vault.userId);
      expect(row).not.toContain(instrumentId);
      expect(row).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    }
  });

  it("a session row stores neither the data key nor the session key", () => {
    expect(dump.get("Session")?.length).toBeGreaterThan(0);
    const text = [...dump.values()].flat().join("\n").toLowerCase();
    for (const secret of sessionSecrets) expect(text.includes(secret.toLowerCase())).toBe(false);
  });

  it("the valuation's issue text names the instrument and is not stored in plaintext", () => {
    expect(issueText.includes(INSTRUMENT.name) || issueText.includes(INSTRUMENT.ticker)).toBe(true);
  });

  // Review finding 2: an import created a shared Institution row (and broker-scoped alias rows)
  // from the slug the user gave. The slug now lives only in the sealed account payload.
  it("the institution the user named appears in no table: an import creates no institution or alias row from it", () => {
    expect(tablesContaining(dump, INSTITUTION)).toEqual([]);
    expect((dump.get("Institution") ?? []).every((row) => isCatalogueInstitution((JSON.parse(row) as { slug: string }).slug))).toBe(true);
  });

  it("no catalogue row an import created or touched carries a time finer than a day", () => {
    for (const table of ["Institution", "Instrument", "InstrumentAlias", "InstrumentMarketLink"]) {
      for (const row of dump.get(table) ?? []) expect(row, table).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    }
    expect(dump.get("Instrument")?.length).toBeGreaterThan(0);
    expect(dump.get("InstrumentAlias")?.length).toBeGreaterThan(0);
  });
});
