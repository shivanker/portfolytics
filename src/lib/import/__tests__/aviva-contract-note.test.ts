import { describe, expect, it } from "vitest";
import { TransactionType } from "@prisma/client";
import { Decimal } from "@/lib/decimal";
import {
  avivaContractNoteProfileSchema,
  avivaNoteFundIsin,
  avivaNoteTransactions,
  checkAvivaContractNotes,
  checkAvivaTransactionHistory,
  matchAvivaNoteTrades,
  parseAvivaContractNote,
  parseAvivaTransactionHistory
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

  it("gives nothing for a fund the profile does not have", () => {
    expect(avivaNoteFundIsin({ name: "Some Other Fund", sedol: "B9ZZZZ9" }, funds)).toBeNull();
    expect(avivaNoteFundIsin({ name: "Some Other Fund", sedol: null }, funds)).toBeNull();
  });
});

describe("matchAvivaNoteTrades", () => {
  const trade = (side: "BUY" | "SELL", units: string, executedOn: string, isin = LISTED) => ({ side, units: new Decimal(units), executedOn, isin });
  const row = (id: string, side: "BUY" | "SELL", units: string, date: string, isin: string | null = LISTED) => ({ id, side, units: new Decimal(units), date, isin });

  it("finds a trade the ledger has under a later date and with units rounded to three places", () => {
    const result = matchAvivaNoteTrades([trade("SELL", "1234.5678", "2025-02-17"), trade("BUY", "98.7654", "2025-02-18")], [
      row("a", "SELL", "1234.568", "2025-02-18"),
      row("b", "BUY", "98.765", "2025-02-18")
    ]);
    expect(result.fresh).toEqual([]);
    expect(result.matched.map((pair) => pair.ledger.id)).toEqual(["a", "b"]);
  });

  it("leaves a trade unmatched when the fund, the direction, the units, or the week differs", () => {
    const ledger = [
      row("fund", "BUY", "100", "2025-03-19", OWN),
      row("none", "BUY", "100", "2025-03-19", null),
      row("side", "SELL", "100", "2025-03-19"),
      row("units", "BUY", "100.001", "2025-03-19"),
      row("week", "BUY", "100", "2025-03-25")
    ];
    const result = matchAvivaNoteTrades([trade("BUY", "100", "2025-03-19")], ledger);
    expect(result.matched).toEqual([]);
    expect(result.fresh).toHaveLength(1);
  });

  it("prefers the closest date and lets one ledger trade answer for one confirmation only", () => {
    const result = matchAvivaNoteTrades([trade("BUY", "33.5", "2025-03-19"), trade("BUY", "33.5", "2025-03-19")], [
      row("far", "BUY", "33.5", "2025-03-23"),
      row("near", "BUY", "33.5", "2025-03-20")
    ]);
    expect(result.matched.map((pair) => pair.ledger.id)).toEqual(["near", "far"]);
    const one = matchAvivaNoteTrades([trade("BUY", "33.5", "2025-03-19"), trade("BUY", "33.5", "2025-03-19")], [row("only", "BUY", "33.5", "2025-03-19")]);
    expect(one.matched).toHaveLength(1);
    expect(one.fresh).toHaveLength(1);
  });
});

describe("avivaNoteTransactions", () => {
  it("records a purchase as a deposit then the buy, and a sale as the sell then a withdrawal", () => {
    const rows = avivaNoteTransactions(allNoteTrades(), { account, funds });
    expect(rows.map((tx) => [tx.tradeDate.toISOString(), tx.type, tx.amount, tx.externalId])).toEqual([
      ["2025-01-07T12:00:00.000Z", TransactionType.SELL, "10.02", "aviva-note:AB1234567:700000201:sell"],
      ["2025-01-07T12:00:01.000Z", TransactionType.WITHDRAWAL, "-10.02", "aviva-note:AB1234567:700000201:withdrawal"],
      ["2025-01-20T12:00:00.000Z", TransactionType.DEPOSIT, "600.00", "aviva-note:AB1234567:700000202:deposit"],
      ["2025-01-20T12:00:01.000Z", TransactionType.BUY, "-600.00", "aviva-note:AB1234567:700000202:buy"],
      ["2025-01-20T12:00:02.000Z", TransactionType.DEPOSIT, "480.00", "aviva-note:AB1234567:700000203:deposit"],
      ["2025-01-20T12:00:03.000Z", TransactionType.BUY, "-480.00", "aviva-note:AB1234567:700000203:buy"],
      ["2025-05-12T12:00:00.000Z", TransactionType.SELL, "20.00", "aviva-note:AB1234567:700000101:sell"],
      ["2025-05-12T12:00:01.000Z", TransactionType.WITHDRAWAL, "-20.00", "aviva-note:AB1234567:700000101:withdrawal"]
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
        rule: "Purchase at the confirmed price"
      }
    });
    expect(rows[0].instrument?.isin).toBe(OWN);
    expect(rows[1].instrument).toBeUndefined();
    // The rows keep the account's cash where it was.
    expect(rows.reduce((sum, tx) => sum.plus(new Decimal(tx.amount as string)), new Decimal(0)).toFixed(2)).toBe("0.00");
  });

  it("follows a sale with a fee, not a withdrawal, when the plan pays nothing out", () => {
    const trades = allNoteTrades();
    const rows = avivaNoteTransactions(trades, { account, funds, internalCash: { chargeSalesUpTo: "50.00" } });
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

  it("gives the legs of a named switch no cash row", () => {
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
    // The named purchase must match a trade's value to the penny; here none does, so it is a contribution.
    const rows = avivaNoteTransactions(trades, { account, funds, internalCash: { switches, chargeSalesUpTo: "50.00" } });
    expect(rows.map((tx) => tx.type).slice(0, 2)).toEqual([TransactionType.SELL, TransactionType.DEPOSIT]);
    expect(rows[0].metadata).toMatchObject({ avivaNote: { rule: expect.stringContaining("Out of the global fund") } });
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
    const rows = avivaNoteTransactions(trades.slice(0, 2), { account, funds });
    expect(rows.map((tx) => [tx.tradeDate.toISOString(), tx.type, tx.amount, tx.externalId])).toEqual([
      ["2025-06-09T12:00:00.000Z", TransactionType.SELL, "9.75", "aviva-history:AB1234567:700000302:sell"],
      ["2025-06-09T12:00:01.000Z", TransactionType.WITHDRAWAL, "-9.75", "aviva-history:AB1234567:700000302:withdrawal"],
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
        rule: "Purchase at the history's value over its units"
      }
    });
  });

  it("finds a history trade the ledger has from a confirmation, and the other way round", () => {
    const { trades } = parseAvivaTransactionHistory(file);
    const ledger = [{ id: "note", isin: OWN, side: "BUY" as const, units: new Decimal("118.3"), date: "2025-06-17" }];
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
      'fund.txt: order 700000101: "Example Listed Idx Trst I Acc" (SEDOL B9ZZZZ9) matches no one fund in the profile',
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
      `the profile's name for fund ${LISTED} is longer than 120 characters or contains control characters`,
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
