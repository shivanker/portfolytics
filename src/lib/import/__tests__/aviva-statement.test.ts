import { describe, expect, it } from "vitest";
import { TransactionType } from "@prisma/client";
import {
  avivaIdPrefix,
  avivaProfileSchema,
  checkAvivaStatementChain,
  checkAvivaStatements,
  endOfStatements,
  parseAvivaStatement
} from "@/lib/import/aviva-statement";
import { account, FIRST, funds, ONE, SECOND, THIRD, THREE, TWO } from "../../../../tests/fixtures/aviva-statements";

const first = () => parseAvivaStatement(FIRST.join("\n"), { account, funds });
const second = () => parseAvivaStatement(SECOND.join("\n"), { account, funds });
const brief = (text: string) =>
  parseAvivaStatement(text, { account, funds }).transactions.map((tx) => `${tx.tradeDate.toISOString()} ${tx.type} ${tx.amount}`);

describe("parseAvivaStatement", () => {
  it("reads the older layout and finds nothing wrong with it", () => {
    const parsed = first();
    expect(parsed.problems).toEqual([]);
    expect(parsed.statement).toEqual({ planNumber: "AB1234567", planSuffix: "001", from: "2011-02-08", to: "2012-01-31" });
    expect(parsed.opening.toFixed(2)).toBe("0.00");
    expect(parsed.closing.toFixed(2)).toBe("1735.70");
    expect(parsed.ignored).toEqual({ "balance brought or carried forward": 2, "cash side of a trade": 6 });
    expect(parsed.cash.movement.toFixed(2)).toBe("-0.50");
    expect(parsed.cash.reported.toFixed(2)).toBe("-0.50");
    expect(parsed.holdings.map((holding) => `${holding.isin} ${holding.units.toFixed()}`)).toEqual([`${ONE} 579.5`, `${TWO} 90`]);
    expect(parsed.unitMovements.map((movement) => `${movement.isin} ${movement.units.toFixed()}`)).toEqual([`${ONE} 579.5`, `${TWO} 90`]);
  });

  it("turns contributions, the transfer, charges, and trades into ledger rows", () => {
    const { transactions } = first();
    expect(transactions.map((tx) => tx.type)).toEqual([
      TransactionType.DEPOSIT,
      TransactionType.BUY,
      TransactionType.BUY,
      TransactionType.FEE,
      TransactionType.SELL,
      TransactionType.DEPOSIT,
      TransactionType.BUY,
      TransactionType.DEPOSIT,
      TransactionType.BUY,
      TransactionType.BUY
    ]);
    const [deposit, buy, , fee, sell, transfer] = transactions;
    expect(deposit).toMatchObject({ amount: "300.00", currency: "GBP", description: "Employer regular contribution" });
    expect(deposit.tradeDate.toISOString()).toBe("2011-03-01T12:00:00.000Z");
    // Money arrives before it is spent on the same day; the price is in pounds, not pence.
    expect(buy.tradeDate.toISOString()).toBe("2011-03-01T12:15:00.000Z");
    expect(buy).toMatchObject({ amount: "-200.00", quantity: "100", price: "2", description: "Buy Fund One Managed" });
    expect(buy.instrument).toEqual({ isin: ONE, name: "Fund One Managed", figi: undefined, currency: "GBP", assetType: "fund" });
    expect(fee).toMatchObject({ amount: "-1.50", description: "Aviva annual management charge" });
    // A sale carries the day it was priced, not the day its cash was posted.
    expect(sell.tradeDate.toISOString()).toBe("2011-03-07T12:10:00.000Z");
    expect(sell).toMatchObject({ amount: "1.00", quantity: "0.5", price: "2" });
    expect(transfer).toMatchObject({ type: TransactionType.DEPOSIT, amount: "1000.00", description: "Transfer in from another pension" });
    expect(transfer.externalId).toBe("aviva:AB1234567:2011-03-12:TRANSFER_IN:cash::1000.00:1");
  });

  it("reads the newer layout and leaves the previous statement's rows to that statement", () => {
    const parsed = second();
    expect(parsed.problems).toEqual([]);
    expect(parsed.statement).toEqual({ planNumber: "AB1234567", planSuffix: null, from: "2012-02-01", to: "2013-01-31" });
    expect(parsed.ignored).toEqual({ "rows of the previous statement": 3, "cash side of a trade": 5 });
    expect(parsed.cash.movement.toFixed(2)).toBe("0.50");
    // No cash line in the holdings table means no cash.
    expect(parsed.cash.reported.toFixed(2)).toBe("0.00");
    // The cash table lists the purchase of 10/02 before the contribution that paid for it; the
    // contribution still comes first within the day.
    expect(brief(SECOND.join("\n"))).toEqual([
      "2012-02-03T12:05:00.000Z INTEREST 0.10",
      "2012-02-06T12:10:00.000Z SELL 2.40",
      "2012-02-06T12:20:00.000Z FEE -2.00",
      "2012-02-10T12:00:00.000Z DEPOSIT 300.00",
      "2012-02-10T12:15:00.000Z BUY -300.00",
      "2012-08-18T12:10:00.000Z SELL 250.00",
      "2012-08-18T12:10:01.000Z SELL 250.00",
      "2012-08-20T12:15:00.000Z BUY -500.00"
    ]);
  });

  it("keeps two identical sales apart and gives the same ids on every read", () => {
    const ids = second().transactions.map((tx) => tx.externalId);
    expect(ids.filter((id) => id?.includes(":SELL:"))).toEqual([
      `aviva:AB1234567:2012-02-06:SELL:${ONE}:1:2.40:1`,
      `aviva:AB1234567:2012-08-18:SELL:${ONE}:100:250.00:1`,
      `aviva:AB1234567:2012-08-18:SELL:${ONE}:100:250.00:2`
    ]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(second().transactions.map((tx) => tx.externalId)).toEqual(ids);
  });

  it("names a fund from the holdings table when the profile has no name for it", () => {
    const parsed = parseAvivaStatement(SECOND.join("\n"), { account, funds: { [TWO]: { statementNames: ["Av MyM Fund Two"] } } });
    expect(parsed.transactions.find((tx) => tx.instrument?.isin === THREE)?.instrument?.name).toBe("Av MyM Fund Three World ex UK Index Tracker");
  });

  it("reports a fund held without a trade when the profile does not say which fund it is", () => {
    const parsed = parseAvivaStatement(SECOND.join("\n"), { account });
    expect(parsed.problems).toEqual([
      'holding "Av MyM Fund Two Global Equity" has no ISIN: add its statement name to the profile',
      "the holdings add up to 1951.95 and the statement states no cash, yet the closing value is 2185.95"
    ]);
  });

  it("reports rows it does not know instead of skipping them", () => {
    const text = [...SECOND, "01/12/2012                 Regular withdrawal                                 -£50.00"].join("\n");
    expect(parseAvivaStatement(text, { account, funds }).problems).toEqual(["unknown kind of row: 01/12/2012 Regular withdrawal -£50.00"]);
    const garbled = [...SECOND, "02/12/2012                 Employer Regular contribution"].join("\n");
    expect(parseAvivaStatement(garbled, { account, funds }).problems).toEqual(["unreadable dated row: 02/12/2012 Employer Regular contribution"]);
  });

  it("reports rows that do not add up to the statement's summary", () => {
    const text = SECOND.join("\n").replace("Charges this year                                                  £2.00", "Charges this year                                                  £2.50");
    expect(parseAvivaStatement(text, { account, funds }).problems).toEqual(["charges: the rows add up to 2.00, the statement says 2.50"]);
  });

  it("reports a trade whose cash row is missing or whose price does not give its value", () => {
    const missing = SECOND.filter((line) => !line.startsWith("20/08/2012")).join("\n");
    expect(parseAvivaStatement(missing, { account, funds }).problems).toEqual([
      `2012-08-20 BUY ${THREE} 500.00: no cash row of that amount and fund within 3 days before or 7 after`
    ]);
    const mispriced = SECOND.join("\n").replace("100.0000   300.00    0.00    300.00", "100.0000   300.00    0.00    310.00");
    expect(parseAvivaStatement(mispriced, { account, funds }).problems).toEqual([
      `2012-02-10 BUY ${THREE}: 100 units at 3 is not 310.00`,
      `2012-02-10 BUY ${THREE} 310.00: no cash row of that amount and fund within 3 days before or 7 after`,
      "2012-02-10 Buying GBP 300.00 Av MyM Fund Three World ex UK Index Tracker -300.00: no trade of that amount within days of it"
    ]);
  });

  it("refuses payments out, which it does not handle", () => {
    const text = SECOND.join("\n").replace("Payments out this year                                             £0.00", "Payments out this year                                            £10.00");
    expect(parseAvivaStatement(text, { account, funds }).problems).toEqual(["payments out of 10.00 are not handled"]);
  });

  it("rejects text that is not a statement", () => {
    expect(() => parseAvivaStatement("hello", { account })).toThrow("No plan number found");
  });
});

describe("checkAvivaStatementChain", () => {
  it("passes statements that follow on from the plan's opening", () => {
    expect(checkAvivaStatementChain([second(), first()])).toEqual([]);
  });

  it("needs the statement the plan opened in", () => {
    expect(checkAvivaStatementChain([second()])).toEqual([
      "the first statement opens with 1735.70 already in the plan, so its opening holdings are unknown; an earlier statement is needed",
      `2013-01-31: ${ONE} comes to -201 units from the trades, the statement holds 378.5`,
      `2013-01-31: ${TWO} comes to 0 units from the trades, the statement holds 90`,
      "2013-01-31: cash comes to 0.50 from the rows; the statement states no cash and its holdings make up its closing value"
    ]);
  });

  it("reports units and cash that do not carry from one statement to the next", () => {
    const short = parseAvivaStatement(
      FIRST.join("\n").replace("579.5000     260.0000p      £1,506.70", "578.5000     260.0000p      £1,504.10").replace(/£1,735\.70/g, "£1,733.10"),
      { account, funds }
    );
    expect(short.problems).toEqual([]);
    expect(checkAvivaStatementChain([short, second()])).toEqual([
      `2012-01-31: ${ONE} comes to 579.5 units from the trades, the statement holds 578.5`,
      "2012-01-31 -> 2012-02-01: the plan closes at 1733.10 and reopens at 1735.70"
    ]);
  });

  it("reports a missing year and a statement of another plan", () => {
    const later = parseAvivaStatement(
      SECOND.join("\n").replace("1 February 2012", "1 February 2013").replace("31 January 2013 ", "31 January 2014 ").replace("AB1234567", "ZZ7654321"),
      { account, funds }
    );
    const problems = checkAvivaStatementChain([first(), later]);
    expect(problems).toContain("2012-01-31 -> 2013-02-01: there is a gap between the periods");
    expect(problems).toContain("2012-01-31 -> 2013-02-01: statements of different plans (AB1234567, ZZ7654321)");
  });
});

describe("the ledger's boundary rules", () => {
  it("reports an ISIN whose check digit does not agree", () => {
    const text = SECOND.join("\n").replaceAll(THREE, "GB00CCCCCCC3");
    const problems = parseAvivaStatement(text, { account, funds }).problems;
    expect(problems).toContain("2012-02-10 BUY GB00CCCCCCC3: not a valid ISIN (its check digit does not agree)");
  });

  it("reports a figure with more than twelve decimal places instead of rounding it", () => {
    const text = SECOND.join("\n").replace(`${ONE}     1.0000   240.00`, `${ONE}     1.0000000000001   240.00`);
    // The cash row states one unit, so the trade's own cash row no longer agrees with it either.
    expect(parseAvivaStatement(text, { account, funds }).problems).toEqual([
      `2012-02-06 SELL ${ONE}: the units 1.0000000000001 has more than 12 decimal places`,
      `2012-02-06 SELL ${ONE} 2.40: no cash row of that amount and fund within 3 days before or 7 after`,
      "2012-02-07 Sell 1.0000 @ GBP2.40 Av MyM Fund One Managed 2.40: no trade of that amount within days of it"
    ]);
  });

  it("reports a date that is not a calendar date", () => {
    const text = [...SECOND, "30/02/2012                 Employer Regular contribution                        £300.00"].join("\n");
    expect(parseAvivaStatement(text, { account, funds }).problems).toEqual([
      'a row\'s date "30/02/2012" is not a calendar date: 30/02/2012 Employer Regular contribution £300.00'
    ]);
  });

  it("reports a fund name that is not a security name", () => {
    const parsed = parseAvivaStatement(SECOND.join("\n"), { account, funds: { ...funds, [THREE]: { name: "x".repeat(121) } } });
    expect(parsed.problems).toEqual([`fund ${THREE}: its name is longer than 120 characters or contains control characters`]);
  });
});

describe("a third statement", () => {
  it("follows on from the second and adds only its own year's rows", () => {
    const third = parseAvivaStatement(THIRD.join("\n"), { account, funds });
    expect(third.problems).toEqual([]);
    expect(third.ignored).toEqual({ "rows of the previous statement": 1, "cash side of a trade": 2 });
    expect(third.transactions.map((tx) => `${tx.tradeDate.toISOString()} ${tx.type} ${tx.amount}`)).toEqual([
      "2013-02-05T12:10:00.000Z SELL 1.00",
      "2013-02-06T12:20:00.000Z FEE -1.00",
      "2013-02-28T12:00:00.000Z DEPOSIT 300.00",
      "2013-02-28T12:15:00.000Z BUY -300.00"
    ]);
    expect(checkAvivaStatementChain([first(), second(), third])).toEqual([]);
  });
});

describe("checkAvivaStatements", () => {
  const profile = avivaProfileSchema.parse({
    account: { institutionSlug: "aviva_mymoney", institutionName: "Aviva", durableKey: "main", name: "Pension test", accountType: "PENSION", currency: "GBP" },
    planNumber: "AB1234567",
    funds
  });
  const file = (filename: string, lines: string[]) => ({ filename, text: lines.join("\n"), extraction: { tool: "none (text file)" } });

  it("passes a chain of statements in any order and puts them oldest first", () => {
    const checked = checkAvivaStatements([file("second.txt", SECOND), file("first.txt", FIRST), file("third.txt", THIRD)], profile);
    expect(checked.problems).toEqual([]);
    expect(checked.statements.map((statement) => statement.filename)).toEqual(["first.txt", "second.txt", "third.txt"]);
    expect(checked.accountKey).toBe("aviva_mymoney:main");
    expect(checked.transactions).toHaveLength(22);
    expect([...checked.funds.keys()].sort()).toEqual([ONE, TWO, THREE]);
    expect(endOfStatements(checked).toISOString()).toBe("2014-01-31T23:59:59.999Z");
  });

  it("keeps a profile written for the predecessor, apart from the institution", () => {
    const old = { ...profile, account: { ...profile.account, institutionSlug: "pension" }, internalCash: { anything: true } };
    expect(checkAvivaStatements([file("first.txt", FIRST)], avivaProfileSchema.parse(old)).problems).toEqual([
      'the profile\'s institutionSlug is "pension"; an Aviva workplace pension belongs to the catalogue institution "aviva_mymoney"'
    ]);
  });

  it("needs a name in the profile for every fund", () => {
    const { [THREE]: _three, ...others } = funds;
    void _three;
    const problems = checkAvivaStatements([file("first.txt", FIRST), file("second.txt", SECOND)], { ...profile, funds: others }).problems;
    expect(problems).toEqual([`fund ${THREE} (Av MyM Fund Three World ex UK Index Tracker) has no name in the profile`]);
  });

  it("names the file a problem is in, and refuses a statement of another plan or one that is not a statement", () => {
    const problems = checkAvivaStatements([file("first.txt", FIRST), file("notes.txt", ["hello"])], { ...profile, planNumber: "ZZ7654321" }).problems;
    expect(problems).toEqual([
      "first.txt is a statement of plan AB1234567-001, not of ZZ7654321",
      "notes.txt: No plan number found: this is not an Aviva pension statement"
    ]);
  });

  it("refuses a statement that does not follow from the one before", () => {
    const reopened = THIRD.join("\n").replace("1 February 2013                 £2,185.95", "1 February 2013                 £2,190.00").split("\n");
    const problems = checkAvivaStatements([file("first.txt", FIRST), file("second.txt", SECOND), file("third.txt", reopened)], profile).problems;
    expect(problems).toEqual(["2013-01-31 -> 2013-02-01: the plan closes at 2185.95 and reopens at 2190.00"]);
  });
});

describe("the amounts the ledger receives are the amounts checked", () => {
  it("refuses a trade value in fractions of a penny instead of rounding it after the check", () => {
    // 200.005 and 99.995 still add up to the 300 the cash rows took, but would be written as 200.01 and 100.00.
    const text = FIRST.join("\n")
      .replace(`${ONE}       100        200.00        0.00         200.00`, `${ONE}       100        200.00        0.00         200.005`)
      .replace(`${TWO}        50        200.00        0.00         100.00`, `${TWO}        50        200.00        0.00         99.995`);
    const parsed = parseAvivaStatement(text, { account, funds });
    expect(parsed.problems).toEqual(
      expect.arrayContaining([
        `2011-03-01 BUY ${ONE}: the value 200.005 is not a sum of pounds and pence`,
        `2011-03-01 BUY ${TWO}: the value 99.995 is not a sum of pounds and pence`
      ])
    );
  });
});

describe("figures read exactly", () => {
  it("refuses a figure whose thousands are not grouped in threes", () => {
    const text = SECOND.join("\n").replace("Employer Regular contribution                        £300.00", "Employer Regular contribution                        £3,00.00");
    expect(parseAvivaStatement(text, { account, funds }).problems).toEqual(
      expect.arrayContaining(["unreadable dated row: 31/01/2012 Employer Regular contribution £3,00.00"])
    );
  });

  it("reads a summary figure whole, so a third decimal place is not cut off", () => {
    const text = SECOND.join("\n").replace("Charges this year                                                  £2.00", "Charges this year                                                  £2.004");
    expect(parseAvivaStatement(text, { account, funds }).problems).toEqual(['the summary has no "Charges" figure']);
  });

  it("refuses an opening or closing value whose figure is misgrouped", () => {
    const text = SECOND.join("\n").replace("£2,185.95", "£21,85.95");
    expect(() => parseAvivaStatement(text, { account, funds })).toThrow("Expected the plan's opening and closing value, found 1 such lines");
  });
});

describe("each trade against its own cash row and the running balance", () => {
  it("refuses a trade moved to another month while its cash row stays put", () => {
    const text = SECOND.join("\n").replace(`BUY        Best    10/02/2012    Av MyM Fund Three World`, `BUY        Best    10/12/2012    Av MyM Fund Three World`);
    expect(parseAvivaStatement(text, { account, funds }).problems).toEqual([
      `2012-12-10 BUY ${THREE} 300.00: no cash row of that amount and fund within 3 days before or 7 after`,
      "2012-02-10 Buying GBP 300.00 Av MyM Fund Three World ex UK Index Tracker -300.00: no trade of that amount within days of it"
    ]);
  });

  it("refuses a sale whose cash row states other units", () => {
    const text = SECOND.join("\n").replace("07/02/2012        Sell 1.0000 @ GBP2.40", "07/02/2012        Sell 2.0000 @ GBP1.20");
    expect(parseAvivaStatement(text, { account, funds }).problems).toHaveLength(2);
  });

  it("refuses a running balance that does not follow from the rows in the older layout", () => {
    const text = FIRST.join("\n").replace("-1.50       -1.50", "-1.50       -1.00");
    expect(parseAvivaStatement(text, { account, funds }).problems).toEqual([
      "the running balance -1.00 does not follow from 0.00 and the row: 06/03/2011 Aviva annual management charge -1.50 -1.00",
      "the running balance -0.50 does not follow from -1.00 and the row: 08/03/2011 Sell 0.5000 @ GBP2.00 Av MyM Fund One 1.00 -0.50"
    ]);
    const carried = FIRST.join("\n").replace("Balance carried forward                                                         -0.50", "Balance carried forward                                                          0.50");
    expect(parseAvivaStatement(carried, { account, funds }).problems).toEqual(["the balance carried forward 0.50 is not the last running balance -0.50"]);
  });

  it("allows only the slack the printed precision gives between units times price and value", () => {
    // 100.0000 units at 300.0000p is 300.00 to within about a penny; 300.02 is not.
    const text = SECOND.join("\n").replace(`${THREE}   100.0000   300.00    0.00    300.00`, `${THREE}   100.0000   300.0000    0.00    300.02`);
    expect(parseAvivaStatement(text, { account, funds }).problems).toContain(`2012-02-10 BUY ${THREE}: 100 units at 3 is not 300.02`);
    const holding = SECOND.join("\n").replace("Av MyM Fund Three World ex UK Index Tracker        300.0000      310.0000p      £930.00", "Av MyM Fund Three World ex UK Index Tracker        300.0000      310.0000p      £930.02");
    expect(parseAvivaStatement(holding, { account, funds }).problems).toContain('holding "Av MyM Fund Three World ex UK Index Tracker": 300 units at 3.1 is not 930.02');
  });
});

describe("pairing trades with their cash rows", () => {
  /** SECOND with more cash rows (before its August rows) and more trades (at the end of its trade table). */
  const withRows = (cash: string[], trades: string[]) => {
    const at = SECOND.findIndex((line) => line.startsWith("19/08/2012"));
    return [...SECOND.slice(0, at), ...cash, ...SECOND.slice(at), ...trades].join("\n");
  };
  const buyOne = (date: string, units: string, value: string) => `BUY        Best    ${date}    Av MyM Fund One Managed      ${ONE}    ${units}   200.00    0.00     ${value}`;
  const buyThree = (date: string, units: string, value: string) => `BUY        Best    ${date}    Av MyM Fund Three World      ${THREE}    ${units}   250.00    0.00     ${value}`;
  const cashOne = (date: string, value: string) => `${date}        Buying GBP ${value} Av MyM Fund One Managed                    -£${value}`;
  const cashThree = (date: string, value: string) => `${date}        Buying GBP ${value} Av MyM Fund Three World ex UK Index Tracker -£${value}`;

  it("pairs a purchase only with a cash row of its own fund, so two funds bought for one amount cannot swap dates", () => {
    const cash = [cashOne("02/03/2012", "50.00"), cashThree("09/03/2012", "50.00")];
    // As printed: Fund One priced on 1 March, its cash on the 2nd; Fund Three on the 8th and 9th.
    expect(parseAvivaStatement(withRows(cash, [buyOne("01/03/2012", "25.0000", "50.00"), buyThree("08/03/2012", "20.0000", "50.00")]), { account, funds }).problems).toEqual([]);
    // The trades' dates exchanged: each would sit beside the other fund's cash row.
    expect(parseAvivaStatement(withRows(cash, [buyOne("08/03/2012", "25.0000", "50.00"), buyThree("01/03/2012", "20.0000", "50.00")]), { account, funds }).problems).toEqual([
      `2012-03-01 BUY ${THREE} 50.00: no cash row of that amount and fund within 3 days before or 7 after`,
      `2012-03-08 BUY ${ONE} 50.00: no cash row of that amount and fund within 3 days before or 7 after`,
      "2012-03-02 Buying GBP 50.00 Av MyM Fund One Managed -50.00: no trade of that amount within days of it",
      "2012-03-09 Buying GBP 50.00 Av MyM Fund Three World ex UK Index Tracker -50.00: no trade of that amount within days of it"
    ]);
  });

  it("finds a pairing of every trade where taking the nearest row first would leave one without", () => {
    // Trades on the 4th and 8th, cash on the 1st and 5th: the 4th's nearest row is the 5th, which
    // the 8th needs; the 4th with the 1st and the 8th with the 5th pairs both.
    const text = withRows([cashOne("01/03/2012", "20.00"), cashOne("05/03/2012", "20.00")], [buyOne("04/03/2012", "10.0000", "20.00"), buyOne("08/03/2012", "10.0000", "20.00")]);
    expect(parseAvivaStatement(text, { account, funds }).problems).toEqual([]);
  });

  it("asks for a profile name for a cash row whose printed name is none it knows, and accepts it once given", () => {
    const text = withRows([`02/03/2012        Buying GBP 50.00 Some Renamed Fund                          -£50.00`], [buyOne("01/03/2012", "25.0000", "50.00")]);
    expect(parseAvivaStatement(text, { account, funds }).problems).toEqual([
      "2012-03-02 Buying GBP 50.00 Some Renamed Fund -50.00: the fund name it prints is not a name the trade table, the profile's fund names, or their statementNames give; " +
        "add the name as the statement prints it to that fund's statementNames in the profile"
    ]);
    const named = { ...funds, [ONE]: { ...funds[ONE], statementNames: ["Some Renamed Fund"] } };
    expect(parseAvivaStatement(text, { account, funds: named }).problems).toEqual([]);
  });

  it("rules no fund out on a cash row that prints no name, and still matches a name cut short", () => {
    const bare = withRows([`02/03/2012        Buying GBP 50.00                                            -£50.00`], [buyOne("01/03/2012", "25.0000", "50.00")]);
    expect(parseAvivaStatement(bare, { account, funds }).problems).toEqual([]);
    const cut = withRows([`02/03/2012        Buying GBP 50.00 Av MyM Fund One Man                       -£50.00`], [buyOne("01/03/2012", "25.0000", "50.00")]);
    expect(parseAvivaStatement(cut, { account, funds }).problems).toEqual([]);
  });
});

describe("the closing cash", () => {
  const cashLine = "Cash                                                                                       -£0.50";

  it("says whether the statement prints a cash line: the older layout does, the newer one prints none when the plan holds no cash", () => {
    expect(first().cash).toMatchObject({ stated: true });
    expect(first().cash.reported.toFixed(2)).toBe("-0.50");
    expect(second().cash).toMatchObject({ stated: false });
    expect(second().cash.reported.toFixed(2)).toBe("0.00");
    expect(second().problems).toEqual([]);
  });

  it("refuses two cash lines that disagree, and accepts a repeated copy", () => {
    const at = FIRST.indexOf(cashLine);
    const twice = (copy: string) => [...FIRST.slice(0, at + 1), copy, ...FIRST.slice(at + 1)].join("\n");
    expect(parseAvivaStatement(twice(cashLine.replace("-£0.50", "-£0.40")), { account, funds }).problems).toEqual([
      "the holdings table states the cash 2 times, as -0.50, -0.40; which one holds is unknown"
    ]);
    expect(parseAvivaStatement(twice(cashLine), { account, funds }).problems).toEqual([]);
  });

  it("does not read a missing cash line as cash the holdings leave unexplained", () => {
    const text = FIRST.filter((line) => line !== cashLine).join("\n");
    const parsed = parseAvivaStatement(text, { account, funds });
    expect(parsed.cash.stated).toBe(false);
    expect(parsed.problems).toEqual(["the holdings add up to 1736.20 and the statement states no cash, yet the closing value is 1735.70"]);
  });
});

describe("lines inside a transaction table", () => {
  it("stops at a line with figures it does not recognise inside either table", () => {
    const trades = [...SECOND];
    trades.splice(SECOND.findIndex((line) => line.startsWith("SELL       Best    18/08/2012")), 0, "                  Adjustment    12.34");
    expect(parseAvivaStatement(trades.join("\n"), { account, funds }).problems).toEqual([
      "a line inside the investment transaction history is not one this reader knows: Adjustment 12.34"
    ]);
    const cash = [...FIRST];
    cash.splice(FIRST.findIndex((line) => line.startsWith("12/03/2011    Transfer In")), 0, "              Bonus 1,000.00");
    expect(parseAvivaStatement(cash.join("\n"), { account, funds }).problems).toEqual([
      "a line inside the contribution history is not one this reader knows: Bonus 1,000.00"
    ]);
  });

  it("passes wrapped names, headings, and page footers", () => {
    const paged = [...SECOND];
    paged.splice(SECOND.findIndex((line) => line.startsWith("19/08/2012")), 0, "                                      Page 2 of 9", "\f   Date                          Type of contribution                          Amount");
    expect(parseAvivaStatement(paged.join("\n"), { account, funds }).problems).toEqual([]);
  });
});

describe("the plan number's suffix", () => {
  const written = {
    account: { institutionSlug: "aviva_mymoney", institutionName: "Aviva", durableKey: "main", name: "Pension test", accountType: "PENSION", currency: "GBP" },
    planNumber: "AB1234567",
    funds
  };
  const profile = avivaProfileSchema.parse(written);
  const file = (filename: string, lines: string[]) => ({ filename, text: lines.join("\n"), extraction: { tool: "none (text file)" } });
  const otherSuffix = SECOND.map((line) => line.replace("Account number - AB1234567", "Account number - AB1234567-002"));

  it("refuses statements of two plans that differ only in their suffix", () => {
    expect(parseAvivaStatement(otherSuffix.join("\n"), { account, funds }).statement.planSuffix).toBe("002");
    expect(checkAvivaStatementChain([first(), parseAvivaStatement(otherSuffix.join("\n"), { account, funds })])).toContain(
      "the statements are of 2 plans that differ only in their suffix (-001, -002)"
    );
  });

  it("reads the suffix into the evidence and names the rows by the number without it", () => {
    const parsed = first();
    expect(parsed.statement).toMatchObject({ planNumber: "AB1234567", planSuffix: "001" });
    expect(parsed.transactions[0].metadata).toMatchObject({ aviva: { planNumber: "AB1234567-001" } });
    expect(checkAvivaStatements([file("first.txt", FIRST), file("second.txt", SECOND), file("third.txt", THIRD)], profile).problems).toEqual([]);
    expect(parsed.transactions.every((tx) => tx.externalId?.startsWith(avivaIdPrefix(profile.planNumber)))).toBe(true);
  });

  it("refuses a profile that names the plan with its suffix, as the trade confirmations never print it", () => {
    const refused = avivaProfileSchema.safeParse({ ...written, planNumber: "AB1234567-001" });
    expect(refused.success).toBe(false);
    expect(refused.error?.issues[0]).toMatchObject({ path: ["planNumber"], message: expect.stringContaining("without its suffix") });
  });
});

describe("a row's identity and time", () => {
  const timed = (lines: string[]) =>
    new Map(parseAvivaStatement(lines.join("\n"), { account, funds }).transactions.map((tx) => [tx.externalId, tx.tradeDate.toISOString()]));

  it("is the same when the statement lists its rows in another order", () => {
    // Two different purchases on 20/08/2012, listed one way and then the other.
    const extra = `BUY        Best    20/08/2012    Av MyM Fund One Managed      ${ONE}    10.0000   250.00    0.00     25.00`;
    const last = SECOND.findIndex((line) => line.startsWith("BUY        Best    20/08/2012"));
    const after = [...SECOND, extra];
    const before = [...SECOND.slice(0, last), extra, ...SECOND.slice(last)];
    expect(timed(after).size).toBe(9);
    expect(timed(before)).toEqual(timed(after));
  });

  it("is the same when a statement has another row on the day", () => {
    const before = timed(SECOND);
    const more = [...SECOND];
    more.splice(SECOND.findIndex((line) => line.startsWith("19/08/2012")), 0, "18/08/2012                 Employer Regular contribution                        £300.00");
    const after = timed(more);
    for (const [id, when] of before) expect(after.get(id)).toBe(when);
    expect(after.size).toBe(before.size + 1);
  });
});
