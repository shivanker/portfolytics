import { describe, expect, it } from "vitest";
import { TransactionType } from "@prisma/client";
import { avivaProfileSchema, checkAvivaStatementChain, checkAvivaStatements, endOfStatements, parseAvivaStatement } from "@/lib/import/aviva-statement";
import { account, FIRST, funds, ONE, SECOND, THIRD, THREE, TWO } from "../../../../tests/fixtures/aviva-statements";

const first = () => parseAvivaStatement(FIRST.join("\n"), { account, funds });
const second = () => parseAvivaStatement(SECOND.join("\n"), { account, funds });
const brief = (text: string) =>
  parseAvivaStatement(text, { account, funds }).transactions.map((tx) => `${tx.tradeDate.toISOString()} ${tx.type} ${tx.amount}`);

describe("parseAvivaStatement", () => {
  it("reads the older layout and finds nothing wrong with it", () => {
    const parsed = first();
    expect(parsed.problems).toEqual([]);
    expect(parsed.statement).toEqual({ planNumber: "AB1234567", from: "2011-02-08", to: "2012-01-31" });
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
    expect(buy.tradeDate.toISOString()).toBe("2011-03-01T12:00:01.000Z");
    expect(buy).toMatchObject({ amount: "-200.00", quantity: "100", price: "2", description: "Buy Fund One Managed" });
    expect(buy.instrument).toEqual({ isin: ONE, name: "Fund One Managed", figi: undefined, currency: "GBP", assetType: "fund" });
    expect(fee).toMatchObject({ amount: "-1.50", description: "Aviva annual management charge" });
    // A sale carries the day it was priced, not the day its cash was posted.
    expect(sell.tradeDate.toISOString()).toBe("2011-03-07T12:00:00.000Z");
    expect(sell).toMatchObject({ amount: "1.00", quantity: "0.5", price: "2" });
    expect(transfer).toMatchObject({ type: TransactionType.DEPOSIT, amount: "1000.00", description: "Transfer in from another pension" });
    expect(transfer.externalId).toBe("aviva:AB1234567:2011-03-12:TRANSFER_IN:cash::1000.00:1");
  });

  it("reads the newer layout and leaves the previous statement's rows to that statement", () => {
    const parsed = second();
    expect(parsed.problems).toEqual([]);
    expect(parsed.statement).toEqual({ planNumber: "AB1234567", from: "2012-02-01", to: "2013-01-31" });
    expect(parsed.ignored).toEqual({ "rows of the previous statement": 3, "cash side of a trade": 5 });
    expect(parsed.cash.movement.toFixed(2)).toBe("0.50");
    // No cash line in the holdings table means no cash.
    expect(parsed.cash.reported.toFixed(2)).toBe("0.00");
    expect(brief(SECOND.join("\n"))).toEqual([
      "2012-02-03T12:00:00.000Z INTEREST 0.10",
      "2012-02-06T12:00:00.000Z SELL 2.40",
      "2012-02-06T12:00:01.000Z FEE -2.00",
      "2012-02-10T12:00:00.000Z DEPOSIT 300.00",
      "2012-02-10T12:00:01.000Z BUY -300.00",
      "2012-08-18T12:00:00.000Z SELL 250.00",
      "2012-08-18T12:00:01.000Z SELL 250.00",
      "2012-08-20T12:00:00.000Z BUY -500.00"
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
      "the holdings add up to 1951.95, the closing value is 2185.95"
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
      "purchases against their cash rows: the rows add up to 800.00, the statement says 300.00"
    ]);
    const mispriced = SECOND.join("\n").replace("100.0000   300.00    0.00    300.00", "100.0000   300.00    0.00    310.00");
    expect(parseAvivaStatement(mispriced, { account, funds }).problems).toEqual([
      `2012-02-10 BUY ${THREE}: 100 units at 3 is not 310.00`,
      "purchases against their cash rows: the rows add up to 810.00, the statement says 800.00"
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
      "2013-01-31: cash comes to 0.50 from the rows, the statement holds 0.00"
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
    expect(parseAvivaStatement(text, { account, funds }).problems).toEqual([
      `2012-02-06 SELL ${ONE}: the units 1.0000000000001 has more than 12 decimal places`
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
      "2013-02-05T12:00:00.000Z SELL 1.00",
      "2013-02-06T12:00:00.000Z FEE -1.00",
      "2013-02-28T12:00:00.000Z DEPOSIT 300.00",
      "2013-02-28T12:00:01.000Z BUY -300.00"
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
      "first.txt is a statement of plan AB1234567, not of ZZ7654321",
      "notes.txt: No plan number found: this is not an Aviva pension statement"
    ]);
  });

  it("refuses a statement that does not follow from the one before", () => {
    const reopened = THIRD.join("\n").replace("1 February 2013                 £2,185.95", "1 February 2013                 £2,190.00").split("\n");
    const problems = checkAvivaStatements([file("first.txt", FIRST), file("second.txt", SECOND), file("third.txt", reopened)], profile).problems;
    expect(problems).toEqual(["2013-01-31 -> 2013-02-01: the plan closes at 2185.95 and reopens at 2190.00"]);
  });
});
