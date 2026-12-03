import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseIbkrStatement } from "@/lib/import/ibkr-statement";
import { parseSchwabExports, type SchwabImportOptions } from "@/lib/import/schwab";
import { computeDedupKey } from "@/lib/ledger/dedup";
import type { CanonicalTransaction } from "@/lib/ledger/types";

/**
 * Row import identities must not move when a format learns a new instrument identifier (WP22:
 * Interactive Brokers stocks gain their ISIN, a Schwab profile may give one). A file imported
 * before that change and imported again must add nothing, so every row's `computeDedupKey` stays
 * exactly what it was. A change that moves any one row's identity changes the digests below.
 *
 * Both formats give every row its own id (`externalId`), so a row's identity never hashes its
 * instrument. `identityFacts` (which does, ISIN first) numbers only rows without an id; these
 * formats have none, and the tests hold them to that.
 *
 * Every figure here is synthetic.
 */

const IBKR_ACCOUNT = { institutionSlug: "ibkr", durableKey: "num:U0000009", name: "IBKR pins", currency: "USD" };

const IBKR_LINES = [
  "Statement,Header,Field Name,Field Value",
  "Statement,Data,Title,Activity Statement",
  'Statement,Data,Period,"January 2, 2024 - March 28, 2024"',
  "Account Information,Header,Field Name,Field Value",
  "Account Information,Data,Account,U0000009",
  "Account Information,Data,Base Currency,USD",
  "Cash Report,Header,Currency Summary,Currency,Total,Securities,Futures",
  "Cash Report,Data,Starting Cash,USD,1000,1000,0",
  "Cash Report,Data,Ending Cash,USD,1000,1000,0",
  "Open Positions,Header,DataDiscriminator,Asset Category,Currency,Symbol,Quantity,Mult",
  "Open Positions,Data,Summary,Stocks,USD,ABC,5,1",
  "Open Positions,Data,Summary,Stocks,USD,DEF,4,1",
  "Open Positions,Data,Summary,Stocks,USD,NEWT,3,1",
  "Open Positions,Data,Summary,Mutual Funds,USD,FNDX,2,1",
  "Open Positions,Total,,Stocks,USD,,,",
  "Trades,Header,DataDiscriminator,Asset Category,Currency,Symbol,Date/Time,Quantity,T. Price,C. Price,Proceeds,Comm/Fee,Basis,Code",
  'Trades,Data,Order,Stocks,USD,ABC,"2024-01-04, 10:05:00",5,100,101,-500,-1,501,O',
  'Trades,Data,Order,Stocks,USD,DEF,"2024-01-05, 11:00:00",4,50,50,-200,-1,201,O',
  'Trades,Data,Order,Stocks,USD,OLDT,"2024-01-08, 12:00:00",3,20,20,-60,-1,61,O',
  'Trades,Data,Order,Mutual Funds,USD,FNDX,"2024-01-09, 09:30:00",2,10,10,-20,0,20,O',
  "Deposits & Withdrawals,Header,Currency,Settle Date,Description,Amount",
  "Deposits & Withdrawals,Data,USD,2024-01-03,Electronic Fund Transfer,784",
  "Deposits & Withdrawals,Data,Total,,,784",
  "Dividends,Header,Currency,Date,Description,Amount",
  "Dividends,Data,USD,2024-02-15,ABC(US00000ABC09) Cash Dividend USD 0.20 per Share (Ordinary Dividend),1",
  "Dividends,Data,Total,,,1",
  "Withholding Tax,Header,Currency,Date,Description,Amount,Code",
  "Withholding Tax,Data,USD,2024-02-15,ABC(US00000ABC09) Cash Dividend USD 0.20 per Share - US Tax,-0.15,",
  "Withholding Tax,Data,Total,,,-0.15,",
  "Financial Instrument Information,Header,Asset Category,Symbol,Description,Conid,Security ID,Underlying,Listing Exch,Multiplier,Type,Code",
  "Financial Instrument Information,Data,Stocks,ABC,ABC CORP,111,US00000ABC09,,NASDAQ,1,COMMON,",
  "Financial Instrument Information,Data,Stocks,DEF,DEF HOLDINGS,222,00000D107,,NYSE,1,COMMON,",
  'Financial Instrument Information,Data,Stocks,"OLDT, NEWT",NEWT GROUP,333,US00000QRS05,,NYSE,1,COMMON,',
  "Financial Instrument Information,Data,Mutual Funds,FNDX,SAMPLE FUND,444,IE00000FND04,,FUNDSERV,1,,",
  "Codes,Header,Code,Meaning",
  "Codes,Data,O,Opening Trade"
];

const SCHWAB_OPTIONS: SchwabImportOptions = {
  account: { institutionSlug: "schwab", durableKey: "brokerage", name: "Schwab pins", currency: "USD" },
  instruments: { ACME: { exchange: "NASDAQ", name: "ACME INC" }, WIDG: { exchange: "NYSE" } },
  brokerageRef: "...111",
  awardsRef: "...222"
};

const BROKERAGE_HEADER = '"Date","Action","Symbol","Description","Quantity","Price","Fees & Comm","Amount"';
const AWARD_HEADER =
  '"Date","Action","Symbol","Description","Quantity","FeesAndCommissions","DisbursementElection","Amount","AwardDate","AwardId",' +
  '"VestDate","VestFairMarketValue","Type","Shares","SalePrice","SubscriptionDate","SubscriptionFairMarketValue","PurchaseDate",' +
  '"PurchasePrice","PurchaseFairMarketValue","DispositionType","GrantId","GrossProceeds","TotalCostBasis","RealizedGainLoss","HoldingPeriod"';
const line = (cells: string[]) => cells.map((cell) => `"${cell}"`).join(",");
function award(cells: Record<string, string>) {
  const columns = AWARD_HEADER.replaceAll('"', "").split(",");
  return line(columns.map((column) => cells[column] ?? ""));
}

const SCHWAB_BROKERAGE = [
  BROKERAGE_HEADER,
  line(["01/03/2013", "MoneyLink Transfer", "", "Tfr SOME BANK, N/A", "", "", "", "$1,000.00"]),
  line(["01/04/2013", "Buy", "WIDG", "WIDGET CO", "10", "$20.00", "$1.00", "-$201.00"]),
  line(["02/15/2013", "Qualified Dividend", "WIDG", "WIDGET CO", "", "", "", "$3.00"]),
  line(["02/15/2013", "NRA Tax Adj", "WIDG", "WIDGET CO", "", "", "", "-$0.45"]),
  line(["03/01/2013", "Sell", "WIDG", "WIDGET CO", "4", "$25.00", "$1.00", "$99.00"]),
  line(["05/02/2013", "Journaled Shares", "ACME", "ACME INC", "5", "$101.00", "", ""]),
  line(["05/03/2013", "Sell", "ACME", "ACME INC", "5", "$102.00", "", "$510.00"])
].join("\n");

const SCHWAB_AWARDS = [
  AWARD_HEADER,
  award({ Date: "05/02/2013", Action: "Journal", Symbol: "ACME", Description: "Share Transfer", Quantity: "5" }),
  award({ VestDate: "04/25/2013", VestFairMarketValue: "$100.00", Type: "RS", Shares: "5", GrantId: "A1" }),
  award({ Date: "04/29/2013", Action: "Deposit", Symbol: "ACME", Description: "RS", Quantity: "5" }),
  award({ AwardDate: "01/02/2010", AwardId: "A1", VestDate: "04/25/2013", VestFairMarketValue: "$100.00" })
].join("\n");

function digest(rows: CanonicalTransaction[], key: (tx: CanonicalTransaction) => string) {
  return crypto.createHash("sha256").update(rows.map(key).join("\n")).digest("hex");
}

describe("row import identities do not move (WP22)", () => {
  it("keeps every Interactive Brokers row's identity", () => {
    const result = parseIbkrStatement(IBKR_LINES.join("\n"), { account: IBKR_ACCOUNT });
    expect(result.heldOut).toEqual([]);
    expect(result.transactions).toHaveLength(PINS.ibkr.rows);
    expect(result.transactions.every((tx) => tx.externalId)).toBe(true);
    expect(digest(result.transactions, computeDedupKey)).toBe(PINS.ibkr.dedupKeys);
    // The statement now gives ABC its ISIN (a valid Security ID); DEF's CUSIP gives none.
    const isins = new Map(result.transactions.flatMap((tx) => (tx.instrument ? [[tx.instrument.symbol, tx.instrument.isin]] : [])));
    expect(Object.fromEntries(isins)).toEqual({ ABC: "US00000ABC09", DEF: undefined, NEWT: "US00000QRS05", FNDX: "IE00000FND04" });
  });

  it("gives every Interactive Brokers row the same identity when its stocks state no ISIN", () => {
    // Financial Instrument Information without a stock's Security ID: the statement as it read before stocks carried one.
    const lines = IBKR_LINES.map((line) => (line.startsWith("Financial Instrument Information,Data,Stocks,") ? line.replace(/,(US00000ABC09|00000D107|US00000QRS05),/, ",,") : line));
    const result = parseIbkrStatement(lines.join("\n"), { account: IBKR_ACCOUNT });
    expect(result.heldOut).toEqual([]);
    expect(result.transactions.filter((tx) => tx.instrument?.assetType !== "fund").every((tx) => tx.instrument?.isin === undefined)).toBe(true);
    expect(digest(result.transactions, computeDedupKey)).toBe(PINS.ibkr.dedupKeys);
  });

  it("keeps every Schwab row's identity", () => {
    const result = parseSchwabExports({ brokerage: SCHWAB_BROKERAGE, awards: SCHWAB_AWARDS }, SCHWAB_OPTIONS);
    expect(result.problems).toEqual([]);
    expect(result.transactions).toHaveLength(PINS.schwab.rows);
    expect(result.transactions.every((tx) => tx.externalId)).toBe(true);
    expect(digest(result.transactions, computeDedupKey)).toBe(PINS.schwab.dedupKeys);
  });

  it("keeps every Schwab row's identity when the profile gives ISINs", () => {
    const instruments = {
      ACME: { ...SCHWAB_OPTIONS.instruments.ACME, isin: "US00000ABD08" },
      WIDG: { ...SCHWAB_OPTIONS.instruments.WIDG, isin: "US00000XYZ08" }
    };
    const result = parseSchwabExports({ brokerage: SCHWAB_BROKERAGE, awards: SCHWAB_AWARDS }, { ...SCHWAB_OPTIONS, instruments });
    expect(result.problems).toEqual([]);
    expect(result.transactions.filter((tx) => tx.instrument).every((tx) => tx.instrument?.isin)).toBe(true);
    expect(digest(result.transactions, computeDedupKey)).toBe(PINS.schwab.dedupKeys);
  });
});

/**
 * Schwab: computed on the code before WP22. Interactive Brokers: computed when a trade's identity
 * became its contract id, time, quantity, and price (statement summary version 3); the test below
 * that removes the ISINs shows the identity still does not hash one.
 */
const PINS = {
  ibkr: { rows: 7, dedupKeys: "cd335eb0a47018f7c00e489dfc1219c0539cde8c9a4a377d0945ef41bf55c099" },
  schwab: { rows: 8, dedupKeys: "54eca45b013f5a853178494d5f28952fc3f6d2a11fbb142d251f716fc9137c1c" }
};
