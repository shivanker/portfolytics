import { describe, expect, it } from "vitest";
import { TransactionType } from "@prisma/client";
import { Decimal } from "@/lib/decimal";
import {
  avivaContractNoteProfileSchema,
  avivaNoteFundIsin,
  avivaNoteTransactions,
  checkAvivaContractNotes,
  checkAvivaTransactionHistory,
  bankHolidays,
  matchAvivaNoteTrades,
  parseAvivaContractNote,
  parseAvivaTransactionHistory,
  type LedgerTradeForMatching
} from "@/lib/import/aviva-contract-note";

// Every name, number, and date here is invented.
const account = { institutionSlug: "aviva_mymoney", durableKey: "main", name: "Pension test", currency: "GBP" };
const LISTED = "GB00B0AAAA10";
const OWN = "GB00BBBBBBB2";
const funds = {
  [LISTED]: { name: "Example Listed Index Trust I Acc" },
  [OWN]: { name: "Example Global Equity Fund", statementNames: ["Av MyM Example Global"] }
};

const LETTER = [
  "Mr A Member                                              Your scheme helpline",
  "21 January 2025",
  "Account number - AB1234567",
  "Contract note",
  "We’ve completed some trades for you",
  "                                                         Page 1 of 2"
];

/** A "Contract note": an exchange-traded fund, with a SEDOL and an order type. */
const CONTRACT_NOTE = [
  ...LETTER,
  "       You have SOLD",
  "       Investment Name:       Example Listed Idx Trst I",
  "                              Acc",
  "       Account number:        AB1234567-001",
  "       Order reference:       700000101",
  "       Execution date/time:   12 May 2025 15:00:00.000",
  "       Settlement date:       16/05/2025",
  "       Exchange:              London Stock Exchange",
  "       Order type:            QUANTITY",
  "       Number of units:       7.9310",
  "       Price:                 £2.5220",
  "       ISIN:",
  "       SEDOL:                 B0AAAA1",
  "       Citicode:              EX01.LN",
  "       Consideration                           £20.00",
  "Visit example.co.uk to keep track of your money",
  "                                                         Page 2 of 2"
].join("\n");

/** A "Deal confirmation notice": the provider's own fund, by name only, two trades, then a letter page before a third. */
const DEAL_NOTICE = [
  ...LETTER,
  "       You have PURCHASED:",
  "       Investment Name:       Av MyM Example Global",
  "                              Equity Tracker",
  "       Account number:        AB1234567-001",
  "       Order reference:       700000202",
  "       Execution date:        20 Jan 2025 23:59:00.000",
  "       Settlement date:       20/01/2025",
  "       Number of units:       118.2500",
  "       Price                  £5.0740",
  "       Consideration:         £600.00",
  "       You have SOLD:",
  "       Investment Name:       Av MyM Example Global",
  "                              Equity Tracker",
  "       Account number:        AB1234567-001",
  "       Order reference:       700000201",
  "       Execution date:        07 Jan 2025 23:59:00.000",
  "       Settlement date:       09/01/2025",
  "       Number of units:       2.0000",
  "       Price                  £5.0100",
  "       Consideration:         £10.02",
  "                                                         Page 2 of 4",
  ...LETTER,
  "       You have PURCHASED",
  "       Investment Name:       Example Listed Idx Trst I Acc",
  "       Account number:        AB1234567-001",
  "       Order reference:       700000203",
  "       Execution date/time:   20 Jan 2025 15:00:00.000",
  "       Settlement date:       24/01/2025",
  "       Order type:            VALUE",
  "       Number of units:       200.0000",
  "       Price:                 £2.4000",
  "       SEDOL:                 B0AAAA1",
  "       Total Consideration                    £480.00"
].join("\n");

const withIsin = <T extends { name: string; sedol: string | null }>(trade: T) => ({ ...trade, isin: avivaNoteFundIsin(trade, funds) as string });
const allNoteTrades = () => [...parseAvivaContractNote(DEAL_NOTICE).trades, ...parseAvivaContractNote(CONTRACT_NOTE).trades].map(withIsin);

describe("parseAvivaContractNote", () => {
  it("reads a contract note, joining a name that wraps", () => {
    const { trades, problems } = parseAvivaContractNote(CONTRACT_NOTE);
    expect(problems).toEqual([]);
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({
      side: "SELL",
      name: "Example Listed Idx Trst I Acc",
      planNumber: "AB1234567",
      orderReference: "700000101",
      executedOn: "2025-05-12",
      settlesOn: "2025-05-16",
      orderType: "QUANTITY",
      sedol: "B0AAAA1"
    });
    expect([trades[0].units.toFixed(), trades[0].price.toFixed(), trades[0].value.toFixed(2)]).toEqual(["7.931", "2.522", "20.00"]);
  });

  it("reads every trade of a notice with several, across its letter pages", () => {
    const { trades, problems } = parseAvivaContractNote(DEAL_NOTICE);
    expect(problems).toEqual([]);
    expect(trades.map((trade) => [trade.side, trade.orderReference, trade.executedOn, trade.value.toFixed(2), trade.sedol])).toEqual([
      ["BUY", "700000202", "2025-01-20", "600.00", null],
      ["SELL", "700000201", "2025-01-07", "10.02", null],
      ["BUY", "700000203", "2025-01-20", "480.00", "B0AAAA1"]
    ]);
    expect(trades[0].name).toBe("Av MyM Example Global Equity Tracker");
    expect(trades[0].orderType).toBeNull();
  });

  it("reports a trade with a field missing, figures that do not agree, or too many decimal places", () => {
    const noUnits = CONTRACT_NOTE.replace("       Number of units:       7.9310\n", "");
    expect(parseAvivaContractNote(noUnits)).toEqual({ trades: [], problems: ["SOLD Example Listed Idx Trst I Acc (order 700000101): no Number of units"] });
    const wrong = parseAvivaContractNote(CONTRACT_NOTE.replace("£20.00", "£30.00"));
    expect(wrong.problems).toEqual(["SOLD Example Listed Idx Trst I Acc (order 700000101): 7.931 units at 2.522 is not 30.00"]);
    const long = parseAvivaContractNote(CONTRACT_NOTE.replace("7.9310", "7.9310000000001"));
    expect(long).toEqual({ trades: [], problems: ["SOLD Example Listed Idx Trst I Acc (order 700000101): units, price, or consideration has more than 12 decimal places"] });
  });

  it("reports text that is not a confirmation", () => {
    expect(parseAvivaContractNote("Here's your pension update").problems).toEqual(["no trades found: this is not an Aviva trade confirmation"]);
  });
});

describe("avivaNoteFundIsin", () => {
  it("finds a listed fund by its SEDOL and the provider's own fund by how its name starts", () => {
    expect(avivaNoteFundIsin({ name: "Whatever the note calls it", sedol: "B0AAAA1" }, funds)).toBe(LISTED);
    expect(avivaNoteFundIsin({ name: "Av MyM Example Global Equity Tracker", sedol: null }, funds)).toBe(OWN);
    expect(avivaNoteFundIsin({ name: "Av MyM Example-Global Equity Tracker", sedol: null }, funds)).toBe(OWN);
  });

  it("gives nothing when a SEDOL alone names one fund and the printed name exactly one other", () => {
    // The SEDOL selects the listed fund; the name is unmistakably the provider's own fund.
    expect(avivaNoteFundIsin({ name: "Av MyM Example Global Equity Tracker", sedol: "B0AAAA1" }, funds)).toBeNull();
    expect(avivaNoteFundIsin({ name: "Example Listed Index Trust I Acc", sedol: "B0AAAA1" }, funds)).toBe(LISTED);
    expect(parseAvivaContractNote(CONTRACT_NOTE.replace("Example Listed Idx Trst I", "Av MyM Example Global").replace("                              Acc", "                              Equity Tracker")).problems).toEqual([]);
    const checked = checkAvivaContractNotes(
      [{ filename: "n.txt", text: CONTRACT_NOTE.replace("Example Listed Idx Trst I", "Av MyM Example Global").replace("                              Acc", "                              Equity Tracker"), extraction: {} }],
      avivaContractNoteProfileSchema.parse({ account: { institutionSlug: "aviva_mymoney", institutionName: "Aviva", durableKey: "main", name: "Pension test", accountType: "PENSION", currency: "GBP" }, planNumber: "AB1234567", funds })
    );
    expect(checked.trades).toEqual([]);
    expect(checked.problems).toEqual([expect.stringMatching(/^n\.txt: order 700000101: "Av MyM Example Global Equity Tracker" \(SEDOL B0AAAA1\) matches no one fund in the profile, or its identifiers disagree$/)]);
  });

  it("gives nothing for a fund the profile does not have", () => {
    expect(avivaNoteFundIsin({ name: "Some Other Fund", sedol: "B9ZZZZ9" }, funds)).toBeNull();
    expect(avivaNoteFundIsin({ name: "Some Other Fund", sedol: null }, funds)).toBeNull();
  });
});

describe("matchAvivaNoteTrades", () => {
  const trade = (side: "BUY" | "SELL", units: string, executedOn: string, value: string, orderReference = "700000900", isin = LISTED) => ({
    side,
    units: new Decimal(units),
    unitPlaces: (units.split(".")[1] ?? "").length,
    value: new Decimal(value),
    executedOn,
    orderReference,
    isin
  });
  const row = (id: string, side: "BUY" | "SELL", units: string, date: string, value: string, extra: Partial<LedgerTradeForMatching> = {}): LedgerTradeForMatching => ({
    id,
    side,
    units: new Decimal(units),
    date,
    value: new Decimal(value),
    currency: "GBP",
    valueSource: "stated",
    price: null,
    orderReference: null,
    isin: LISTED as string | null,
    ...extra
  });

  it("finds a trade the ledger has under a later date, with units rounded to three places and the same value", () => {
    const result = matchAvivaNoteTrades([trade("SELL", "1234.5678", "2025-02-17", "3086.42", "1"), trade("BUY", "98.7654", "2025-02-18", "246.91", "2")], [
      row("a", "SELL", "1234.568", "2025-02-18", "3086.42"),
      row("b", "BUY", "98.765", "2025-02-18", "246.91")
    ]);
    expect(result.problems).toEqual([]);
    expect(result.fresh).toEqual([]);
    expect(result.matched.map((pair) => pair.ledger.id)).toEqual(["a", "b"]);
  });

  it("leaves a trade unmatched when the fund, the direction, the units, the value, or the week differs", () => {
    const ledger = [
      row("fund", "BUY", "100", "2025-03-19", "250.00", { isin: OWN }),
      row("none", "BUY", "100", "2025-03-19", "250.00", { isin: null }),
      row("side", "SELL", "100", "2025-03-19", "250.00"),
      row("units", "BUY", "100.001", "2025-03-19", "250.00"),
      row("value", "BUY", "100", "2025-03-19", "255.00"),
      row("week", "BUY", "100", "2025-03-25", "250.00")
    ];
    const result = matchAvivaNoteTrades([trade("BUY", "100.0000", "2025-03-19", "250.00")], ledger);
    expect(result.matched).toEqual([]);
    expect(result.fresh).toHaveLength(1);
  });

  it("allows a value reconstructed from a rounded price only the rounding that price explains", () => {
    // 400 units at a price stored to four places explain two pence; a pound does not.
    const priced = (value: string) => row("r", "BUY", "400", "2025-03-19", value, { price: new Decimal("2.5000"), valueSource: "fromPrice" });
    expect(matchAvivaNoteTrades([trade("BUY", "400.0000", "2025-03-19", "1000.00")], [priced("1000.02")]).matched).toHaveLength(1);
    expect(matchAvivaNoteTrades([trade("BUY", "400.0000", "2025-03-19", "1000.00")], [priced("1001.00")]).fresh).toHaveLength(1);
  });

  it("compares a value its source stated to the penny exactly, however many units", () => {
    // A million units at a price stored to four places once allowed fifty pounds of difference.
    const stated = (value: string) => row("s", "BUY", "1000000", "2025-03-19", value, { price: new Decimal("2.5000") });
    const million = trade("BUY", "1,000,000.0000".replace(/,/g, ""), "2025-03-19", "2500000.00");
    expect(matchAvivaNoteTrades([million], [stated("2500000.00")]).matched).toHaveLength(1);
    expect(matchAvivaNoteTrades([million], [stated("2500050.01")]).fresh).toHaveLength(1);
    expect(matchAvivaNoteTrades([million], [stated("2500000.01")]).fresh).toHaveLength(1);
  });

  it("never matches a trade in pounds to a row in another currency", () => {
    const dollars = row("usd", "BUY", "100", "2025-03-19", "250.00", { currency: "USD" });
    expect(matchAvivaNoteTrades([trade("BUY", "100.0000", "2025-03-19", "250.00")], [dollars])).toMatchObject({ matched: [], problems: [] });
    expect(matchAvivaNoteTrades([trade("BUY", "100.0000", "2025-03-19", "250.00")], [dollars]).fresh).toHaveLength(1);
    const loaded = row("note-usd", "BUY", "100", "2025-03-19", "250.00", { currency: "USD", orderReference: "700000900" });
    expect(matchAvivaNoteTrades([trade("BUY", "100.0000", "2025-03-19", "250.00")], [loaded]).problems).toEqual([expect.stringMatching(/^order 700000900 is in the ledger as/)]);
  });

  it("refuses to choose between rows that are not copies, rather than taking the closest", () => {
    const result = matchAvivaNoteTrades([trade("BUY", "33.5000", "2025-03-19", "100.50")], [
      row("far", "BUY", "33.5", "2025-03-23", "100.50"),
      row("near", "BUY", "33.5", "2025-03-20", "100.50")
    ]);
    expect(result.matched).toEqual([]);
    expect(result.fresh).toEqual([]);
    expect(result.problems).toEqual([expect.stringMatching(/^order 700000900 .* could be any of 2 ledger row\(s\).*will not choose$/)]);
  });

  it("pairs copies of one trade with rows, and leaves the copy the ledger lacks new", () => {
    const copies = [trade("BUY", "33.5000", "2025-03-19", "100.50", "1"), trade("BUY", "33.5000", "2025-03-19", "100.50", "2")];
    const two = matchAvivaNoteTrades(copies, [row("far", "BUY", "33.5", "2025-03-23", "100.50"), row("near", "BUY", "33.5", "2025-03-20", "100.50")]);
    expect(two.problems).toEqual([]);
    expect(two.matched.map((pair) => [pair.trade.orderReference, pair.ledger.id])).toEqual([["1", "near"], ["2", "far"]]);
    const one = matchAvivaNoteTrades(copies, [row("only", "BUY", "33.5", "2025-03-19", "100.50")]);
    expect(one.matched.map((pair) => pair.trade.orderReference)).toEqual(["1"]);
    expect(one.fresh.map((fresh) => fresh.orderReference)).toEqual(["2"]);
  });

  it("lets a row this importer wrote answer only for its own order, which must agree with it", () => {
    const loaded = row("note", "BUY", "33.5", "2025-03-19", "100.50", { orderReference: "700000900" });
    expect(matchAvivaNoteTrades([trade("BUY", "33.5000", "2025-03-19", "120.00", "700000901")], [loaded]).fresh).toHaveLength(1);
    expect(matchAvivaNoteTrades([trade("BUY", "33.5000", "2025-03-20", "100.50")], [loaded]).matched).toHaveLength(1);
    const changed = matchAvivaNoteTrades([trade("SELL", "33.5000", "2025-03-19", "100.50")], [loaded]);
    expect(changed.matched).toEqual([]);
    expect(changed.fresh).toEqual([]);
    expect(changed.problems).toEqual([expect.stringMatching(/^order 700000900 is in the ledger as 2025-03-19 BUY 33\.5 .* and here as 2025-03-19 SELL .*roll back/)]);
  });

  it("never lets a row an earlier run recorded for one order answer for another", () => {
    const claimed = row("statement", "BUY", "33.5", "2025-03-19", "100.50", { claimedBy: "700000800" });
    expect(matchAvivaNoteTrades([trade("BUY", "33.5000", "2025-03-19", "100.50")], [claimed]).fresh).toHaveLength(1);
    expect(matchAvivaNoteTrades([trade("BUY", "33.5000", "2025-03-19", "100.50", "700000800")], [claimed]).matched).toHaveLength(1);
  });

  it("keeps an order an earlier run bound to a row bound to it, refusing a second row", () => {
    // The order's recorded row no longer agrees with it; another row that would agree is not taken instead.
    const bound = row("bound", "BUY", "33.5", "2025-03-19", "100.50", { claimedBy: "700000800" });
    const other = row("other", "BUY", "33.5", "2025-03-19", "120.00");
    const result = matchAvivaNoteTrades([trade("BUY", "33.5000", "2025-03-19", "120.00", "700000800")], [bound, other]);
    expect(result.matched).toEqual([]);
    expect(result.fresh).toEqual([]);
    expect(result.problems).toEqual([expect.stringMatching(/^order 700000800 .* was recorded by an earlier run as answering for a ledger row it no longer agrees with/)]);
  });
});

describe("avivaNoteTransactions", () => {
  it("records a purchase as a deposit then the buy, and a sale as the sell then a withdrawal", () => {
    const { transactions: rows } = avivaNoteTransactions(allNoteTrades(), { account, funds });
    expect(rows.map((tx) => [tx.tradeDate.toISOString(), tx.type, tx.amount, tx.externalId])).toEqual([
      ["2025-01-07T12:00:01.000Z", TransactionType.SELL, "10.02", "aviva-note:AB1234567:700000201:sell"],
      ["2025-01-07T12:00:02.000Z", TransactionType.WITHDRAWAL, "-10.02", "aviva-note:AB1234567:700000201:withdrawal"],
      ["2025-01-20T12:00:00.000Z", TransactionType.DEPOSIT, "600.00", "aviva-note:AB1234567:700000202:deposit"],
      ["2025-01-20T12:00:01.000Z", TransactionType.BUY, "-600.00", "aviva-note:AB1234567:700000202:buy"],
      // Every trade's legs take the same fixed seconds after noon, whatever else is loaded with it.
      ["2025-01-20T12:00:00.000Z", TransactionType.DEPOSIT, "480.00", "aviva-note:AB1234567:700000203:deposit"],
      ["2025-01-20T12:00:01.000Z", TransactionType.BUY, "-480.00", "aviva-note:AB1234567:700000203:buy"],
      ["2025-05-12T12:00:01.000Z", TransactionType.SELL, "20.00", "aviva-note:AB1234567:700000101:sell"],
      ["2025-05-12T12:00:02.000Z", TransactionType.WITHDRAWAL, "-20.00", "aviva-note:AB1234567:700000101:withdrawal"]
    ]);
    const buy = rows[3];
    expect(buy).toMatchObject({ quantity: "118.25", price: "5.074", currency: "GBP", description: "Buy Example Global Equity Fund" });
    expect(buy.instrument).toEqual({ isin: OWN, name: "Example Global Equity Fund", figi: undefined, currency: "GBP", assetType: "fund" });
    expect(buy.metadata).toEqual({
      avivaNote: {
        orderReference: "700000202",
        executedAt: "20 Jan 2025 23:59:00.000",
        settlesOn: "2025-01-20",
        orderType: null,
        name: "Av MyM Example Global Equity Tracker",
        file: null,
        line: 7,
        rule: "Purchase at the confirmed price"
      }
    });
    expect(rows[0].instrument?.isin).toBe(OWN);
    expect(rows[1].instrument).toBeUndefined();
    // The rows keep the account's cash where it was.
    expect(rows.reduce((sum, tx) => sum.plus(new Decimal(tx.amount as string)), new Decimal(0)).toFixed(2)).toBe("0.00");
  });

  it("gives a trade the same rows whether or not other trades of its day are loaded with it", () => {
    const all = allNoteTrades();
    const alone = avivaNoteTransactions(all.filter((trade) => trade.orderReference === "700000203"), { account, funds }).transactions;
    const together = avivaNoteTransactions(all, { account, funds }).transactions.filter((tx) => tx.externalId?.includes(":700000203:"));
    expect(alone).toEqual(together);
  });

  it("follows a sale with a fee, not a withdrawal, when the plan pays nothing out", () => {
    const trades = allNoteTrades();
    const { transactions: rows } = avivaNoteTransactions(trades, { account, funds, internalCash: { chargeSalesUpTo: "50.00" } });
    expect(rows.map((tx) => [tx.type, tx.amount, tx.externalId])).toEqual([
      [TransactionType.SELL, "10.02", "aviva-note:AB1234567:700000201:sell"],
      [TransactionType.FEE, "-10.02", "aviva-note:AB1234567:700000201:fee"],
      [TransactionType.DEPOSIT, "600.00", "aviva-note:AB1234567:700000202:deposit"],
      [TransactionType.BUY, "-600.00", "aviva-note:AB1234567:700000202:buy"],
      [TransactionType.DEPOSIT, "480.00", "aviva-note:AB1234567:700000203:deposit"],
      [TransactionType.BUY, "-480.00", "aviva-note:AB1234567:700000203:buy"],
      [TransactionType.SELL, "20.00", "aviva-note:AB1234567:700000101:sell"],
      [TransactionType.FEE, "-20.00", "aviva-note:AB1234567:700000101:fee"]
    ]);
    expect(rows[1].instrument).toBeUndefined();
    expect(rows[1].description).toBe("Charge paid by the sale of Example Global Equity Fund");
    expect(() => avivaNoteTransactions(trades, { account, funds, internalCash: { chargeSalesUpTo: "15.00" } })).toThrow(/20\.00.*above the largest charge sale/);
  });

  it("gives the legs of a named switch no cash row, and reports a switch only half among the trades", () => {
    const trades = allNoteTrades();
    const switches = [
      {
        note: "Out of the global fund",
        trades: [
          { date: "2025-01-07", fund: OWN, side: "SELL" as const, value: "10.02" },
          { date: "2025-01-20", fund: LISTED, side: "BUY" as const, value: "10.02" }
        ]
      }
    ];
    // The named purchase must match a trade's value to the penny; here none does, so it is a contribution,
    // and the switch is reported incomplete for the loader to look for its purchase in the ledger.
    const { transactions: rows, incompleteSwitches } = avivaNoteTransactions(trades, { account, funds, internalCash: { switches, chargeSalesUpTo: "50.00" } });
    expect(rows.map((tx) => tx.type).slice(0, 2)).toEqual([TransactionType.SELL, TransactionType.DEPOSIT]);
    expect(rows[0].metadata).toMatchObject({ avivaNote: { rule: expect.stringContaining("Out of the global fund") } });
    expect(incompleteSwitches).toEqual([{ note: "Out of the global fund", missing: [switches[0].trades[1]] }]);
    // The sale in the switch keeps the time it has under the plain rule: only the cash legs change.
    const plain = avivaNoteTransactions(trades, { account, funds }).transactions;
    const tradeTimes = (list: typeof rows) =>
      list.filter((tx) => tx.type === TransactionType.BUY || tx.type === TransactionType.SELL).map((tx) => [tx.externalId, tx.tradeDate.toISOString()]);
    expect(tradeTimes(rows)).toEqual(tradeTimes(plain));
  });
});

describe("parseAvivaTransactionHistory", () => {
  const file = {
    source: "Transaction history, all transactions, completed",
    planNumber: "AB1234567",
    from: "2025-01-01",
    to: "2025-11-30",
    readOn: "2025-12-01",
    funds: { OWN_01: { isin: OWN, shownWorkingDaysAfterExecution: 1 }, "EX01.LN": { isin: LISTED } },
    rows: [
      { date: "2025-06-18", name: "Av MyM Example Global Equity Tracker", code: "OWN_01", type: "Buy", units: "118.3000", order: "700000301", value: "770.10" },
      { date: "2025-06-10", name: "Av MyM Example Global Equity Tracker", code: "OWN_01", type: "Sell", units: "1.5000", order: "700000302", value: "9.75" },
      { date: "2025-06-09", name: "Example Listed Idx Trst I Acc", code: "EX01.LN", type: "Sell", units: "7.2000", order: "700000303", value: "18.36" }
    ]
  };

  it("reads each row, dating the provider's own fund a working day before the page does and pricing it from value and units", () => {
    const { planNumber, trades, problems } = parseAvivaTransactionHistory(file);
    expect(problems).toEqual([]);
    expect(planNumber).toBe("AB1234567");
    expect(trades.map((trade) => [trade.executedOn, trade.side, trade.isin, trade.units.toFixed(4), trade.price.toFixed(4), trade.value.toFixed(2), trade.executionDateKnown])).toEqual([
      ["2025-06-17", "BUY", OWN, "118.3000", "6.5097", "770.10", true],
      ["2025-06-09", "SELL", OWN, "1.5000", "6.5000", "9.75", true],
      ["2025-06-09", "SELL", LISTED, "7.2000", "2.5500", "18.36", false]
    ]);
    expect(trades[0].history).toEqual({ shownOn: "2025-06-18", code: "OWN_01" });
  });

  it("steps back over a weekend: a trade shown on a Monday was priced on the Friday", () => {
    const monday = { ...file.rows[1], date: "2025-11-10", order: "700000304" };
    const { trades, problems } = parseAvivaTransactionHistory({ ...file, rows: [monday] });
    expect(problems).toEqual([]);
    expect([trades[0].executedOn, trades[0].history.shownOn]).toEqual(["2025-11-07", "2025-11-10"]);
  });

  it("writes rows that keep the order number, both dates, and their own identity", () => {
    const { trades } = parseAvivaTransactionHistory(file);
    const rows = avivaNoteTransactions(trades.slice(0, 2), { account, funds }).transactions;
    expect(rows.map((tx) => [tx.tradeDate.toISOString(), tx.type, tx.amount, tx.externalId])).toEqual([
      ["2025-06-09T12:00:01.000Z", TransactionType.SELL, "9.75", "aviva-history:AB1234567:700000302:sell"],
      ["2025-06-09T12:00:02.000Z", TransactionType.WITHDRAWAL, "-9.75", "aviva-history:AB1234567:700000302:withdrawal"],
      ["2025-06-17T12:00:00.000Z", TransactionType.DEPOSIT, "770.10", "aviva-history:AB1234567:700000301:deposit"],
      ["2025-06-17T12:00:01.000Z", TransactionType.BUY, "-770.10", "aviva-history:AB1234567:700000301:buy"]
    ]);
    expect(rows[3]).toMatchObject({ quantity: "118.3", price: "6.5097" });
    expect(rows[3].metadata).toEqual({
      avivaHistory: {
        orderReference: "700000301",
        shownOn: "2025-06-18",
        executedOn: "2025-06-17",
        code: "OWN_01",
        name: "Av MyM Example Global Equity Tracker",
        price: "value over units, to four places",
        file: null,
        row: 1,
        rule: "Purchase at the history's value over its units"
      }
    });
  });

  it("finds a history trade the ledger has from a confirmation, and the other way round", () => {
    const { trades } = parseAvivaTransactionHistory(file);
    const ledger = [{ id: "note", isin: OWN, side: "BUY" as const, units: new Decimal("118.3"), date: "2025-06-17", value: new Decimal("770.10"), currency: "GBP", valueSource: "stated" as const, price: null, orderReference: null }];
    const { fresh, matched } = matchAvivaNoteTrades(trades, ledger);
    expect(matched.map(({ trade }) => trade.orderReference)).toEqual(["700000301"]);
    expect(fresh.map((trade) => trade.orderReference)).toEqual(["700000302", "700000303"]);
  });

  it("reports a fund code the file does not explain, a row outside its dates, and an order given twice differently", () => {
    const rows = [{ ...file.rows[0], code: "OTHER_01" }, { ...file.rows[1], date: "2024-12-31" }, file.rows[2], { ...file.rows[2], units: "7.2100" }];
    const { trades, problems } = parseAvivaTransactionHistory({ ...file, rows });
    expect(trades.map((trade) => trade.orderReference)).toEqual(["700000302", "700000303"]);
    expect(problems).toEqual([
      "2025-06-18 Buy 118.3000 Av MyM Example Global Equity Tracker (order 700000301): fund code OTHER_01 is not in the file's funds",
      "2024-12-31 Sell 1.5000 Av MyM Example Global Equity Tracker (order 700000302): outside 2025-01-01 to 2025-11-30",
      "order 700000303 appears twice with different details"
    ]);
  });

  it("refuses an ISIN whose check digit does not agree and units with more than twelve decimal places", () => {
    const badIsin = parseAvivaTransactionHistory({ ...file, funds: { ...file.funds, OWN_01: { isin: "GB00BBBBBBB3", shownWorkingDaysAfterExecution: 1 } } });
    expect(badIsin.trades.map((trade) => trade.orderReference)).toEqual(["700000303"]);
    expect(badIsin.problems[0]).toMatch(/fund code OWN_01 has ISIN GB00BBBBBBB3, whose check digit does not agree$/);
    const long = parseAvivaTransactionHistory({ ...file, rows: [{ ...file.rows[2], units: "7.2000000000001" }] });
    expect(long.trades).toEqual([]);
    expect(long.problems).toEqual(["2025-06-09 Sell 7.2000000000001 Example Listed Idx Trst I Acc (order 700000303): the units have more than 12 decimal places"]);
  });

  it("refuses a file that is not a transcription", () => {
    expect(parseAvivaTransactionHistory({ rows: [] }).problems.length).toBeGreaterThan(0);
    const negative = parseAvivaTransactionHistory({ ...file, rows: [{ ...file.rows[0], units: "-1.0" }] });
    expect(negative.trades).toEqual([]);
    expect(negative.problems).toHaveLength(1);
    expect(negative.problems[0]).toMatch(/^rows\.0\.units: Invalid/);
  });
});

describe("the offline checks", () => {
  const profile = (overrides: Record<string, unknown> = {}) =>
    avivaContractNoteProfileSchema.parse({
      account: { institutionSlug: "aviva_mymoney", institutionName: "Aviva", durableKey: "main", name: "Pension test", accountType: "PENSION", currency: "GBP" },
      planNumber: "AB1234567",
      funds,
      ...overrides
    });
  const note = (filename: string, text: string) => ({ filename, text, extraction: { tool: "none (text file)" } });

  it("reads every confirmation, keeps one trade per order, and orders them by execution", () => {
    const checked = checkAvivaContractNotes([note("b.txt", CONTRACT_NOTE), note("a.txt", DEAL_NOTICE), note("c.txt", CONTRACT_NOTE)], profile());
    expect(checked.problems).toEqual([]);
    expect(checked.fromHistory).toBe(false);
    expect(checked.accountKey).toBe("aviva_mymoney:main");
    expect(checked.trades.map((trade) => [trade.orderReference, trade.isin, trade.file])).toEqual([
      ["700000201", OWN, "a.txt"],
      ["700000202", OWN, "a.txt"],
      ["700000203", LISTED, "a.txt"],
      ["700000101", LISTED, "b.txt"]
    ]);
  });

  it("reports another plan, a fund the profile lacks, an order that disagrees between files, and a profile that does not fit", () => {
    const otherPlan = note("other.txt", CONTRACT_NOTE.replace("AB1234567-001", "ZZ7654321-001"));
    const otherFund = note("fund.txt", CONTRACT_NOTE.replace("B0AAAA1", "B9ZZZZ9"));
    const changed = note("changed.txt", CONTRACT_NOTE.replace("7.9310", "7.9320"));
    const checked = checkAvivaContractNotes([note("note.txt", CONTRACT_NOTE), otherPlan, otherFund, changed], profile());
    expect(checked.trades).toHaveLength(1);
    expect(checked.problems).toEqual([
      "other.txt: order 700000101 is for plan ZZ7654321, not AB1234567",
      'fund.txt: order 700000101: "Example Listed Idx Trst I Acc" (SEDOL B9ZZZZ9) matches no one fund in the profile, or its identifiers disagree',
      "order 700000101 is in note.txt and changed.txt with different details"
    ]);
    const misfit = checkAvivaContractNotes([], profile({
      account: { ...profile().account, institutionSlug: "pension" },
      funds: { GB00BBBBBBB3: { name: "Bad check digit" }, [LISTED]: { name: "x".repeat(121) } },
      internalCash: { switches: [{ note: "Unbalanced", trades: [{ date: "2025-01-02", fund: LISTED, side: "SELL", value: "1.00" }, { date: "2025-01-02", fund: OWN, side: "BUY", value: "2.00" }] }], chargeSalesUpTo: "1.00" }
    }));
    expect(misfit.problems).toEqual([
      'the profile\'s institutionSlug is "pension"; an Aviva workplace pension belongs to the catalogue institution "aviva_mymoney"',
      "the profile's fund GB00BBBBBBB3 is not a valid ISIN (its check digit does not agree)",
      `the profile's name for fund ${LISTED} is longer than 120 characters, contains control characters, or starts or ends with a space`,
      "the profile's internalCash: Switch \"Unbalanced\": its sales (1.00) and purchases (2.00) must be equal and not zero",
      "no confirmations"
    ]);
  });

  it("reads a history transcription and marks the orders whose dates it cannot place", () => {
    const history = {
      source: "Transaction history",
      planNumber: "AB1234567",
      from: "2025-01-01",
      to: "2025-11-30",
      readOn: "2025-12-01",
      funds: { OWN_01: { isin: OWN, shownWorkingDaysAfterExecution: 1 }, "EX01.LN": { isin: LISTED } },
      rows: [
        { date: "2025-06-10", name: "Av MyM Example Global Equity Tracker", code: "OWN_01", type: "Sell", units: "1.5000", order: "700000302", value: "9.75" },
        { date: "2025-06-09", name: "Example Listed Idx Trst I Acc", code: "EX01.LN", type: "Sell", units: "7.2000", order: "700000303", value: "18.36" }
      ]
    };
    const text = JSON.stringify(history, null, 2);
    const checked = checkAvivaTransactionHistory({ filename: "history.json", text, extraction: { method: "transcribed" } }, profile());
    expect(checked.problems).toEqual([]);
    expect(checked.fromHistory).toBe(true);
    expect(checked.trades.map((trade) => [trade.orderReference, trade.executedOn, trade.file])).toEqual([
      ["700000302", "2025-06-09", "history.json"],
      ["700000303", "2025-06-09", "history.json"]
    ]);
    expect([...checked.undatedOrders]).toEqual(["700000303"]);
    expect("executionDateKnown" in checked.trades[0]).toBe(false);

    const elsewhere = checkAvivaTransactionHistory({ filename: "h.json", text: JSON.stringify({ ...history, planNumber: "ZZ7654321" }), extraction: {} }, profile({ funds: { [OWN]: funds[OWN] } }));
    expect(elsewhere.problems).toEqual(["h.json: is for plan ZZ7654321, not AB1234567", `h.json: order 700000303: fund ${LISTED} (EX01.LN) is not in the profile`]);
    expect(checkAvivaTransactionHistory({ filename: "h.json", text: "{ not json", extraction: {} }, profile()).problems).toEqual(["h.json: not JSON"]);
  });

  it("accepts the statement importer's profile with internalCash, and refuses unknown keys", () => {
    expect(profile({ internalCash: { chargeSalesUpTo: "50.00" } }).internalCash).toEqual({ chargeSalesUpTo: "50.00" });
    expect(() => profile({ internalCash: { chargeSalesUpTo: "50" } })).toThrow();
    expect(() => profile({ statementsThrough: "2025-01-31" })).toThrow();
  });
});

describe("reading a confirmation strictly", () => {
  const problemsOf = (text: string) => parseAvivaContractNote(text).problems;

  it("reports a trade whose heading it does not recognise instead of skipping the trade", () => {
    const changed = DEAL_NOTICE.replace("       You have SOLD:", "       You have now SOLD:");
    const { trades, problems } = parseAvivaContractNote(changed);
    expect(trades.map((trade) => trade.orderReference)).toEqual(["700000202", "700000203"]);
    expect(problems).toContain('line 17: "You have now SOLD:" is a trade\'s field outside any trade block this reader recognises');
    // Its fields are reported too, so the trade cannot vanish without a word.
    expect(problems.some((problem) => /^line 21: "Order reference:\s+700000201" is a trade's field outside/.test(problem))).toBe(true);
  });

  it("takes only lines in the name's column as its continuation", () => {
    const furniture = CONTRACT_NOTE.replace("                              Acc", "Acc            Page 1 of 2");
    expect(problemsOf(furniture)).toEqual(["line 9: unreadable line in a trade: Acc            Page 1 of 2"]);
    const afterGap = CONTRACT_NOTE.replace("Example Listed Idx Trst I\n", "Example Listed Idx Trst I\n\n");
    expect(problemsOf(afterGap)).toEqual([expect.stringMatching(/unreadable line in a trade: Acc$/)]);
  });

  it("requires a printed ISIN to be valid and to agree with the SEDOL and the fund chosen", () => {
    const agreeing = parseAvivaContractNote(CONTRACT_NOTE.replace("       ISIN:", `       ISIN:                  ${LISTED}`)).trades[0];
    expect(avivaNoteFundIsin(agreeing, funds)).toBe(LISTED);
    const contradicting = parseAvivaContractNote(CONTRACT_NOTE.replace("       ISIN:", `       ISIN:                  ${OWN}`)).trades[0];
    expect(contradicting.printedIsin).toBe(OWN);
    expect(avivaNoteFundIsin(contradicting, funds)).toBeNull();
    expect(problemsOf(CONTRACT_NOTE.replace("       ISIN:", "       ISIN:                  GB00B0AAAA11"))).toEqual([
      'SOLD Example Listed Idx Trst I Acc (order 700000101): the printed ISIN "GB00B0AAAA11" is not a valid ISIN'
    ]);
  });

  it("reads units, prices, and considerations with their own grammars and never repairs one", () => {
    const label = "SOLD Example Listed Idx Trst I Acc (order 700000101): unreadable";
    expect(problemsOf(CONTRACT_NOTE.replace("£2.5220", "£2,5220"))).toEqual([`${label} price (pounds with a £)`]);
    expect(problemsOf(CONTRACT_NOTE.replace("£2.5220", "2.5220"))).toEqual([`${label} price (pounds with a £)`]);
    expect(problemsOf(CONTRACT_NOTE.replace("£20.00", "£2,000"))).toEqual([`${label} consideration (pounds and pence with a £)`]);
    expect(problemsOf(CONTRACT_NOTE.replace("£20.00", "£20.004"))).toEqual([`${label} consideration (pounds and pence with a £)`]);
    expect(problemsOf(CONTRACT_NOTE.replace("7.9310", "7,9310"))).toEqual([`${label} units (a number, thousands grouped by commas)`]);
    // Grouped thousands are read when grouped correctly.
    const big = CONTRACT_NOTE.replace("7.9310", "4,000.0000").replace("£2.5220", "£2.5000").replace("£20.00", "£10,000.00");
    expect(parseAvivaContractNote(big)).toMatchObject({ problems: [], trades: [{ units: new Decimal(4000), value: new Decimal(10000) }] });
  });

  it("allows units times price only the difference the printed precision explains, however large the trade", () => {
    const trade = (units: string, price: string, consideration: string) =>
      problemsOf(CONTRACT_NOTE.replace("7.9310", units).replace("£2.5220", price).replace("£20.00", consideration));
    expect(trade("40,000.0000", "£2.5000", "£100,003.00")).toEqual([]);
    // Ten pounds on a hundred thousand is 0.01 per cent, more than four-place figures can explain.
    expect(trade("40,000.0000", "£2.5000", "£100,010.00")).toEqual(["SOLD Example Listed Idx Trst I Acc (order 700000101): 40000 units at 2.5 is not 100010.00"]);
  });

  it("never takes a penny for a unit at a hundred pounds: whole units may not have been rounded away", () => {
    const trade = (units: string, price: string, consideration: string) =>
      problemsOf(CONTRACT_NOTE.replace("7.9310", units).replace("£2.5220", price).replace("£20.00", consideration));
    expect(trade("1", "£100.00", "£0.01")).toEqual(["SOLD Example Listed Idx Trst I Acc (order 700000101): 1 units at 100 is not 0.01"]);
    expect(trade("1", "£100.00", "£1.00")).toEqual(["SOLD Example Listed Idx Trst I Acc (order 700000101): 1 units at 100 is not 1.00"]);
    expect(trade("1", "£100.00", "£100.00")).toEqual([]);
    // Truncated units and price (an exchange-traded fund's confirmation) still agree: the figures
    // printed to four places stand for up to a ten-thousandth more.
    expect(trade("7.9310", "£2.5220", "£20.00")).toEqual([]);
    expect(trade("3.9999", "£5.0000", "£20.00")).toEqual([]);
    expect(trade("3.9950", "£5.0000", "£20.00")).toEqual(["SOLD Example Listed Idx Trst I Acc (order 700000101): 3.995 units at 5 is not 20.00"]);
  });

  it("accepts no consideration that only a bound no rounding or truncation reaches would explain", () => {
    const trade = (units: string, price: string, consideration: string) =>
      problemsOf(CONTRACT_NOTE.replace("7.9310", units).replace("£2.5220", price).replace("£20.00", consideration));
    // Units 1 stand for less than 2 and a price of 100.00 for less than 100.01: always under 200.02,
    // while 200.03 stands for more than 200.02.
    expect(trade("1", "£100.00", "£200.03")).toEqual(["SOLD Example Listed Idx Trst I Acc (order 700000101): 1 units at 100 is not 200.03"]);
    expect(trade("1", "£100.00", "£200.01")).toEqual([]);
    // At the low end: units 1 stand for at least 0.5 and a price of 100 for at least 99.5, so never
    // under 49.75, while 49.74 stands for less than 49.75.
    expect(trade("1", "£100", "£49.74")).toEqual(["SOLD Example Listed Idx Trst I Acc (order 700000101): 1 units at 100 is not 49.74"]);
    expect(trade("1", "£100", "£49.75")).toEqual([]);
  });

  it("reads one grammar of order reference, the history's and the loader's too", () => {
    expect(problemsOf(CONTRACT_NOTE.replace("700000101", "AB-700101"))).toEqual([]);
    expect(problemsOf(CONTRACT_NOTE.replace("Order reference:       700000101", "Order reference:       7000 00101"))).toEqual([
      "SOLD Example Listed Idx Trst I Acc (order 7000 00101): the order reference is not letters and digits (with - or _ inside), at most 40 characters"
    ]);
    expect(problemsOf(CONTRACT_NOTE.replace("Order reference:       700000101", "Order reference:       7000:0101"))).toEqual([
      "SOLD Example Listed Idx Trst I Acc (order 7000:0101): the order reference is not letters and digits (with - or _ inside), at most 40 characters"
    ]);
  });

  it("refuses impossible execution and settlement dates", () => {
    expect(problemsOf(CONTRACT_NOTE.replace("12 May 2025 15:00:00.000", "30 Feb 2025 15:00:00.000"))).toEqual([
      "SOLD Example Listed Idx Trst I Acc (order 700000101): unreadable execution date"
    ]);
    expect(problemsOf(CONTRACT_NOTE.replace("12 May 2025 15:00:00.000", "12 May 2025 then amended"))).toEqual([
      "SOLD Example Listed Idx Trst I Acc (order 700000101): unreadable execution date"
    ]);
    expect(problemsOf(CONTRACT_NOTE.replace("16/05/2025", "31/02/2025"))).toEqual([
      'SOLD Example Listed Idx Trst I Acc (order 700000101): settlement date "31/02/2025" is not a real DD/MM/YYYY date'
    ]);
  });
});

describe("the offline checks, strictly", () => {
  const profile = (overrides: Record<string, unknown> = {}) =>
    avivaContractNoteProfileSchema.parse({
      account: { institutionSlug: "aviva_mymoney", institutionName: "Aviva", durableKey: "main", name: "Pension test", accountType: "PENSION", currency: "GBP" },
      planNumber: "AB1234567",
      funds,
      ...overrides
    });
  const note = (filename: string, text: string) => ({ filename, text, extraction: { tool: "none (text file)" } });
  const history = {
    source: "Transaction history",
    planNumber: "AB1234567",
    from: "2025-01-01",
    to: "2025-11-30",
    readOn: "2025-12-01",
    funds: { OWN_01: { isin: OWN, shownWorkingDaysAfterExecution: 1 }, "EX01.LN": { isin: LISTED } },
    rows: [
      { date: "2025-06-10", name: "Av MyM Example Global Equity Tracker", code: "OWN_01", type: "Sell", units: "1.5000", order: "700000302", value: "9.75" },
      { date: "2025-06-09", name: "Example Listed Idx Trst I Acc", code: "EX01.LN", type: "Sell", units: "7.2000", order: "700000303", value: "18.36" }
    ]
  };
  const historyCheck = (input: unknown) => checkAvivaTransactionHistory({ filename: "h.json", text: JSON.stringify(input), extraction: {} }, profile());

  it("compares everything printed when one order is in two files", () => {
    const repriced = note("b.txt", CONTRACT_NOTE.replace("£2.5220", "£2.5221"));
    expect(checkAvivaContractNotes([note("a.txt", CONTRACT_NOTE), repriced], profile()).problems).toEqual(["order 700000101 is in a.txt and b.txt with different details"]);
    const resettled = note("b.txt", CONTRACT_NOTE.replace("16/05/2025", "19/05/2025"));
    expect(checkAvivaContractNotes([note("a.txt", CONTRACT_NOTE), resettled], profile()).problems).toEqual(["order 700000101 is in a.txt and b.txt with different details"]);
  });

  it("refuses two files of the same name and records each trade's file and line", () => {
    expect(checkAvivaContractNotes([note("n.txt", CONTRACT_NOTE), note("n.txt", DEAL_NOTICE)], profile()).problems).toEqual([
      "two files are named n.txt; the stored evidence names each file, so give them different names"
    ]);
    const checked = checkAvivaContractNotes([note("n.txt", CONTRACT_NOTE)], profile());
    const [sell] = avivaNoteTransactions(checked.trades, { account, funds }).transactions;
    expect(sell.metadata).toMatchObject({ avivaNote: { file: "n.txt", line: 7 } });
  });

  it("refuses internal cash on an account that is not a pension", () => {
    const checked = checkAvivaContractNotes([note("n.txt", CONTRACT_NOTE)], profile({ account: { ...profile().account, accountType: "GIA" }, internalCash: { chargeSalesUpTo: "5.00" } }));
    expect(checked.problems).toEqual(["the profile has internalCash, which says the plan pays nothing out, but its accountType is GIA, not PENSION"]);
  });

  it("checks a history row's name against the fund its code selects, and a code that carries two names", () => {
    const wrongCode = { ...history, rows: [{ ...history.rows[0], name: "Example Listed Index Trust I Acc" }] };
    expect(historyCheck(wrongCode).problems).toEqual([
      `h.json: order 700000302: the name "Example Listed Index Trust I Acc" is the profile's fund ${LISTED}, but its code OWN_01 is fund ${OWN}`
    ]);
    const twoNames = { ...history, rows: [...history.rows, { ...history.rows[1], order: "700000304", name: "Something Else Entirely" }] };
    expect(historyCheck(twoNames).problems).toEqual(["h.json: fund code EX01.LN appears with 2 different names; a code mistyped on one row would book it to the wrong fund"]);
  });

  it("refuses null, a row count the rows do not reach, and impossible dates", () => {
    expect(checkAvivaTransactionHistory({ filename: "h.json", text: "null", extraction: {} }, profile()).problems).toEqual([expect.stringMatching(/^h\.json: file: /)]);
    expect(historyCheck({ ...history, rowCount: 3 }).problems).toEqual(["h.json: the page listed 3 rows and the file has 2"]);
    expect(historyCheck({ ...history, rowCount: 2 }).problems).toEqual([]);
    expect(historyCheck({ ...history, rows: [{ ...history.rows[0], date: "2025-02-30" }] }).problems).toEqual([expect.stringMatching(/^h\.json: rows\.0\.date: is not a real YYYY-MM-DD date$/)]);
  });

  it("marks a date the lag found across a bank holiday as uncertain, unless the row gives it", () => {
    // Shown on the Tuesday after Easter Monday 2025: one working day back is the holiday itself.
    const easter = { ...history, rows: [{ ...history.rows[0], date: "2025-04-22" }] };
    const uncertain = historyCheck(easter);
    expect(uncertain.problems).toEqual([]);
    expect(uncertain.trades[0].executedOn).toBe("2025-04-21");
    expect([...uncertain.uncertainDates]).toEqual([["700000302", "a bank holiday (2025-04-21) falls between 2025-04-21 and the page's date 2025-04-22"]]);
    const given = historyCheck({ ...history, rows: [{ ...easter.rows[0], executedOn: "2025-04-17" }] });
    expect(given.trades[0].executedOn).toBe("2025-04-17");
    expect([...given.uncertainDates]).toEqual([]);
    expect(historyCheck({ ...history, rows: [{ ...easter.rows[0], executedOn: "2025-04-19" }] }).problems).toEqual([
      expect.stringMatching(/executedOn 2025-04-19 is not a weekday in the ten days up to the page's date$/)
    ]);
  });
});

describe("bankHolidays", () => {
  it("gives England and Wales's regular holidays with their weekend substitutes", () => {
    expect([...bankHolidays(2025)].sort()).toEqual(["2025-01-01", "2025-04-18", "2025-04-21", "2025-05-05", "2025-05-26", "2025-08-25", "2025-12-25", "2025-12-26"]);
    // Christmas on a Saturday: both days move to the Monday and Tuesday.
    expect(bankHolidays(2021).has("2021-12-27") && bankHolidays(2021).has("2021-12-28")).toBe(true);
    // A one-off holiday is listed.
    expect(bankHolidays(2022).has("2022-09-19")).toBe(true);
  });
});

describe("matchAvivaNoteTrades and order numbers", () => {
  it("refuses a trade with the economics of an order already loaded under another number", () => {
    const loaded = { id: "h", isin: OWN, side: "BUY" as const, units: new Decimal("40"), date: "2025-03-03", value: new Decimal("100.00"), currency: "GBP", valueSource: "stated" as const, price: null, orderReference: "700000777" };
    const trade = { isin: OWN, side: "BUY" as const, units: new Decimal("40"), unitPlaces: 4, value: new Decimal("100.00"), executedOn: "2025-03-03", orderReference: "700000778" };
    const result = matchAvivaNoteTrades([trade], [loaded]);
    expect(result.fresh).toEqual([]);
    expect(result.problems).toEqual([expect.stringMatching(/^order 700000778 .* has the economics of order 700000777, already in the ledger; check the order numbers$/)]);
  });
});
