/**
 * One security, one catalogue instrument across brokers (WP22), against Postgres with real vault
 * users: a Trading 212 export, an Interactive Brokers statement, and a Schwab export that name the
 * same share by its ISIN resolve to one instrument in every order, whatever each writes for the
 * ticker or the exchange; an instrument created before a statement gave its ISIN gains it; an
 * identifier change keeps one instrument; and the identities that name two different securities,
 * or none at all, are still refused. Every file and identifier here is synthetic.
 */
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { importSchwabExports } from "@/lib/import/schwab-import";
import type { SchwabProfile } from "@/lib/import/schwab";
import { previewStatementUpload } from "@/lib/import/statements";
import { commitImportBatch } from "@/lib/ledger/ingestion";
import { findInstrumentByIdentity, resolveInstrument, resolveInstrumentWithNotes } from "@/lib/ledger/instruments";
import type { InstrumentIdentity } from "@/lib/ledger/types";
import type { VaultContext } from "@/lib/vault/context";
import { listLedger } from "@/lib/vault/repos/transactions";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl || new URL(testDatabaseUrl).pathname.replace(/^\//, "") !== "portfolytics_test") {
  throw new Error("TEST_DATABASE_URL must point to the portfolytics_test database");
}
const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

const EMAIL_PREFIX = "instrument-identity-";
// Synthetic identifiers with check digits that agree.
const XA = { symbol: "WPXA", isin: "US0000WPXA04", figi: "BBG000WPXC05", conid: "920001" };
const AB = { isin: "GB0000WPAB07", conid: "920011" };
const RT = { isin: "US0000WPRT01", conid: "920021" };
const CH = { oldIsin: "US0000WPCH02", newIsin: "US0000WPCJ00", oldConid: "920031", newConid: "920032" };
const RU = { first: "920041", second: "920042" };
const SYMBOLS = ["WPXA", "WPAB.B", "WPAB B", "WPRT", "WPCH", "20250401WPCH", "WPRU", "WPOT", "WPNF", "WPLA", "WPLB", "WPLC"];
// One fund on two lines: a dollar line and a sterling line, each with its own ticker and contract id.
const LN = { isin: "IE0000WPLN05", usdConid: "930001", gbpConid: "930002", otherConid: "930003" };

let vault: VaultContext;
let userCounter = 0;

async function cleanUp() {
  await prisma.user.deleteMany({ where: { email: { startsWith: EMAIL_PREFIX } } });
  await prisma.instrument.deleteMany({ where: { OR: [{ symbol: { in: SYMBOLS } }, { name: { startsWith: "WP22 " } }] } });
}

beforeAll(async () => {
  await prisma.$connect();
  await cleanUp();
});

beforeEach(async () => {
  await cleanUp();
  userCounter += 1;
  vault = (await createVaultUser(prisma, { email: `${EMAIL_PREFIX}${userCounter}-${Date.now()}@example.test` })).vault;
});

afterAll(async () => {
  await cleanUp();
  await prisma.$disconnect();
});

// ---- Synthetic files ----

/** A Trading 212 export: a deposit and one buy of five shares at 100. */
function t212(isin: string, ticker: string, name: string, id: string): string {
  return [
    "Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),Total,Currency (Total),ID",
    `Deposit,2025-01-02T09:00:00Z,,,,,,USD,1000,USD,${id}-0`,
    `Market buy,2025-01-03T10:00:00Z,${isin},${ticker},${name},5,100,USD,500,USD,${id}-1`
  ].join("\n");
}

type StockLine = { symbols: string; conid: string; securityId: string; exchange: string; description?: string };

/**
 * An Interactive Brokers statement of account U9200001 that opens with `prior` shares and no cash,
 * deposits the cost, and buys `quantity` shares at 100 (commission 1), so it ends with no cash.
 */
function ibkr(period: string, date: string, stock: StockLine, quantity: number, prior = 0): string {
  const symbol = stock.symbols.split(",").at(-1)!.trim();
  const cost = quantity * 100;
  return [
    "Statement,Header,Field Name,Field Value",
    "Statement,Data,Title,Activity Statement",
    `Statement,Data,Period,"${period}"`,
    "Account Information,Header,Field Name,Field Value",
    "Account Information,Data,Account,U9200001",
    "Account Information,Data,Base Currency,USD",
    "Mark-to-Market Performance Summary,Header,Asset Category,Symbol,Prior Quantity,Current Quantity,Prior Price",
    `Mark-to-Market Performance Summary,Data,Stocks,${symbol},${prior},${prior + quantity},--`,
    "Cash Report,Header,Currency Summary,Currency,Total,Securities,Futures",
    "Cash Report,Data,Starting Cash,USD,0,0,0",
    "Cash Report,Data,Ending Cash,USD,0,0,0",
    "Open Positions,Header,DataDiscriminator,Asset Category,Currency,Symbol,Quantity,Mult",
    `Open Positions,Data,Summary,Stocks,USD,${symbol},${prior + quantity},1`,
    "Trades,Header,DataDiscriminator,Asset Category,Currency,Symbol,Date/Time,Quantity,T. Price,C. Price,Proceeds,Comm/Fee,Basis,Code",
    `Trades,Data,Order,Stocks,USD,${symbol},"${date}, 10:00:00",${quantity},100,100,-${cost},-1,${cost + 1},O`,
    "Deposits & Withdrawals,Header,Currency,Settle Date,Description,Amount",
    `Deposits & Withdrawals,Data,USD,${date},Electronic Fund Transfer,${cost + 1}`,
    "Financial Instrument Information,Header,Asset Category,Symbol,Description,Conid,Security ID,Underlying,Listing Exch,Multiplier,Type,Code",
    `Financial Instrument Information,Data,Stocks,"${stock.symbols}",${stock.description ?? "WP22 SYNTHETIC CORP"},${stock.conid},${stock.securityId},,${stock.exchange},1,COMMON,`
  ].join("\n");
}

const SCHWAB_HEADER = '"Date","Action","Symbol","Description","Quantity","Price","Fees & Comm","Amount"';
const cells = (values: string[]) => values.map((value) => `"${value}"`).join(",");

function schwabProfile(instruments: SchwabProfile["instruments"]): SchwabProfile {
  return {
    account: { institutionSlug: "schwab", durableKey: "wp22", name: "Schwab (synthetic)", accountType: "GIA", currency: "USD" },
    instruments
  };
}

/** A Schwab brokerage export: a deposit and one buy of five shares of `symbol` at 100. */
function schwabBrokerage(symbol: string): string {
  return [
    SCHWAB_HEADER,
    cells(["01/03/2013", "MoneyLink Transfer", "", "Tfr SOME BANK, N/A", "", "", "", "$1,000.00"]),
    cells(["01/04/2013", "Buy", symbol, "WP22 SYNTHETIC CORP", "5", "$100.00", "", "-$500.00"])
  ].join("\n");
}

// ---- Steps ----

async function importT212(content: string) {
  const preview = await previewStatementUpload(prisma, vault, {
    content,
    fileName: "t212.csv",
    account: { mode: "new", name: `Trading 212 ${userCounter}`, currency: "USD" }
  });
  return commitImportBatch(prisma, vault, preview.id);
}

async function importIbkr(content: string, fileName = "ibkr.csv") {
  const preview = await previewStatementUpload(prisma, vault, { content, fileName });
  return commitImportBatch(prisma, vault, preview.id);
}

async function importSchwab(profile: SchwabProfile, symbol: string) {
  const outcome = await importSchwabExports(prisma, vault, { brokerage: { filename: "schwab.csv", content: schwabBrokerage(symbol) } }, profile, { rebuild: false });
  if (outcome.status === "REFUSED") throw new Error(`refused: ${outcome.check.problems.join("; ")}`);
  return outcome;
}

/** The catalogue instruments this user's ledger rows name. */
async function ledgerInstrumentIds(): Promise<string[]> {
  return [...new Set((await listLedger(prisma, vault)).flatMap((tx) => (tx.instrumentId ? [tx.instrumentId] : [])))];
}

async function aliasesOf(instrumentId: string): Promise<string[]> {
  const aliases = await prisma.instrumentAlias.findMany({ where: { instrumentId } });
  return aliases.map((alias) => `${alias.source}/${alias.aliasType}/${alias.aliasValue}`).sort();
}

/** An alias as the lookup names it in `unheldTickers`: source, type, value. */
const aliasKeyOf = (source: string, value: string) => [source, "symbol", value].join("\u0000");

async function instrumentsWithIsin(isin: string) {
  return prisma.instrument.findMany({ where: { OR: [{ isin }, { aliases: { some: { source: "canonical", aliasType: "isin", aliasValue: isin } } }] } });
}

// ---- Tests ----

describe.sequential("one security, one instrument across brokers (WP22)", () => {
  const XA_STOCK: StockLine = { symbols: XA.symbol, conid: XA.conid, securityId: XA.isin, exchange: "NASDAQ" };
  const sources = {
    t212: () => importT212(t212(XA.isin, XA.symbol, "WP22 Synthetic Corp", "wp22-xa")),
    ibkr: () => importIbkr(ibkr("January 1, 2025 - March 31, 2025", "2025-01-06", XA_STOCK, 5)),
    schwab: () => importSchwab(schwabProfile({ [XA.symbol]: { exchange: "NASDAQ", figi: XA.figi, isin: XA.isin, name: "WP22 Synthetic Corp" } }), XA.symbol)
  };
  const orders: Array<Array<keyof typeof sources>> = [
    ["t212", "ibkr", "schwab"],
    ["t212", "schwab", "ibkr"],
    ["ibkr", "t212", "schwab"],
    ["ibkr", "schwab", "t212"],
    ["schwab", "t212", "ibkr"],
    ["schwab", "ibkr", "t212"]
  ];

  for (const order of orders) {
    it(`merges the three brokers' share into one instrument when imported ${order.join(", then ")}`, async () => {
      for (const source of order) await sources[source]();

      const ids = await ledgerInstrumentIds();
      expect(ids).toHaveLength(1);
      expect((await instrumentsWithIsin(XA.isin)).map((instrument) => instrument.id)).toEqual(ids);
      expect(await prisma.instrument.count({ where: { symbol: XA.symbol } })).toBe(1);
      // Every broker's own alias reached the one instrument; nothing was left on a twin.
      expect(await aliasesOf(ids[0])).toEqual(
        [
          `canonical/figi/${XA.figi}`,
          `canonical/isin/${XA.isin}`,
          "canonical/symbol/WPXA",
          "canonical/symbol/WPXA:NASDAQ",
          `ibkr/conid/${XA.conid}`,
          "trading212/symbol/WPXA"
        ].sort()
      );
      expect((await listLedger(prisma, vault)).filter((tx) => tx.type === "BUY")).toHaveLength(3);
    });
  }

  for (const order of [
    ["t212", "ibkr"],
    ["ibkr", "t212"]
  ] as const) {
    it(`merges across a ticker spelled two ways and a missing exchange, ${order.join(" then ")}`, async () => {
      const steps = {
        // Trading 212 writes the share class with a dot and gives no exchange.
        t212: () => importT212(t212(AB.isin, "WPAB.B", "WP22 Class B", "wp22-ab")),
        // Interactive Brokers writes it with a space and names the exchange.
        ibkr: () => importIbkr(ibkr("January 1, 2025 - March 31, 2025", "2025-01-06", { symbols: "WPAB B", conid: AB.conid, securityId: AB.isin, exchange: "NYSE", description: "WP22 CLASS B" }, 5))
      };
      for (const step of order) await steps[step]();

      const ids = await ledgerInstrumentIds();
      expect(ids).toHaveLength(1);
      expect((await instrumentsWithIsin(AB.isin)).map((instrument) => instrument.id)).toEqual(ids);
      expect(await aliasesOf(ids[0])).toEqual(
        [`canonical/isin/${AB.isin}`, "canonical/symbol/WPAB B:NYSE", "canonical/symbol/WPAB.B", `ibkr/conid/${AB.conid}`, "trading212/symbol/WPAB.B"].sort()
      );
    });
  }

  it("gives the ISIN to an instrument created before a statement gave one, and a re-import adds nothing", async () => {
    // Before WP22 a stock was known by its contract id alone: a Security ID that is not an ISIN gives the same identity.
    const stock = (securityId: string): StockLine => ({ symbols: "WPRT", conid: RT.conid, securityId, exchange: "NYSE" });
    const first = ibkr("January 1, 2025 - March 31, 2025", "2025-01-06", stock("00000D101"), 5);
    await importIbkr(first, "first.csv");
    const [instrumentId] = await ledgerInstrumentIds();
    expect(await aliasesOf(instrumentId)).not.toContain(`canonical/isin/${RT.isin}`);

    // The same statement, now read with its ISIN: every row is a duplicate.
    const again = await importIbkr(first.replace("00000D101", RT.isin), "first-again.csv");
    expect(again).toMatchObject({ insertedCount: 0, conflictCount: 0 });

    // The next statement gives the ISIN: the contract id finds the instrument and the ISIN is attached.
    const next = await importIbkr(ibkr("April 1, 2025 - June 30, 2025", "2025-04-07", stock(RT.isin), 3, 5), "next.csv");
    expect(next.insertedCount).toBeGreaterThan(0);
    expect(await ledgerInstrumentIds()).toEqual([instrumentId]);
    expect(await aliasesOf(instrumentId)).toContain(`canonical/isin/${RT.isin}`);

    // Another broker's file naming the share by ISIN now finds it.
    await importT212(t212(RT.isin, "WPRT", "WP22 Synthetic Corp", "wp22-rt"));
    expect(await ledgerInstrumentIds()).toEqual([instrumentId]);
    expect((await instrumentsWithIsin(RT.isin)).map((instrument) => instrument.id)).toEqual([instrumentId]);
  });

  it("keeps one instrument through an identifier change, by the contract ids, without changing its ISIN", async () => {
    const before = ibkr("January 1, 2025 - March 31, 2025", "2025-01-06", { symbols: "WPCH", conid: CH.oldConid, securityId: CH.oldIsin, exchange: "NYSE" }, 5);
    await importIbkr(before, "before.csv");
    const [instrumentId] = await ledgerInstrumentIds();

    // The statement of the change: the old contract under a dated symbol, the new one under the ticker.
    const change = [
      "Statement,Header,Field Name,Field Value",
      "Statement,Data,Title,Activity Statement",
      'Statement,Data,Period,"April 1, 2025 - June 30, 2025"',
      "Account Information,Header,Field Name,Field Value",
      "Account Information,Data,Account,U9200001",
      "Account Information,Data,Base Currency,USD",
      "Mark-to-Market Performance Summary,Header,Asset Category,Symbol,Prior Quantity,Current Quantity,Prior Price",
      "Mark-to-Market Performance Summary,Data,Stocks,WPCH,5,5,--",
      "Cash Report,Header,Currency Summary,Currency,Total,Securities,Futures",
      "Cash Report,Data,Starting Cash,USD,0,0,0",
      "Cash Report,Data,Ending Cash,USD,0,0,0",
      "Open Positions,Header,DataDiscriminator,Asset Category,Currency,Symbol,Quantity,Mult",
      "Open Positions,Data,Summary,Stocks,USD,WPCH,5,1",
      "Corporate Actions,Header,Asset Category,Currency,Report Date,Date/Time,Description,Quantity,Proceeds,Value,Realized P/L,Code",
      `Corporate Actions,Data,Stocks,USD,2025-04-02,"2025-04-01, 20:25:00","WPCH(${CH.oldIsin}) CUSIP/ISIN Change to (${CH.newIsin}) (20250401WPCH, WP22 SYNTHETIC CORP, ${CH.oldIsin})",-5,0,0,0,`,
      `Corporate Actions,Data,Stocks,USD,2025-04-02,"2025-04-01, 20:25:00","WPCH(${CH.oldIsin}) CUSIP/ISIN Change to (${CH.newIsin}) (WPCH, WP22 SYNTHETIC CORP, ${CH.newIsin})",5,0,0,0,`,
      "Corporate Actions,Data,Total,,,,,,0,0,0,",
      "Financial Instrument Information,Header,Asset Category,Symbol,Description,Conid,Security ID,Underlying,Listing Exch,Multiplier,Type,Code",
      `Financial Instrument Information,Data,Stocks,20250401WPCH,WP22 SYNTHETIC CORP,${CH.oldConid},${CH.oldIsin},,NYSE,1,COMMON,`,
      `Financial Instrument Information,Data,Stocks,WPCH,WP22 SYNTHETIC CORP,${CH.newConid},${CH.newIsin},,NYSE,1,COMMON,`
    ].join("\n");
    await importIbkr(change, "change.csv");
    // The statement's closing position named both contracts: the new one joined the instrument.
    expect(await aliasesOf(instrumentId)).toContain(`ibkr/conid/${CH.newConid}`);

    // After the change a statement knows only the new contract and the new ISIN.
    const after = await importIbkr(
      ibkr("July 1, 2025 - September 30, 2025", "2025-07-07", { symbols: "WPCH", conid: CH.newConid, securityId: CH.newIsin, exchange: "NYSE" }, 2, 5),
      "after.csv"
    );
    expect(after.insertedCount).toBeGreaterThan(0);
    expect(await ledgerInstrumentIds()).toEqual([instrumentId]);
    // The catalogue keeps the first ISIN; the new one is not attached on the contract id's word alone.
    const aliases = await aliasesOf(instrumentId);
    expect(aliases).toContain(`canonical/isin/${CH.oldIsin}`);
    expect(aliases).not.toContain(`canonical/isin/${CH.newIsin}`);
    expect(await instrumentsWithIsin(CH.newIsin)).toEqual([]);
  });

  it("refuses an ISIN that names one instrument and a contract id that names another (review finding 1)", async () => {
    // A catalogue that already holds the share twice: a contract-id-only instrument and an ISIN one.
    const contractOnly = ibkr("January 1, 2025 - March 31, 2025", "2025-01-06", { symbols: "WPXA", conid: XA.conid, securityId: "00000D101", exchange: "NASDAQ" }, 5);
    await importIbkr(contractOnly, "contract-only.csv");
    await importT212(t212(XA.isin, XA.symbol, "WP22 Synthetic Corp", "wp22-twin"));
    const before = await ledgerInstrumentIds();
    expect(before).toHaveLength(2);

    const identity: InstrumentIdentity = { symbol: XA.symbol, isin: XA.isin, exchange: "NASDAQ", aliases: [{ source: "ibkr", aliasType: "conid", aliasValue: XA.conid }] };
    await expect(findInstrumentByIdentity(prisma, identity)).resolves.toEqual({ status: "CONTRADICTORY", fields: ["conid"] });

    // A statement with new rows that names the share by both is refused, and nothing is attached.
    const preview = await previewStatementUpload(prisma, vault, {
      content: ibkr("April 1, 2025 - June 30, 2025", "2025-04-07", { symbols: "WPXA", conid: XA.conid, securityId: XA.isin, exchange: "NASDAQ" }, 3, 5),
      fileName: "both.csv"
    });
    await expect(commitImportBatch(prisma, vault, preview.id)).rejects.toMatchObject({ status: 409 });
    await expect(prisma.importBatch.findUniqueOrThrow({ where: { id: preview.id } })).resolves.toMatchObject({ status: "STAGED" });
    expect(await instrumentsWithIsin(XA.isin)).toHaveLength(1);
    expect(await prisma.instrumentAlias.count({ where: { source: "ibkr", aliasValue: XA.conid } })).toBe(1);
    expect(await ledgerInstrumentIds()).toEqual(before);
  });

  it("refuses a FIGI that names another instrument than the ISIN", async () => {
    await importT212(t212(XA.isin, XA.symbol, "WP22 Synthetic Corp", "wp22-figi"));
    await importSchwab(schwabProfile({ WPOT: { exchange: "NYSE", figi: "BBG000WPTH09", name: "WP22 Other Corp" } }), "WPOT");

    const identity: InstrumentIdentity = { symbol: XA.symbol, exchange: "NASDAQ", isin: XA.isin, figi: "BBG000WPTH09" };
    await expect(findInstrumentByIdentity(prisma, identity)).resolves.toMatchObject({ status: "AMBIGUOUS" });
    const outcome = await importSchwabExports(
      prisma,
      vault,
      { brokerage: { filename: "schwab-xa.csv", content: schwabBrokerage(XA.symbol) } },
      { ...schwabProfile({ [XA.symbol]: { exchange: "NASDAQ", isin: XA.isin, figi: "BBG000WPTH09" } }), account: { ...schwabProfile({}).account, durableKey: "wp22-figi" } },
      { rebuild: false }
    );
    expect(outcome.status).toBe("REFUSED");
    expect(outcome.check.problems).toContain(`instrument ${XA.symbol} is AMBIGUOUS in the catalogue`);
  });

  it("attaches an ISIN a Schwab profile adds later when its FIGI finds the instrument, and refuses the run when nothing but the symbol does", async () => {
    const withFigi = { exchange: "NASDAQ", figi: XA.figi, name: "WP22 Synthetic Corp" };
    await importSchwab(schwabProfile({ [XA.symbol]: withFigi }), XA.symbol);
    const [instrumentId] = await ledgerInstrumentIds();
    // The same export again, the profile now giving the ISIN: nothing new, and the FIGI finds the instrument.
    const again = await importSchwab(schwabProfile({ [XA.symbol]: { ...withFigi, isin: XA.isin } }), XA.symbol);
    expect(again.check.instruments).toEqual([{ symbol: XA.symbol, exchange: "NASDAQ", figi: XA.figi, status: "existing" }]);
    expect(again.batches.every((batch) => batch.status !== "COMMITTED" || batch.inserted === 0)).toBe(true);
    // Nothing new was committed, so nothing resolved yet; the next new row resolves by the FIGI and attaches the ISIN.
    await expect(findInstrumentByIdentity(prisma, { symbol: XA.symbol, exchange: "NASDAQ", figi: XA.figi, isin: XA.isin })).resolves.toMatchObject({
      status: "RESOLVED",
      instrumentId,
      aliasesToAttach: [{ source: "canonical", aliasType: "isin", aliasValue: XA.isin }]
    });

    // No FIGI: the symbol alone named the instrument, so a later ISIN is refused rather than making a twin.
    const noFigi = schwabProfile({ WPNF: { exchange: "NYSE", name: "WP22 No Figi Corp" } });
    const noFigiAccount = { ...noFigi, account: { ...noFigi.account, durableKey: "wp22-no-figi" } };
    await importSchwab(noFigiAccount, "WPNF");
    const refused = await importSchwabExports(
      prisma,
      vault,
      { brokerage: { filename: "schwab.csv", content: schwabBrokerage("WPNF") } },
      { ...noFigiAccount, instruments: { WPNF: { exchange: "NYSE", name: "WP22 No Figi Corp", isin: "US0000WPRT01" } } },
      { rebuild: false }
    );
    expect(refused.status).toBe("REFUSED");
    expect(refused.check.problems.some((problem) => problem.includes("differs from the ledger row with its identity in instrumentId"))).toBe(true);
    expect(await instrumentsWithIsin("US0000WPRT01")).toEqual([]);
  });

  it("makes a new instrument for a reused ticker with another contract id, and never moves the first one's contract (review finding 2)", async () => {
    // Neither statement gives an ISIN (a CUSIP Security ID): only the symbol and the contract id identify them.
    await importIbkr(ibkr("January 1, 2025 - March 31, 2025", "2025-01-06", { symbols: "WPRU", conid: RU.first, securityId: "00000D101", exchange: "NYSE", description: "WP22 FIRST CORP" }, 5), "first.csv");
    const [first] = await ledgerInstrumentIds();

    const reused: InstrumentIdentity = { symbol: "WPRU", exchange: "NYSE", aliases: [{ source: "ibkr", aliasType: "conid", aliasValue: RU.second }] };
    await expect(findInstrumentByIdentity(prisma, reused)).resolves.toMatchObject({ status: "UNRESOLVED" });

    // Another account's statement, years later, where a different stock uses the ticker.
    const later = ibkr("January 1, 2027 - March 31, 2027", "2027-01-06", { symbols: "WPRU", conid: RU.second, securityId: "00000D101", exchange: "NYSE", description: "WP22 SECOND CORP" }, 4).replaceAll(
      "U9200001",
      "U9200002"
    );
    await importIbkr(later, "later.csv");
    const ids = await ledgerInstrumentIds();
    expect(ids).toHaveLength(2);
    const second = ids.find((id) => id !== first)!;
    expect(await aliasesOf(first)).toEqual(["canonical/symbol/WPRU:NYSE", `ibkr/conid/${RU.first}`]);
    // The symbol stays with the first; the second carries the marker that the symbol names two instruments (review finding 1).
    expect(await aliasesOf(second)).toEqual([`canonical/symbol-shared/WPRU:NYSE|${second}`, `ibkr/conid/${RU.second}`]);
    // Each contract id finds its own instrument again.
    await expect(findInstrumentByIdentity(prisma, reused)).resolves.toMatchObject({ status: "RESOLVED", instrumentId: second });
    await expect(
      findInstrumentByIdentity(prisma, { symbol: "WPRU", exchange: "NYSE", aliases: [{ source: "ibkr", aliasType: "conid", aliasValue: RU.first }] })
    ).resolves.toMatchObject({ status: "RESOLVED", instrumentId: first });
  });

  it("lets the ISIN decide when a broker's ticker belongs to another instrument, leaving the ticker off with a note, and keeps two brokers' tickers for one share", async () => {
    // Trading 212 already names two shares by its own tickers: WPXA for one, WPOT for the other.
    await importT212(t212(XA.isin, XA.symbol, "WP22 Synthetic Corp", "wp22-xa"));
    await importT212(t212(RT.isin, "WPOT", "WP22 Other Corp", "wp22-ot"));
    const [xa] = await instrumentsWithIsin(XA.isin);
    const [other] = await instrumentsWithIsin(RT.isin);
    expect(xa.id).not.toBe(other.id);

    // A row naming the first by its ISIN under the broker's ticker for the second (a reused ticker,
    // or a file that pairs them wrongly): the ISIN decides, and the ticker is reported, not attached.
    const held = { source: "trading212", aliasType: "symbol", aliasValue: "WPOT" };
    const note = [{ ...held, reason: "HELD_BY_ANOTHER_INSTRUMENT" }];
    const identity: InstrumentIdentity = { symbol: "WPOT", isin: XA.isin, aliases: [held] };
    // The row states no currency, so it is the ISIN's one line by default: found, and nothing of it attached.
    await expect(findInstrumentByIdentity(prisma, identity)).resolves.toEqual({
      status: "RESOLVED",
      instrumentId: xa.id,
      aliasesToAttach: [],
      tentative: "default",
      unattached: note,
      unheldTickers: [aliasKeyOf("canonical", "WPOT"), aliasKeyOf("trading212", "WPOT")]
    });
    const resolved = await prisma.$transaction((tx) => resolveInstrumentWithNotes(tx, identity));
    expect(resolved.instrument?.id).toBe(xa.id);
    expect(resolved.unattached).toEqual(note);
    await expect(prisma.$transaction((tx) => resolveInstrument(tx, identity))).resolves.toMatchObject({ id: xa.id });
    expect(await aliasesOf(other.id)).toContain("trading212/symbol/WPOT");
    expect(await aliasesOf(xa.id)).not.toContain("trading212/symbol/WPOT");
    expect(await aliasesOf(xa.id)).not.toContain("canonical/symbol/WPOT");

    // A broker's ticker held by an instrument with no identifier to tell them apart may be the same
    // security known so far by its ticker alone: that stays a conflict to review.
    const tickerOnly = await prisma.$transaction((tx) =>
      resolveInstrument(tx, { symbol: "WPNF", name: "WP22 Ticker Only", aliases: [{ source: "trading212", aliasType: "symbol", aliasValue: "WPNF" }] })
    );
    const unanchored: InstrumentIdentity = { symbol: "WPNF", isin: XA.isin, aliases: [{ source: "trading212", aliasType: "symbol", aliasValue: "WPNF" }] };
    await expect(findInstrumentByIdentity(prisma, unanchored)).resolves.toEqual({ status: "CONTRADICTORY", fields: ["symbol"] });
    await expect(prisma.$transaction((tx) => resolveInstrument(tx, unanchored))).rejects.toMatchObject({ status: 409 });
    expect(await aliasesOf(tickerOnly!.id)).not.toContain(`canonical/isin/${XA.isin}`);

    // A bare ticker another instrument holds is no conflict either, and is left off silently.
    await expect(findInstrumentByIdentity(prisma, { symbol: "WPOT", isin: XA.isin })).resolves.toEqual({
      status: "RESOLVED",
      instrumentId: xa.id,
      aliasesToAttach: [],
      tentative: "default",
      unheldTickers: [aliasKeyOf("canonical", "WPOT")]
    });
    // Another catalogue broker's own ticker for the same share resolves to it and is attached.
    await expect(
      findInstrumentByIdentity(prisma, { symbol: "WPXA", isin: XA.isin, aliases: [{ source: "schwab", aliasType: "symbol", aliasValue: "WPXA" }] })
    ).resolves.toMatchObject({ status: "RESOLVED", instrumentId: xa.id });
  });

  it("refuses a row that names an instrument only by a ticker two instruments claim, and says the row needs its ISIN (review finding 1)", async () => {
    // Trading 212 names one share WPOT; a later file names another share, by its own ISIN, WPOT too.
    await importT212(t212(RT.isin, "WPOT", "WP22 Other Corp", "wp22-ot"));
    await importT212(t212(AB.isin, "WPOT", "WP22 Reused Corp", "wp22-ab"));
    const [first] = await instrumentsWithIsin(RT.isin);
    const [second] = await instrumentsWithIsin(AB.isin);
    expect(second.id).not.toBe(first.id);
    expect(await aliasesOf(first.id)).toContain("trading212/symbol/WPOT");
    expect(await aliasesOf(second.id)).not.toContain("trading212/symbol/WPOT");

    // The broker's ticker alone, or the bare symbol alone, cannot say which of the two a row is.
    const held = { source: "trading212", aliasType: "symbol", aliasValue: "WPOT" };
    for (const tickerOnly of [{ symbol: "WPOT", aliases: [held] }, { symbol: "WPOT" }, { symbol: "WPOT", aliases: [held], name: "WP22 Reused Corp" }] satisfies InstrumentIdentity[]) {
      const lookup = await findInstrumentByIdentity(prisma, tickerOnly);
      expect(lookup).toMatchObject({ status: "AMBIGUOUS", sharedTicker: "WPOT" });
      expect(lookup.status === "AMBIGUOUS" && [...lookup.instrumentIds].sort()).toEqual([first.id, second.id].sort());
      await expect(prisma.$transaction((tx) => resolveInstrument(tx, tickerOnly))).rejects.toMatchObject({
        status: 409,
        message: expect.stringMatching(/ticker WPOT .*needs its ISIN/)
      });
    }

    // A file whose row gives the ticker and a blank ISIN is refused at the commit and writes nothing.
    const preview = await previewStatementUpload(prisma, vault, {
      content: t212("", "WPOT", "WP22 Reused Corp", "wp22-blank"),
      fileName: "t212-blank.csv",
      account: { mode: "new", name: `Trading 212 blank ${userCounter}`, currency: "USD" }
    });
    await expect(commitImportBatch(prisma, vault, preview.id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("WPOT") });
    expect((await listLedger(prisma, vault)).filter((tx) => tx.type === "BUY").map((tx) => tx.instrumentId).sort()).toEqual([first.id, second.id].sort());

    // A row that carries the ISIN resolves as before, on a first pass and a replay.
    for (let pass = 0; pass < 2; pass += 1) {
      const toSecond = { symbol: "WPOT", isin: AB.isin, aliases: [held] };
      const toFirst = { symbol: "WPOT", isin: RT.isin, aliases: [held] };
      await expect(findInstrumentByIdentity(prisma, toSecond)).resolves.toMatchObject({ status: "RESOLVED", instrumentId: second.id });
      await expect(findInstrumentByIdentity(prisma, toFirst)).resolves.toMatchObject({ status: "RESOLVED", instrumentId: first.id });
      await expect(prisma.$transaction((tx) => resolveInstrument(tx, toSecond))).resolves.toMatchObject({ id: second.id });
      await expect(prisma.$transaction((tx) => resolveInstrument(tx, toFirst))).resolves.toMatchObject({ id: first.id });
    }
    // A ticker no other instrument claims still resolves alone.
    await importT212(t212(XA.isin, XA.symbol, "WP22 Synthetic Corp", "wp22-xa"));
    await expect(findInstrumentByIdentity(prisma, { symbol: XA.symbol, aliases: [{ ...held, aliasValue: XA.symbol }] })).resolves.toMatchObject({ status: "RESOLVED" });
  });

  it("remembers every instrument a ticker was left off, and resolves the ticker alone for a user who holds any one of them", async () => {
    const make = (isin: string, label: string) => prisma.$transaction(async (tx) => (await resolveInstrument(tx, { symbol: "WPOT", isin, name: `WP22 ${label} Corp` }))!.id);
    const first = await make(RT.isin, "First");
    const second = await make(AB.isin, "Second");
    const third = await make(XA.isin, "Third");
    expect(new Set([first, second, third]).size).toBe(3);
    // The ticker stays with its first holder; each later instrument carries its own marker.
    expect(await aliasesOf(first)).toContain("canonical/symbol/WPOT");
    expect(await aliasesOf(second)).toContain(`canonical/symbol-shared/WPOT|${second}`);
    expect(await aliasesOf(third)).toContain(`canonical/symbol-shared/WPOT|${third}`);

    const alone: InstrumentIdentity = { symbol: "WPOT" };
    const holding = (...held: string[]) => ({ own: async (ids: string[]) => new Set(ids.filter((id) => held.includes(id))) });
    for (const mine of [first, second, third]) {
      await expect(findInstrumentByIdentity(prisma, alone, holding(mine))).resolves.toMatchObject({ status: "RESOLVED", instrumentId: mine, aliasesToAttach: [], tentative: "own" });
    }
    // A user who holds none of them, or more than one, is asked for the ISIN; all three are named.
    for (const options of [undefined, holding(), holding(second, third)]) {
      const lookup = await findInstrumentByIdentity(prisma, alone, options);
      expect(lookup).toMatchObject({ status: "AMBIGUOUS", sharedTicker: "WPOT" });
      expect(lookup.status === "AMBIGUOUS" && [...lookup.instrumentIds].sort()).toEqual([first, second, third].sort());
    }
    // Resolving it for the third's holder writes nothing: the ticker and the markers stay as they were.
    await expect(prisma.$transaction(async (tx) => (await resolveInstrument(tx, alone, holding(third)))!.id)).resolves.toBe(third);
    expect(await prisma.instrumentAlias.count({ where: { aliasType: "symbol", aliasValue: "WPOT" } })).toBe(1);
    expect(await prisma.instrumentAlias.count({ where: { aliasType: "symbol-shared", aliasValue: { startsWith: "WPOT|" } } })).toBe(2);
  });

  it("gives an instrument known by its ticker alone no currency from a dividend, and its currency from its first trade", async () => {
    const paid = await prisma.$transaction(async (tx) => (await resolveInstrument(tx, { symbol: "WPNF", name: "WP22 Ticker Only", currency: "GBP" }, { lineCurrency: null }))!);
    expect(paid.currency).toBeNull();
    const traded = await prisma.$transaction(async (tx) => (await resolveInstrument(tx, { symbol: "WPNF", name: "WP22 Ticker Only", currency: "USD" }))!);
    expect(traded.id).toBe(paid.id);
    expect(traded.currency).toBe("USD");
    // A later row never changes a currency once stated.
    const again = await prisma.$transaction(async (tx) => (await resolveInstrument(tx, { symbol: "WPNF", name: "WP22 Ticker Only", currency: "GBP" }))!);
    expect(again).toMatchObject({ id: paid.id, currency: "USD" });
  });

  it("calls a row with two tickers that name no instrument in common ambiguous with nothing compatible, so it is never taken for a stored row", async () => {
    const t212 = (value: string) => [{ source: "trading212", aliasType: "symbol", aliasValue: value }];
    const make = (identity: InstrumentIdentity) => prisma.$transaction(async (tx) => (await resolveInstrument(tx, identity))!.id);
    // The broker's ticker WPOT names two securities; the bare ticker WPNF names a third.
    const first = await make({ symbol: "WPRT", isin: RT.isin, name: "WP22 First Corp", currency: "USD", aliases: t212("WPOT") });
    const second = await make({ symbol: "WPAB.B", isin: AB.isin, name: "WP22 Second Corp", currency: "USD", aliases: t212("WPOT") });
    const third = await make({ symbol: "WPNF", name: "WP22 Ticker Only", currency: "USD" });
    expect(await aliasesOf(second)).toContain(`trading212/symbol-shared/WPOT|${second}`);

    const holding = (...held: string[]) => ({ own: async (ids: string[]) => new Set(ids.filter((id) => held.includes(id))) });
    // The broker's ticker alone: either of its two, and the user's ledger says which.
    await expect(findInstrumentByIdentity(prisma, { aliases: t212("WPOT") }, holding(second))).resolves.toMatchObject({ status: "RESOLVED", instrumentId: second });
    const both = await findInstrumentByIdentity(prisma, { aliases: t212("WPOT") });
    expect(both.status === "AMBIGUOUS" && [...(both.compatibleIds ?? [])].sort()).toEqual([first, second].sort());
    // With a bare ticker that names the third: no instrument is named by both, whatever the user holds.
    const mixed = await findInstrumentByIdentity(prisma, { symbol: "WPNF", aliases: t212("WPOT") }, holding(third));
    expect(mixed).toMatchObject({ status: "AMBIGUOUS", sharedTicker: "WPOT", compatibleIds: [] });
    expect(mixed.status === "AMBIGUOUS" && [...mixed.instrumentIds].sort()).toEqual([first, second, third].sort());
  });

  it("makes a new instrument for an unknown ISIN or contract id whose broker ticker another holds, and finds it again on a replay", async () => {
    await importT212(t212(RT.isin, "WPOT", "WP22 Other Corp", "wp22-ot"));
    const [byTicker] = await instrumentsWithIsin(RT.isin);
    // An earlier security the broker listed as WPRU under another contract id.
    const byContract = await prisma.$transaction((tx) =>
      resolveInstrument(tx, { symbol: "WPRU", name: "WP22 Earlier Corp", aliases: [{ source: "ibkr", aliasType: "symbol", aliasValue: "WPRU" }, { source: "ibkr", aliasType: "conid", aliasValue: RU.second }] })
    );

    for (const [identity, owner, held] of [
      [{ symbol: "WPOT", isin: AB.isin, aliases: [{ source: "trading212", aliasType: "symbol", aliasValue: "WPOT" }] }, byTicker.id, { source: "trading212", aliasType: "symbol", aliasValue: "WPOT" }],
      [
        { symbol: "WPRU", name: "WP22 Later Corp", aliases: [{ source: "ibkr", aliasType: "symbol", aliasValue: "WPRU" }, { source: "ibkr", aliasType: "conid", aliasValue: RU.first }] },
        byContract!.id,
        { source: "ibkr", aliasType: "symbol", aliasValue: "WPRU" }
      ]
    ] satisfies Array<[InstrumentIdentity, string, { source: string; aliasType: string; aliasValue: string }]>) {
      const note = [{ ...held, reason: "HELD_BY_ANOTHER_INSTRUMENT" }];
      const first = await prisma.$transaction((tx) => resolveInstrument(tx, identity));
      expect(first!.id).not.toBe(owner);
      expect(await aliasesOf(first!.id)).not.toContain(`${held.source}/${held.aliasType}/${held.aliasValue}`);
      // The replay finds the instrument the first pass made, by the identifier it holds, and reports the ticker.
      await expect(prisma.$transaction((tx) => resolveInstrument(tx, identity))).resolves.toMatchObject({ id: first!.id });
      await expect(findInstrumentByIdentity(prisma, identity)).resolves.toMatchObject({ status: "RESOLVED", instrumentId: first!.id, unattached: note });
      const again = await prisma.$transaction((tx) => resolveInstrumentWithNotes(tx, identity));
      expect(again).toEqual({ instrument: expect.objectContaining({ id: first!.id }), unattached: note });
      // The ticker's owner keeps it.
      expect(await aliasesOf(owner)).toContain(`${held.source}/${held.aliasType}/${held.aliasValue}`);
    }
  });

  it("looks up, attaches, and stores the text its check passed, not the text as given", async () => {
    const created = await prisma.$transaction((tx) =>
      resolveInstrument(tx, { symbol: "  WPNF ", name: "WP22 Padded Corp\n", isin: ` ${XA.isin.toLowerCase()} `, exchange: "NYSE", currency: "USD" })
    );
    expect(created).toMatchObject({ symbol: "WPNF", name: "WP22 Padded Corp", isin: XA.isin });
    expect(await aliasesOf(created!.id)).toEqual([`canonical/isin/${XA.isin}`, "canonical/symbol/WPNF:NYSE"]);
    // The same share written without the padding is the same instrument, and so is the padded text again.
    await expect(findInstrumentByIdentity(prisma, { symbol: "WPNF", exchange: "NYSE" })).resolves.toMatchObject({ status: "RESOLVED", instrumentId: created!.id });
    await expect(findInstrumentByIdentity(prisma, { symbol: " WPNF", exchange: "NYSE" })).resolves.toMatchObject({ status: "RESOLVED", instrumentId: created!.id });
  });

  it("refuses to create an instrument it could never find again (review finding 3)", async () => {
    const before = await prisma.instrument.count();
    for (const identity of [
      { name: "WP22 Unnamed option", assetType: "option" },
      // A broker outside the catalogue never reaches a shared alias, so it identifies nothing.
      { name: "WP22 Unnamed fund", aliases: [{ source: "my-broker", aliasType: "symbol", aliasValue: "WPNF" }] }
    ] satisfies InstrumentIdentity[]) {
      await expect(prisma.$transaction((tx) => resolveInstrument(tx, identity))).rejects.toMatchObject({
        status: 400,
        message: expect.stringContaining("names no identifier the catalogue could find it by again")
      });
    }
    expect(await prisma.instrument.count()).toBe(before);
  });

  it("refuses text not of its shape at the catalogue's boundary, writing nothing (review finding 4)", async () => {
    const before = { instruments: await prisma.instrument.count(), aliases: await prisma.instrumentAlias.count() };
    const good: InstrumentIdentity = { symbol: "WPNF", isin: XA.isin, name: "WP22 Boundary Corp", exchange: "NYSE", currency: "USD" };
    for (const [change, message] of [
      [{ figi: "BBG00TEST001" }, "is not a valid FIGI"],
      [{ cusip: "123456789" }, "is not a valid CUSIP"],
      [{ exchange: "New York; drop" }, "is not an exchange code"],
      [{ currency: "dollars" }, "is not a currency code"],
      [{ assetType: "Exchange Traded Fund" }, "is not an asset type"],
      [{ aliases: [{ source: "ibkr", aliasType: "conid", aliasValue: "not a contract" }] }, "not of its shape"],
      [{ aliases: [{ source: "trading212", aliasType: "note", aliasValue: "WPNF" }] }, "is not a kind of alias that source has"]
    ] as Array<[Partial<InstrumentIdentity>, string]>) {
      await expect(prisma.$transaction((tx) => resolveInstrument(tx, { ...good, ...change }))).rejects.toMatchObject({
        status: 400,
        message: expect.stringContaining(message)
      });
    }
    expect({ instruments: await prisma.instrument.count(), aliases: await prisma.instrumentAlias.count() }).toEqual(before);
  });
});

describe.sequential("one ISIN, several trading lines", () => {
  const resolve = (identity: InstrumentIdentity, options?: Parameters<typeof resolveInstrument>[2]) =>
    prisma.$transaction(async (tx) => (await resolveInstrument(tx, identity, options))!.id);
  const conid = (value: string) => [{ source: "ibkr", aliasType: "conid", aliasValue: value }];
  const name = "WP22 Lines Fund";
  const usdLine: InstrumentIdentity = { symbol: "WPLA", name, isin: LN.isin, exchange: "LSEETF", currency: "USD", aliases: conid(LN.usdConid) };
  const gbpLine: InstrumentIdentity = { symbol: "WPLB", name, isin: LN.isin, exchange: "LSEETF", currency: "GBP", aliases: conid(LN.gbpConid) };
  /** Another broker's row for the sterling line: its own ticker, quoted in pence, no contract id. */
  const penceRow: InstrumentIdentity = { symbol: "WPLB", name, isin: LN.isin, currency: "GBX", aliases: [{ source: "trading212", aliasType: "symbol", aliasValue: "WPLB" }] };

  for (const order of [["dollar", "sterling"], ["sterling", "dollar"]] as const) {
    it(`keeps two contracts of one ISIN at one broker as two instruments, ${order.join(" line first, then the ")} line, and finds each again`, async () => {
      const made: Record<string, string> = {};
      for (const line of order) made[line] = await resolve(line === "dollar" ? usdLine : gbpLine);
      expect(made.dollar).not.toBe(made.sterling);
      expect(await instrumentsWithIsin(LN.isin)).toHaveLength(2);
      expect(await aliasesOf(made.dollar)).toContain(`ibkr/conid/${LN.usdConid}`);
      expect(await aliasesOf(made.sterling)).toContain(`ibkr/conid/${LN.gbpConid}`);
      // A replay finds each line by its contract id and attaches nothing.
      await expect(findInstrumentByIdentity(prisma, usdLine)).resolves.toEqual({ status: "RESOLVED", instrumentId: made.dollar, aliasesToAttach: [] });
      await expect(findInstrumentByIdentity(prisma, gbpLine)).resolves.toEqual({ status: "RESOLVED", instrumentId: made.sterling, aliasesToAttach: [] });
      // No ticker of one line was left off the other, so nothing is marked as shared.
      expect(await prisma.instrumentAlias.count({ where: { aliasType: "symbol-shared", instrumentId: { in: Object.values(made) } } })).toBe(0);
    });
  }

  const orders = [
    ["dollar", "sterling", "pence"],
    ["dollar", "pence", "sterling"],
    ["pence", "dollar", "sterling"],
    ["pence", "sterling", "dollar"],
    ["sterling", "pence", "dollar"]
  ] as const;
  for (const order of orders) {
    it(`joins another broker's rows quoted in pence to the sterling line and never to the dollar line, imported ${order.join(", ")}`, async () => {
      const made: Record<string, string> = {};
      for (const each of order) made[each] = await resolve(each === "dollar" ? usdLine : each === "sterling" ? gbpLine : penceRow);
      expect(made.pence).toBe(made.sterling);
      expect(made.dollar).not.toBe(made.sterling);
      expect(await instrumentsWithIsin(LN.isin)).toHaveLength(2);
      expect(await aliasesOf(made.sterling)).toEqual(expect.arrayContaining([`ibkr/conid/${LN.gbpConid}`, "trading212/symbol/WPLB"]));
      expect(await aliasesOf(made.dollar)).not.toContain(`ibkr/conid/${LN.gbpConid}`);
    });
  }

  it("keeps a broker's own ticker on its line whatever currency a later row of it states", async () => {
    const dollar = await resolve(usdLine);
    const sterling = await resolve(penceRow);
    expect(sterling).not.toBe(dollar);
    // The same broker's row for the same ticker, stating dollars (a distribution paid in the fund's currency).
    await expect(resolve({ ...penceRow, currency: "USD" })).resolves.toBe(sterling);
    expect(await instrumentsWithIsin(LN.isin)).toHaveLength(2);
  });

  it("makes a third line for a third contract of the broker, even in a currency a line already trades in", async () => {
    const dollar = await resolve(usdLine);
    const sterling = await resolve(gbpLine);
    const third = await resolve({ symbol: "WPLC", name, isin: LN.isin, exchange: "AEB", currency: "USD", aliases: conid(LN.otherConid) });
    expect(new Set([dollar, sterling, third]).size).toBe(3);
    expect(await instrumentsWithIsin(LN.isin)).toHaveLength(3);
  });

  it("tells lines in one currency apart by the lines the user holds, then by the ticker, then by age, and makes a new line for a currency no line trades in", async () => {
    const dollar = await resolve(usdLine);
    const sterling = await resolve(gbpLine);
    const second = await resolve({ symbol: "WPLC", name, isin: LN.isin, exchange: "AEB", currency: "USD", aliases: conid(LN.otherConid) });
    const byIsin = (extra: Partial<InstrumentIdentity>, own?: string[], commitLines?: string[]) =>
      findInstrumentByIdentity(prisma, { isin: LN.isin, name, ...extra }, {
        ...(own ? { own: async (ids: string[]) => new Set(ids.filter((id) => own.includes(id))) } : {}),
        ...(commitLines ? { commitLines: new Set(commitLines) } : {}),
      });

    // The currency decides between the dollar lines and the sterling line.
    await expect(byIsin({ currency: "GBP" })).resolves.toMatchObject({ status: "RESOLVED", instrumentId: sterling });
    await expect(byIsin({ currency: "GBX" })).resolves.toMatchObject({ status: "RESOLVED", instrumentId: sterling });
    // Two dollar lines. A user who holds neither, or the one the ticker names, gets that one.
    await expect(byIsin({ currency: "USD", symbol: "WPLC" })).resolves.toMatchObject({ status: "RESOLVED", instrumentId: second });
    await expect(byIsin({ currency: "USD", symbol: "WPLC" }, [dollar, second])).resolves.toMatchObject({ status: "RESOLVED", instrumentId: second });
    // A user who holds only the other line keeps it: the ticker of a line they do not hold decides
    // nothing (another user's import may have attached it), and nothing is written for the choice.
    const heldOnly = await byIsin({ currency: "USD", symbol: "WPLA" }, [second]);
    expect(heldOnly).toMatchObject({ status: "RESOLVED", instrumentId: second, tentative: "own", aliasesToAttach: [] });
    // Unless this commit's own trades name the ticker's line: the user is starting to trade it.
    await expect(byIsin({ currency: "USD", symbol: "WPLA" }, [second], [dollar])).resolves.toMatchObject({ status: "RESOLVED", instrumentId: dollar });
    // Without a ticker of either, the user's own ledger says which; without that the older.
    await expect(byIsin({ currency: "USD" }, [second])).resolves.toMatchObject({ status: "RESOLVED", instrumentId: second, tentative: "own" });
    await expect(byIsin({ currency: "USD" })).resolves.toMatchObject({ status: "RESOLVED", instrumentId: dollar, tentative: "age" });
    await expect(byIsin({ currency: "USD" }, [dollar, second])).resolves.toMatchObject({ status: "RESOLVED", instrumentId: dollar, tentative: "age" });
    // What the user holds in another currency does not settle it.
    await expect(byIsin({ currency: "USD" }, [sterling])).resolves.toMatchObject({ status: "RESOLVED", instrumentId: dollar });
    // No currency stated: every line is a candidate, and the same order of tie-breaks applies.
    await expect(byIsin({}, [sterling])).resolves.toMatchObject({ status: "RESOLVED", instrumentId: sterling });
    await expect(byIsin({ symbol: "WPLB" })).resolves.toMatchObject({ status: "RESOLVED", instrumentId: sterling });
    await expect(byIsin({ symbol: "WPLB" }, [dollar])).resolves.toMatchObject({ status: "RESOLVED", instrumentId: dollar, tentative: "own" });
    await expect(byIsin({ symbol: "WPLB" }, [dollar], [sterling])).resolves.toMatchObject({ status: "RESOLVED", instrumentId: sterling });
    await expect(byIsin({ symbol: "WPLB" }, [dollar, sterling])).resolves.toMatchObject({ status: "RESOLVED", instrumentId: sterling });
    await expect(byIsin({})).resolves.toMatchObject({ status: "RESOLVED", instrumentId: dollar });
    // A currency no line trades in is a line the catalogue does not have yet.
    await expect(byIsin({ currency: "EUR" })).resolves.toMatchObject({ status: "UNRESOLVED" });
    const euro = await resolve({ isin: LN.isin, name, currency: "EUR" });
    expect([dollar, sterling, second]).not.toContain(euro);
    await expect(byIsin({ currency: "EUR" })).resolves.toMatchObject({ status: "RESOLVED", instrumentId: euro });
    expect(await instrumentsWithIsin(LN.isin)).toHaveLength(4);
  });

  it("refuses a listing's identifier that a sibling line holds, and never copies it onto a second line", async () => {
    const dollar = await resolve({ ...usdLine, figi: XA.figi });
    const sterling = await resolve(gbpLine);
    // The sterling line's contract id with the dollar line's FIGI: the two disagree about the line.
    await expect(findInstrumentByIdentity(prisma, { ...gbpLine, figi: XA.figi })).resolves.toEqual({ status: "CONTRADICTORY", fields: ["figi"] });
    // A contract id no line holds, with that FIGI: no new line is made to carry it a second time.
    const third: InstrumentIdentity = { symbol: "WPLC", name, isin: LN.isin, exchange: "AEB", currency: "USD", figi: XA.figi, aliases: conid(LN.otherConid) };
    await expect(findInstrumentByIdentity(prisma, third)).resolves.toEqual({ status: "CONTRADICTORY", fields: ["figi"] });
    await expect(resolve(third)).rejects.toMatchObject({ status: 409 });
    expect((await instrumentsWithIsin(LN.isin)).map((instrument) => instrument.id).sort()).toEqual([dollar, sterling].sort());
    // Without a contract id, the FIGI names its line whatever currency the row states.
    await expect(findInstrumentByIdentity(prisma, { isin: LN.isin, name, figi: XA.figi, currency: "GBP" })).resolves.toMatchObject({ status: "RESOLVED", instrumentId: dollar });
  });

  it("lets only a trade say what a line trades in: a dividend that comes first makes a line of unknown currency, which the trade under its ticker then claims", async () => {
    // A distribution of the sterling line, paid in dollars, before any trade of it is known.
    const paid = await resolve({ symbol: "WPLB", name, isin: LN.isin, currency: "USD" }, { lineCurrency: null });
    expect((await prisma.instrument.findUniqueOrThrow({ where: { id: paid } })).currency).toBeNull();
    // A trade of another ticker in dollars is not that line: two tickers under one ISIN are two lines.
    const dollar = await resolve({ symbol: "WPLA", name, isin: LN.isin, currency: "USD" });
    expect(dollar).not.toBe(paid);
    // The sterling line's own trade claims the line and states its currency.
    await expect(resolve(penceRow)).resolves.toBe(paid);
    expect((await prisma.instrument.findUniqueOrThrow({ where: { id: paid } })).currency).toBe("GBX");
    // A later distribution of each line, whatever currency it is paid in, finds its line by the ticker.
    await expect(resolve({ symbol: "WPLB", name, isin: LN.isin, currency: "USD" }, { lineCurrency: null })).resolves.toBe(paid);
    await expect(resolve({ symbol: "WPLA", name, isin: LN.isin, currency: "GBP" }, { lineCurrency: null })).resolves.toBe(dollar);
    expect(await instrumentsWithIsin(LN.isin)).toHaveLength(2);
    expect((await prisma.instrument.findUniqueOrThrow({ where: { id: dollar } })).currency).toBe("USD");
  });

  it("makes a new line for a contract id nothing matched, however well a line of unknown currency would fit", async () => {
    // A distribution created the line under the ticker, with no currency and no contract id.
    const paid = await resolve({ symbol: "WPLB", name, isin: LN.isin, currency: "USD" }, { lineCurrency: null });
    // Another broker's trade under the same ticker with its own contract id: the id would be
    // attached for good, so it does not claim the line of unknown currency.
    const contract = await resolve(gbpLine);
    expect(contract).not.toBe(paid);
    expect(await aliasesOf(paid)).not.toContain(`ibkr/conid/${LN.gbpConid}`);
    expect((await prisma.instrument.findUniqueOrThrow({ where: { id: paid } })).currency).toBeNull();
    // The one line in the contract's stated currency is evidence enough (`usdLine` gives no ticker of the broker's).
    const dollar = await resolve({ symbol: "WPLA", name, isin: LN.isin, currency: "USD", aliases: [{ source: "ibkr", aliasType: "symbol", aliasValue: "WPLA" }] });
    await expect(resolve(usdLine)).resolves.toBe(dollar);
    expect(await aliasesOf(dollar)).toContain(`ibkr/conid/${LN.usdConid}`);
    expect(await instrumentsWithIsin(LN.isin)).toHaveLength(3);
  });

  it("never joins a stated currency to a line a broker holds under a contract id without one, and lets that broker's own row state it", async () => {
    // The broker's line, from a statement that gave no currency for it.
    const unstated = await resolve({ symbol: "WPLA", name, isin: LN.isin, exchange: "LSEETF", aliases: conid(LN.usdConid) });
    expect((await prisma.instrument.findUniqueOrThrow({ where: { id: unstated } })).currency).toBeNull();
    // Another broker's row in pence is not that line; it would have been, had unknown meant any.
    const sterling = await resolve(penceRow);
    expect(sterling).not.toBe(unstated);
    // The broker's own later row finds the line by its contract id and states what it trades in.
    await expect(resolve(usdLine)).resolves.toBe(unstated);
    expect((await prisma.instrument.findUniqueOrThrow({ where: { id: unstated } })).currency).toBe("USD");
    // Every earlier row still finds the line it was stored on.
    await expect(resolve(penceRow)).resolves.toBe(sterling);
    expect(await instrumentsWithIsin(LN.isin)).toHaveLength(2);
  });

  it("writes nothing to the catalogue for a line chosen by the user's own ledger, by default, or by age", async () => {
    const dollar = await resolve(usdLine);
    const second = await resolve({ symbol: "WPLC", name, isin: LN.isin, exchange: "AEB", currency: "USD", aliases: conid(LN.otherConid) });
    const schwab = { source: "schwab", aliasType: "symbol", aliasValue: "WPLB" };
    const row: InstrumentIdentity = { symbol: "WPLB", name, isin: LN.isin, currency: "USD", aliases: [schwab] };
    const holding = (id: string) => ({ own: async (ids: string[]) => new Set(ids.filter((each) => each === id)) });
    const before = { dollar: await aliasesOf(dollar), second: await aliasesOf(second) };

    // Chosen by what this user holds: another user's lookup must not find the line by this row's ticker afterwards.
    await expect(findInstrumentByIdentity(prisma, row, holding(second))).resolves.toEqual({
      status: "RESOLVED",
      instrumentId: second,
      aliasesToAttach: [],
      tentative: "own",
      unheldTickers: [aliasKeyOf("canonical", "WPLB"), aliasKeyOf("schwab", "WPLB")]
    });
    await expect(resolve(row, holding(second))).resolves.toBe(second);
    // Chosen by age.
    await expect(resolve(row)).resolves.toBe(dollar);
    expect({ dollar: await aliasesOf(dollar), second: await aliasesOf(second) }).toEqual(before);
    expect(await prisma.instrumentAlias.count({ where: { aliasType: "symbol-shared", instrumentId: { in: [dollar, second] } } })).toBe(0);
    // A guess by age claims nothing for a ticker another security holds either: a marker on the
    // guessed line would change what that ticker alone means for other users who hold the line.
    await resolve({ symbol: "WPOT", name: "WP22 Other Corp", isin: RT.isin, currency: "USD" });
    await expect(findInstrumentByIdentity(prisma, { symbol: "WPOT", name, isin: LN.isin, currency: "USD" })).resolves.toMatchObject({ instrumentId: dollar, tentative: "age" });
    await expect(resolve({ symbol: "WPOT", name, isin: LN.isin, currency: "USD" })).resolves.toBe(dollar);
    expect(await prisma.instrumentAlias.count({ where: { aliasType: "symbol-shared" , aliasValue: { startsWith: "WPOT" } } })).toBe(0);
    // The single line, for a row that states no currency: found, and nothing of the row attached.
    const sterling = await resolve(gbpLine);
    await prisma.instrument.deleteMany({ where: { id: { in: [dollar, second] } } });
    await expect(findInstrumentByIdentity(prisma, { symbol: "WPLA", name, isin: LN.isin, aliases: [{ ...schwab, aliasValue: "WPLA" }] })).resolves.toEqual({
      status: "RESOLVED",
      instrumentId: sterling,
      aliasesToAttach: [],
      tentative: "default",
      unheldTickers: [aliasKeyOf("canonical", "WPLA"), aliasKeyOf("schwab", "WPLA")]
    });
  });

  it("still refuses a contract id that names an instrument which is no line of the ISIN", async () => {
    await resolve(usdLine);
    await resolve({ symbol: "WPOT", name: "WP22 Other Corp", isin: RT.isin, exchange: "NYSE", currency: "USD", aliases: conid(RT.conid) });
    await expect(findInstrumentByIdentity(prisma, { ...gbpLine, aliases: conid(RT.conid) })).resolves.toEqual({ status: "CONTRADICTORY", fields: ["conid"] });
  });

  it("imports two statements that buy two contracts of one ISIN as two holdings", async () => {
    await importIbkr(ibkr("January 1, 2025 - March 31, 2025", "2025-01-06", { symbols: "WPLA", conid: LN.usdConid, securityId: LN.isin, exchange: "LSEETF", description: "WP22 LINES FUND" }, 5), "dollar.csv");
    const other = ibkr("January 1, 2025 - March 31, 2025", "2025-01-07", { symbols: "WPLC", conid: LN.otherConid, securityId: LN.isin, exchange: "AEB", description: "WP22 LINES FUND" }, 3).replaceAll("U9200001", "U9200003");
    await importIbkr(other, "other.csv");
    const ids = await ledgerInstrumentIds();
    expect(ids).toHaveLength(2);
    expect((await instrumentsWithIsin(LN.isin)).map((instrument) => instrument.id).sort()).toEqual([...ids].sort());
    // The same files again write nothing: each row finds its own line.
    const again = await importIbkr(other, "other-again.csv");
    expect(again).toMatchObject({ insertedCount: 0, conflictCount: 0 });
    expect(again.duplicateCount).toBeGreaterThan(0);
    expect(await ledgerInstrumentIds()).toHaveLength(2);
  });
});
