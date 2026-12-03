import { describe, expect, it } from "vitest";
import { TransactionType } from "@prisma/client";
import { rowsNoLongerWritten } from "@/lib/import/loader-commit";
import {
  checkSchwabExports,
  parseSchwabExports,
  schwabCovers,
  schwabProfileSchema,
  type SchwabImportOptions,
  type SchwabProfile
} from "@/lib/import/schwab";

// Synthetic exports in Schwab's two layouts. No row here is from a real account.
const BROKERAGE_HEADER = '"Date","Action","Symbol","Description","Quantity","Price","Fees & Comm","Amount"';
const AWARD_HEADER =
  '"Date","Action","Symbol","Description","Quantity","FeesAndCommissions","DisbursementElection","Amount","AwardDate","AwardId",' +
  '"VestDate","VestFairMarketValue","Type","Shares","SalePrice","SubscriptionDate","SubscriptionFairMarketValue","PurchaseDate",' +
  '"PurchasePrice","PurchaseFairMarketValue","DispositionType","GrantId","GrossProceeds","TotalCostBasis","RealizedGainLoss","HoldingPeriod"';

const account = { institutionSlug: "schwab", durableKey: "brokerage", name: "Schwab", currency: "USD" };
const options: SchwabImportOptions = {
  account,
  instruments: { ACME: { exchange: "NASDAQ", figi: "BBG000TST004" }, WIDG: { exchange: "NYSE" } },
  brokerageRef: "...111",
  awardsRef: "...222"
};

function line(cells: string[]) {
  return cells.map((cell) => `"${cell}"`).join(",");
}
function brokerage(...rows: string[][]) {
  return [BROKERAGE_HEADER, ...rows.map(line)].join("\n");
}
/** An award row: the named columns, the rest empty. */
function award(cells: Record<string, string>) {
  const columns = AWARD_HEADER.replaceAll('"', "").split(",");
  return line(columns.map((column) => cells[column] ?? ""));
}
function awards(...rows: string[]) {
  return [AWARD_HEADER, ...rows].join("\n");
}
function deposit(posted: string, vestDate: string, quantity: string, value: string, awardId = "A1") {
  return [
    award({ Date: posted, Action: "Deposit", Symbol: "ACME", Description: "RS", Quantity: quantity }),
    award({ AwardDate: "01/02/2010", AwardId: awardId, VestDate: vestDate, VestFairMarketValue: value })
  ];
}
function summary(result: ReturnType<typeof parseSchwabExports>) {
  return result.transactions.map((tx) => [tx.type, tx.amount, tx.tradeDate.toISOString()]);
}

describe("Schwab brokerage export", () => {
  it("dates a trade on its trade date and keeps the cash in the account", () => {
    const result = parseSchwabExports(
      {
        brokerage: brokerage(
          ["03/01/2013", "Wire Received", "", "WIRED FUNDS RECEIVED", "", "", "", "$1,000.00"],
          ["03/04/2013", "Buy", "WIDG", "WIDGET CO", "10", "$50.00", "", "-$500.00"],
          ["03/08/2013 as of 03/06/2013", "Sell", "WIDG", "WIDGET CO", "4", "$60.00", "$0.03", "$239.97"]
        )
      },
      { ...options }
    );

    // "Wire Received" is not an action this parser has seen, so it is reported, not guessed.
    expect(result.problems).toEqual(['brokerage line 2: unsupported action "Wire Received"']);
    expect(summary(result)).toEqual([
      [TransactionType.BUY, "-500", "2013-03-04T12:05:00.000Z"],
      [TransactionType.SELL, "239.97", "2013-03-06T12:10:00.000Z"]
    ]);
    const sell = result.transactions[1];
    expect(sell.quantity).toBe("4");
    expect(sell.price).toBe("60");
    expect(sell.fees).toBe("0.03");
    expect(sell.instrument).toEqual({ symbol: "WIDG", exchange: "NYSE", figi: undefined, name: undefined, currency: "USD" });
    expect(result.positions).toEqual([{ symbol: "WIDG", quantity: expect.anything() }]);
    expect(result.positions[0].quantity.toFixed()).toBe("6");
    expect(result.cash.toFixed(2)).toBe("-260.03");
    expect(result.lowestCash).toEqual({ date: "2013-03-04", balance: expect.anything() });
  });

  it("records a dividend before tax and the tax withheld as its own row", () => {
    const result = parseSchwabExports(
      {
        brokerage: brokerage(
          ["06/10/2013", "Qualified Dividend", "WIDG", "WIDGET CO", "", "", "", "$10.00"],
          ["06/10/2013", "NRA Tax Adj", "WIDG", "WIDGET CO", "", "", "", "-$1.50"],
          ["06/11/2013", "Foreign Tax Paid", "WIDG", "WIDGET CO", "", "", "", "-$0.40"],
          ["06/28/2013", "Credit Interest", "", "SCHWAB1 INT 05/30-06/27", "", "", "", "$0.17"],
          ["07/01/2013", "MoneyLink Transfer", "", "Tfr SOME BANK, N/A", "", "", "", "-$8.00"],
          ["07/02/2013", "Wire Sent", "", "WIRED FUNDS DISBURSED", "", "", "", "-$0.27"]
        )
      },
      options
    );

    expect(result.problems).toEqual([]);
    expect(result.transactions.map((tx) => [tx.type, tx.amount, tx.instrument?.symbol])).toEqual([
      [TransactionType.DIVIDEND, "10", "WIDG"],
      [TransactionType.TAX, "-1.5", "WIDG"],
      [TransactionType.TAX, "-0.4", "WIDG"],
      [TransactionType.INTEREST, "0.17", undefined],
      [TransactionType.WITHDRAWAL, "-8", undefined],
      [TransactionType.WITHDRAWAL, "-0.27", undefined]
    ]);
    expect(result.cash.toFixed(2)).toBe("0.00");
  });

  it("records a reinvested dividend as the dividend and a purchase, without checking the rounded quantity", () => {
    const result = parseSchwabExports(
      {
        brokerage: brokerage(
          ["09/14/2012", "Qual Div Reinvest", "WIDG", "WIDGET CO", "", "", "", "$0.37"],
          ["09/15/2012", "Reinvest Shares", "WIDG", "WIDGET CO", "0.0008", "$401.2345", "", "-$0.37"]
        )
      },
      options
    );

    expect(result.problems).toEqual([]);
    expect(result.transactions.map((tx) => [tx.type, tx.amount, tx.quantity])).toEqual([
      [TransactionType.DIVIDEND, "0.37", undefined],
      [TransactionType.BUY, "-0.37", "0.0008"]
    ]);
  });

  it("refuses a trade whose amount is not quantity times price with fees", () => {
    const result = parseSchwabExports(
      { brokerage: brokerage(["03/04/2013", "Buy", "WIDG", "WIDGET CO", "10", "$50.00", "", "-$510.00"]) },
      options
    );
    expect(result.problems).toEqual(["brokerage line 2: quantity times price plus fees is -500.00, not -510"]);
  });

  it("holds out a fee waived the same day and keeps one that is not", () => {
    const result = parseSchwabExports(
      {
        brokerage: brokerage(
          ["03/06/2013", "Service Fee", "", "WIRED FUNDS FEE", "", "", "", "-$15.00"],
          ["03/06/2013", "Misc Cash Entry", "", "WAIVE WIRE FEE", "", "", "", "$15.00"],
          ["03/07/2013", "Service Fee", "", "WIRED FUNDS FEE", "", "", "", "-$15.00"]
        )
      },
      options
    );

    expect(result.problems).toEqual([]);
    expect(result.brokerage?.heldOut.map((row) => [row.line, row.reason, row.amount])).toEqual([
      [2, "FEE_WAIVED", "-15"],
      [3, "FEE_WAIVED", "15"]
    ]);
    expect(summary(result)).toEqual([[TransactionType.FEE, "-15", "2013-03-07T12:30:00.000Z"]]);
  });

  it("records a vest delivered to the brokerage account at the vest date's value, with the tax taken off its deposit", () => {
    const result = parseSchwabExports(
      {
        brokerage: brokerage(
          ["04/30/2013 as of 04/26/2013", "Sell", "ACME", "ACME INC", "20", "$110.00", "$0.03", "$2199.97"],
          ["04/30/2013", "Stock Plan Activity", "ACME", "ACME INC", "20", "", "", ""],
          ["04/30/2013", "Journal", "", "Gencash transaction for SPS RS Lapse Tax", "", "", "", "-$700.00"]
        )
      },
      { ...options, vestFairMarketValues: { "2013-04-25": "100.00" } }
    );

    expect(result.problems).toEqual([]);
    // The deposit is what the owner kept; the purchase is the whole vest; the tax writes no row.
    expect(summary(result)).toEqual([
      [TransactionType.DEPOSIT, "1300", "2013-04-25T12:00:00.000Z"],
      [TransactionType.BUY, "-2000", "2013-04-25T12:05:00.000Z"],
      [TransactionType.SELL, "2199.97", "2013-04-26T12:10:00.000Z"]
    ]);
    expect(result.transactions[1].price).toBe("100");
    expect(result.transactions[0].description).toBe(
      "Vest delivered to the brokerage account: value of 20 ACME at 100 (2000) less 700.00 tax taken on the vest"
    );
    expect(result.transactions[0].metadata).toMatchObject({
      schwab: { line: 3, vestValue: "2000", vestTax: { line: 4, amount: "700.00", row: { Amount: "-$700.00" } } }
    });
    expect(result.brokerage?.heldOut.map((row) => [row.line, row.reason, row.amount])).toEqual([[4, "VEST_TAX_NETTED", "-700"]]);
    expect(result.vests).toEqual([
      { vestDate: "2013-04-25", shares: expect.anything(), fairMarketValue: expect.anything(), file: "brokerage", valueSource: "profile" }
    ]);
    expect(result.lapseTaxRates.map((entry) => [entry.vestDate, entry.rate.toFixed(2)])).toEqual([["2013-04-25", "0.35"]]);
    // The same cash as Schwab's once the tax is taken.
    expect(result.cash.toFixed(2)).toBe("1499.97");
    // The ledger is short by the tax on the vest date; the check on missing cash does not count that.
    expect(result.lowestLedgerCash).toEqual({ date: "2013-04-25", balance: expect.anything() });
    expect(result.lowestLedgerCash?.balance.toFixed(2)).toBe("-700.00");
    expect(result.lowestCash?.balance.toFixed(2)).toBe("0.00");
  });

  it("gives each of a day's tax journals to the delivery of its value", () => {
    const result = parseSchwabExports(
      {
        brokerage: brokerage(
          ["04/30/2013", "Stock Plan Activity", "ACME", "ACME INC", "30", "", "", ""],
          ["04/30/2013", "Stock Plan Activity", "ACME", "ACME INC", "10", "", "", ""],
          ["04/30/2013", "Journal", "", "Gencash transaction for SPS RS Lapse Tax", "", "", "", "-$350.00"],
          ["04/30/2013", "Journal", "", "Gencash transaction for SPS RS Lapse Tax", "", "", "", "-$1,050.00"]
        )
      },
      { ...options, vestFairMarketValues: { "2013-04-25": "100.00" } }
    );
    expect(result.problems).toEqual([]);
    expect(summary(result).map(([type, amount]) => [type, amount])).toEqual([
      [TransactionType.DEPOSIT, "1950"],
      [TransactionType.DEPOSIT, "650"],
      [TransactionType.BUY, "-3000"],
      [TransactionType.BUY, "-1000"]
    ]);
    expect(result.lapseTaxRates.map((entry) => entry.rate.toFixed(2))).toEqual(["0.35", "0.35"]);
  });

  it("refuses tax journals it cannot pair with a delivery", () => {
    const tax = ["04/30/2013", "Journal", "", "Gencash transaction for SPS RS Lapse Tax", "", "", "", "-$350.00"];
    const unequal = parseSchwabExports(
      { brokerage: brokerage(["04/30/2013", "Stock Plan Activity", "ACME", "ACME INC", "10", "", "", ""], tax, tax) },
      { ...options, vestFairMarketValues: { "2013-04-25": "100.00" } }
    );
    expect(unequal.problems).toEqual(["brokerage: 2 tax journal(s) for 1 stock plan deliveries on 2013-04-30; cannot tell which vest each is for"]);

    const alone = parseSchwabExports({ brokerage: brokerage(tax) }, { ...options });
    expect(alone.problems).toEqual(["brokerage: tax on a vest was taken on 2013-04-30 but no stock plan delivery was posted that day"]);
    expect(alone.transactions).toEqual([]);
  });

  it("deposits the whole value of a delivered vest no tax was taken on", () => {
    const result = parseSchwabExports(
      { brokerage: brokerage(["04/30/2013", "Stock Plan Activity", "ACME", "ACME INC", "20", "", "", ""]) },
      { ...options, vestFairMarketValues: { "2013-04-25": "100.00" } }
    );
    expect(result.problems).toEqual([]);
    expect(summary(result).map(([type, amount]) => [type, amount])).toEqual([
      [TransactionType.DEPOSIT, "2000"],
      [TransactionType.BUY, "-2000"]
    ]);
    expect(result.lowestLedgerCash?.balance.toFixed(2)).toBe("0.00");
  });

  it("asks for the fair market value of a delivered vest it cannot value", () => {
    const result = parseSchwabExports(
      { brokerage: brokerage(["04/30/2013", "Stock Plan Activity", "ACME", "ACME INC", "20", "", "", ""]) },
      { ...options, vestFairMarketValues: { "2013-03-25": "90.00" } }
    );
    expect(result.problems).toEqual([
      "brokerage line 2: no fair market value for a vest of ACME delivered on 2013-04-30; add its vest date to vestFairMarketValues in the profile"
    ]);
    expect(result.transactions).toEqual([]);
  });

  it("doubts a fair market value that does not fit the tax taken", () => {
    const month = (posted: string, tax: string) => [
      [posted, "Stock Plan Activity", "ACME", "ACME INC", "10", "", "", ""],
      [posted, "Journal", "", "Gencash transaction for SPS RS Lapse Tax", "", "", "", tax]
    ];
    const result = parseSchwabExports(
      { brokerage: brokerage(...month("01/30/2013", "-$350.00"), ...month("02/28/2013", "-$350.00"), ...month("03/28/2013", "-$350.00")) },
      { ...options, vestFairMarketValues: { "2013-01-25": "100", "2013-02-25": "100", "2013-03-25": "80" } }
    );
    expect(result.problems).toEqual(["vest of 2013-03-25: the tax taken is 43.75% of its value against a usual 35.00%; check its fair market value"]);
  });

  it("refuses a journal it cannot place and records one the profile names", () => {
    const content = brokerage(
      ["08/08/2012", "MoneyLink Transfer", "", "Tfr SOME BANK", "", "", "", "$500.00"],
      ["08/09/2012", "Journal", "", "JOURNAL TO ...999", "", "", "", "-$500.00"]
    );
    expect(parseSchwabExports({ brokerage: content }, options).problems).toEqual([
      'brokerage line 3: journal "JOURNAL TO ...999" is neither a movement between the two accounts nor named in externalJournals'
    ]);

    const named = parseSchwabExports({ brokerage: content }, { ...options, externalJournals: { "JOURNAL TO ...999": "a gift" } });
    expect(named.problems).toEqual([]);
    expect(named.transactions.map((tx) => [tx.type, tx.amount, tx.description])).toEqual([
      [TransactionType.DEPOSIT, "500", "MoneyLink Transfer: Tfr SOME BANK"],
      [TransactionType.WITHDRAWAL, "-500", "JOURNAL TO ...999: a gift"]
    ]);
  });

  it("gives a row the same id whichever way the file is sorted, and counts identical rows", () => {
    const rows = [
      ["07/01/2013", "MoneyLink Transfer", "", "Tfr SOME BANK, N/A", "", "", "", "$100.00"],
      ["07/02/2013", "MoneyLink Transfer", "", "Tfr SOME BANK, N/A", "", "", "", "-$8.00"],
      ["07/02/2013", "MoneyLink Transfer", "", "Tfr Some Bank , N/A", "", "", "", "-$8.00"]
    ];
    const ids = (content: string) => parseSchwabExports({ brokerage: content }, options).transactions.map((tx) => tx.externalId).sort();

    expect(ids(brokerage(...rows))).toEqual([
      "schwab:schwab:brokerage:brokerage:2013-07-01:MoneyLink Transfer::100:1",
      "schwab:schwab:brokerage:brokerage:2013-07-02:MoneyLink Transfer::-8:1",
      "schwab:schwab:brokerage:brokerage:2013-07-02:MoneyLink Transfer::-8:2"
    ]);
    expect(ids(brokerage(...[...rows].reverse()))).toEqual(ids(brokerage(...rows)));
  });
});

describe("Schwab equity award export", () => {
  const awardFile = awards(
    // Newest first, as Schwab exports it.
    award({ Date: "06/17/2013", Action: "Journal", Symbol: "ACME", Description: "Journal To Account ...111", Amount: "-$1,099.93" }),
    award({ Date: "06/14/2013", Action: "Sale", Symbol: "ACME", Description: "Share Sale", Quantity: "10", FeesAndCommissions: "$0.07", Amount: "$1,099.93" }),
    award({ VestDate: "03/25/2013", VestFairMarketValue: "$90.00", Type: "RS", Shares: "10", SalePrice: "$110.00", GrantId: "A1" }),
    award({ Date: "06/10/2013", Action: "Tax Withholding", Symbol: "ACME", Description: "Debit", Amount: "-$0.60" }),
    award({ Date: "06/10/2013", Action: "Dividend", Symbol: "ACME", Description: "Credit", Amount: "$4.00" }),
    award({ Date: "05/02/2013", Action: "Journal", Symbol: "ACME", Description: "Share Transfer", Quantity: "5" }),
    award({ VestDate: "04/25/2013", VestFairMarketValue: "$100.00", Type: "RS", Shares: "5", GrantId: "A1" }),
    ...deposit("04/29/2013", "04/25/2013", "5.5", "$100.00"),
    ...deposit("03/28/2013", "03/25/2013", "20", "$90.00")
  );
  const brokerageFile = brokerage(
    ["05/02/2013", "Journaled Shares", "ACME", "ACME INC", "5", "$101.00", "", ""],
    ["05/03/2013", "Sell", "ACME", "ACME INC", "5", "$102.00", "", "$510.00"],
    ["06/17/2013", "Journal", "", "JOURNAL FRM ...222", "", "", "", "$1099.93"]
  );

  it("records a vest as a deposit of its value and a purchase on the vest date", () => {
    const result = parseSchwabExports({ awards: awardFile }, options);

    expect(result.problems).toEqual([]);
    expect(summary(result).slice(0, 4)).toEqual([
      [TransactionType.DEPOSIT, "1800", "2013-03-25T11:00:00.000Z"],
      [TransactionType.BUY, "-1800", "2013-03-25T11:05:00.000Z"],
      [TransactionType.DEPOSIT, "550", "2013-04-25T11:00:00.000Z"],
      [TransactionType.BUY, "-550", "2013-04-25T11:05:00.000Z"]
    ]);
    const buy = result.transactions[1];
    expect(buy.quantity).toBe("20");
    expect(buy.price).toBe("90");
    expect(buy.instrument).toEqual({ symbol: "ACME", exchange: "NASDAQ", figi: "BBG000TST004", name: undefined, currency: "USD" });
    const withIsin = parseSchwabExports({ awards: awardFile }, { ...options, instruments: { ...options.instruments, ACME: { ...options.instruments.ACME, isin: "US00000ABC09" } } });
    expect(withIsin.problems).toEqual([]);
    expect(withIsin.transactions[1].instrument).toEqual({ symbol: "ACME", exchange: "NASDAQ", figi: "BBG000TST004", isin: "US00000ABC09", currency: "USD" });
    // The ISIN joins the instrument's identity, never the row's: every row keeps its id.
    expect(withIsin.transactions.map((tx) => tx.externalId)).toEqual(result.transactions.map((tx) => tx.externalId));
    expect(buy.externalId).toBe("schwab:schwab:brokerage:awards:2013-03-25:Deposit:ACME:20:A1:1:buy");
    expect(result.awards).toMatchObject({ from: "2013-03-28", to: "2013-06-17" });
  });

  it("records sales, dividends and their tax, and writes nothing for movements to the brokerage account", () => {
    const result = parseSchwabExports({ awards: awardFile }, options);

    expect(result.transactions.slice(4).map((tx) => [tx.type, tx.amount, tx.tradeDate.toISOString().slice(0, 10)])).toEqual([
      [TransactionType.DIVIDEND, "4", "2013-06-10"],
      [TransactionType.TAX, "-0.6", "2013-06-10"],
      [TransactionType.SELL, "1099.93", "2013-06-14"]
    ]);
    const sell = result.transactions[6];
    expect(sell.quantity).toBe("10");
    expect(sell.price).toBe("110");
    expect(sell.fees).toBe("0.07");
    expect(result.awards?.heldOut.map((row) => [row.reason, row.quantity, row.amount])).toEqual([
      ["INTERNAL_SHARES", "5", undefined],
      ["INTERNAL_CASH", undefined, "-1099.93"]
    ]);
  });

  it("treats the two exports as one account: transfers between them cancel", () => {
    const result = parseSchwabExports({ awards: awardFile, brokerage: brokerageFile }, options);

    expect(result.problems).toEqual([]);
    expect(result.brokerage?.heldOut.map((row) => row.reason)).toEqual(["INTERNAL_SHARES", "INTERNAL_CASH"]);
    // 25.5 vested, 5 sold in the brokerage account, 10 in the award account.
    expect(result.positions.map((position) => [position.symbol, position.quantity.toFixed()])).toEqual([["ACME", "10.5"]]);
    // Dividend less tax, plus both sales; the vests' deposits pay for their purchases.
    expect(result.cash.toFixed(2)).toBe("1613.33");
    expect(result.transactions.map((tx) => tx.tradeDate.getTime())).toEqual(
      [...result.transactions.map((tx) => tx.tradeDate.getTime())].sort((a, b) => a - b)
    );
  });

  it("refuses a transfer one export shows and the other does not", () => {
    const withoutShares = brokerage(
      ["04/01/2013", "Credit Interest", "", "SCHWAB1 INT", "", "", "", "$0.04"],
      ["06/17/2013", "Journal", "", "JOURNAL FRM ...222", "", "", "", "$1099.93"],
      ["06/20/2013", "Journal", "", "JOURNAL FRM ...222", "", "", "", "$7.00"]
    );
    const result = parseSchwabExports({ awards: awardFile, brokerage: withoutShares }, options);
    expect(result.problems).toEqual(["award line 7: 5 shares transferred on 2013-05-02 never arrive in the brokerage export"]);

    const late = brokerage(["06/16/2013", "Journal", "", "JOURNAL FRM ...222", "", "", "", "$7.00"]);
    expect(parseSchwabExports({ awards: awardFile, brokerage: late }, options).problems).toEqual([
      "brokerage line 2: 7 journaled on 2013-06-16 has no counterpart in the award export"
    ]);
  });

  it("takes shares journaled in before the award export begins as an arrival at the row's price", () => {
    const result = parseSchwabExports(
      {
        awards: awardFile,
        brokerage: brokerage(
          ["02/28/2013 as of 02/27/2013", "Journaled Shares", "ACME", "ACME INC", "3", "$80.00", "", ""],
          ...brokerageFile.split("\n").slice(1).map((row) => row.slice(1, -1).split('","'))
        )
      },
      options
    );

    expect(result.problems).toEqual([]);
    expect(summary(result).slice(0, 2)).toEqual([
      [TransactionType.DEPOSIT, "240", "2013-02-27T12:00:00.000Z"],
      [TransactionType.BUY, "-240", "2013-02-27T12:05:00.000Z"]
    ]);
    expect(result.positions[0].quantity.toFixed()).toBe("13.5");
  });

  it("refuses an export that sells shares it never shows vesting", () => {
    const result = parseSchwabExports(
      {
        awards: awards(
          award({ Date: "06/14/2013", Action: "Sale", Symbol: "ACME", Description: "Share Sale", Quantity: "10", Amount: "$1,100.00" }),
          award({ VestDate: "03/25/2012", VestFairMarketValue: "$90.00", Type: "RS", Shares: "10", SalePrice: "$110.00", GrantId: "A0" }),
          ...deposit("03/28/2013", "03/25/2013", "20", "$90.00")
        )
      },
      options
    );
    expect(result.problems).toEqual(["award export: 10 more shares of lot A0 vested 2012-03-25 left the account than the export shows vesting"]);
  });

  it("adds the opening cash the profile states, with its evidence", () => {
    const result = parseSchwabExports(
      { brokerage: brokerage(["04/01/2013", "Credit Interest", "", "SCHWAB1 INT", "", "", "", "$0.04"]) },
      { ...options, openingCash: { date: "2013-03-31", amount: "2.63", evidence: "The owner read the balance." } }
    );

    expect(summary(result)).toEqual([
      [TransactionType.DEPOSIT, "2.63", "2013-03-31T10:00:00.000Z"],
      [TransactionType.INTEREST, "0.04", "2013-04-01T12:25:00.000Z"]
    ]);
    expect(result.transactions[0].externalId).toBe("schwab:schwab:brokerage:opening-cash:2013-03-31");
    expect(result.transactions[0].metadata).toEqual({
      schwab: { file: "profile", rule: "Opening cash from the profile, not from a row of the export. The owner read the balance." }
    });
    expect(result.cash.toFixed(2)).toBe("2.67");
  });

  it("refuses a symbol the profile does not identify", () => {
    const result = parseSchwabExports(
      { brokerage: brokerage(["06/10/2013", "Qualified Dividend", "NOPE", "UNKNOWN CO", "", "", "", "$10.00"]) },
      options
    );
    expect(result.problems).toEqual(["brokerage line 2: NOPE has no identity in the profile"]);
  });
});

describe("Schwab award sales over several lots", () => {
  it("prices a sale of two lots sold at different prices at their exact average, and takes each lot's shares", () => {
    const result = parseSchwabExports(
      {
        awards: awards(
          award({ Date: "07/01/2013", Action: "Sale", Symbol: "ACME", Description: "Share Sale", Quantity: "16", FeesAndCommissions: "$0.13", DisbursementElection: "Cash", Amount: "$1,803.87" }),
          award({ VestDate: "03/25/2013", VestFairMarketValue: "$90.00", Type: "RS", Shares: "10", SalePrice: "$112.00", GrantId: "A1", TotalCostBasis: "$900.00", RealizedGainLoss: "$220.00", HoldingPeriod: "Short Term" }),
          award({ VestDate: "04/25/2013", VestFairMarketValue: "$100.00", Type: "RS", Shares: "6", SalePrice: "$114.00", GrantId: "A1", TotalCostBasis: "$600.00", RealizedGainLoss: "$84.00", HoldingPeriod: "Short Term" }),
          ...deposit("04/29/2013", "04/25/2013", "6", "$100.00"),
          ...deposit("03/28/2013", "03/25/2013", "10", "$90.00")
        )
      },
      options
    );

    expect(result.problems).toEqual([]);
    const sell = result.transactions.find((tx) => tx.type === TransactionType.SELL);
    // (10 x 112 + 6 x 114) / 16 = 112.75, exactly.
    expect(sell).toMatchObject({ amount: "1803.87", quantity: "16", fees: "0.13", price: "112.75" });
    expect((sell?.metadata as { schwab: { rule: string } }).schwab.rule).toMatch(/^Sale of lots Schwab sold at different prices: the price is their average per share/);
    expect(result.positions[0].quantity.toFixed()).toBe("0");
  });

  it("refuses a sale whose lots do not add up to its quantity", () => {
    const result = parseSchwabExports(
      {
        awards: awards(
          award({ Date: "07/01/2013", Action: "Sale", Symbol: "ACME", Description: "Share Sale", Quantity: "15", Amount: "$1,680.00" }),
          award({ VestDate: "03/25/2013", VestFairMarketValue: "$90.00", Type: "RS", Shares: "10", SalePrice: "$112.00", GrantId: "A1" }),
          ...deposit("03/28/2013", "03/25/2013", "20", "$90.00")
        )
      },
      options
    );
    expect(result.problems).toEqual([
      "award line 2: its lots add up to 10, not 15",
      "award line 2: 15 shares at the lots' prices less fees is 1120.00, not 1680"
    ]);
  });
});

describe("Schwab exports are never repaired", () => {
  it("refuses a figure with more decimal places than the ledger stores", () => {
    expect(() =>
      parseSchwabExports({ brokerage: brokerage(["03/04/2013", "Buy", "WIDG", "WIDGET CO", "0.0000000000001", "$50.00", "", "-$0.03"]) }, options)
    ).toThrow('brokerage line 2 Quantity: "0.0000000000001" has more than 12 decimal places, which the ledger cannot store exactly');
  });

  it.each(["$1,00.00", "(5.00)", "$-5.00", "5.00-", "1e3", "USD 5"])("refuses a figure that is not plain dollars (case %#)", (figure) => {
    expect(() =>
      parseSchwabExports({ brokerage: brokerage(["06/10/2013", "Qualified Dividend", "WIDG", "WIDGET CO", "", "", "", figure]) }, options)
    ).toThrow(`brokerage line 2 Amount: "${figure}" is not a number`);
  });

  it("refuses a row whose cells do not line up with the header", () => {
    const content = [BROKERAGE_HEADER, '"06/10/2013","Qualified Dividend","WIDG","WIDGET CO","","","","$10.00","$1.00"'].join("\n");
    expect(() => parseSchwabExports({ brokerage: content }, options)).toThrow();
  });

  it("refuses a date that is not MM/DD/YYYY", () => {
    expect(() =>
      parseSchwabExports({ brokerage: brokerage(["2013-06-10", "Qualified Dividend", "WIDG", "WIDGET CO", "", "", "", "$10.00"]) }, options)
    ).toThrow('brokerage line 2: "2013-06-10" is not a MM/DD/YYYY date');
  });

  it("reports an instrument identity of the wrong shape instead of sending it on", () => {
    const result = parseSchwabExports(
      { brokerage: brokerage(["06/10/2013", "Credit Interest", "", "SCHWAB1 INT", "", "", "", "$0.12"]) },
      {
        ...options,
        instruments: {
          "NOT A TICKER!": { exchange: "NYSE" },
          GOOD: { exchange: "NYSE", figi: "bbg00test002" },
          SUMS: { exchange: "NYSE", figi: "BBG000TST005", isin: "US00000ABC08" },
          ODD: { exchange: "NYSE; drop" },
          LOWER: { exchange: "nyse" },
          LONG: { exchange: "NYSE", name: "x".repeat(121) }
        }
      }
    );
    expect(result.problems).toEqual([
      'instruments "NOT A TICKER!": The symbol "NOT A TICKER!" is not a ticker (letters and digits, at most 24 characters)',
      'instruments "GOOD": the FIGI "bbg00test002" is not a FIGI (twelve upper-case letters and digits ending in a check digit that agrees)',
      'instruments "SUMS": the FIGI "BBG000TST005" is not a FIGI (twelve upper-case letters and digits ending in a check digit that agrees)',
      'instruments "SUMS": the ISIN "US00000ABC08" is not a valid ISIN (12 upper-case characters ending in a check digit that agrees)',
      'instruments "ODD": the exchange "NYSE; drop" is not an exchange code (upper-case letters and digits)',
      'instruments "LOWER": the exchange "nyse" is not an exchange code (upper-case letters and digits)',
      'instruments "LONG": The instrument name is longer than 120 characters or contains control characters'
    ]);
  });
});

describe("Schwab profile and offline check", () => {
  const profile: SchwabProfile = {
    account: { institutionSlug: "schwab", institutionName: "Charles Schwab", durableKey: "brokerage", name: "Schwab", accountType: "GIA", currency: "USD" },
    brokerageRef: "...111",
    awardsRef: "...222",
    instruments: { WIDG: { exchange: "NYSE" } },
    expected: { asOf: "2013-03-31", source: "a synthetic statement", cash: "500", positions: { WIDG: "10" } }
  };
  const file = brokerage(
    ["03/01/2013", "MoneyLink Transfer", "", "Tfr SOME BANK", "", "", "", "$1,000.00"],
    ["03/04/2013", "Buy", "WIDG", "WIDGET CO", "10", "$50.00", "", "-$500.00"]
  );

  it("reads a profile written for the predecessor's loader", () => {
    expect(schwabProfileSchema.parse({ ...profile, sources: { expected: "where it came from" } }).account.institutionSlug).toBe("schwab");
  });

  it("refuses a profile that names another institution or a figure the ledger cannot store", () => {
    expect(schwabProfileSchema.safeParse({ ...profile, account: { ...profile.account, institutionSlug: "my-broker" } }).success).toBe(false);
    expect(schwabProfileSchema.safeParse({ ...profile, openingCash: { date: "2013-01-01", amount: "1.0000000000001", evidence: "x" } }).success).toBe(false);
    expect(schwabProfileSchema.safeParse({ ...profile, unknown: true }).success).toBe(false);
  });

  it("reads an instrument's optional ISIN and checks it like every other identifier", () => {
    const withIsin = { ...profile, instruments: { WIDG: { exchange: "NYSE", isin: "US00000XYZ08" } } };
    expect(schwabProfileSchema.parse(withIsin).instruments.WIDG.isin).toBe("US00000XYZ08");
    expect(checkSchwabExports({ brokerage: file }, withIsin).problems).toEqual([]);
    const badIsin = { ...profile, instruments: { WIDG: { exchange: "NYSE", isin: "US00000XYZ07" } } };
    expect(checkSchwabExports({ brokerage: file }, badIsin).problems).toContain(
      'instruments "WIDG": the ISIN "US00000XYZ07" is not a valid ISIN (12 upper-case characters ending in a check digit that agrees)'
    );
    expect(schwabProfileSchema.safeParse({ ...profile, instruments: { WIDG: { exchange: "NYSE", isin: "" } } }).success).toBe(false);
  });

  it("passes when the exports end where the profile expects", () => {
    expect(checkSchwabExports({ brokerage: file }, profile).problems).toEqual([]);
  });

  it("names every difference from the expected closing state", () => {
    const result = checkSchwabExports({ brokerage: file }, { ...profile, expected: { ...profile.expected!, cash: "499.99", positions: { WIDG: "9", ACME: "1" } } });
    expect(result.problems).toEqual([
      "on 2013-03-31 cash is 500.00, expected 499.99 (a synthetic statement)",
      "on 2013-03-31 WIDG is 10, expected 9 (a synthetic statement)",
      "on 2013-03-31 ACME is 0, expected 1 (a synthetic statement)"
    ]);
  });

  it("refuses cash that goes negative with no rule to explain it", () => {
    const result = checkSchwabExports({ brokerage: brokerage(["03/04/2013", "Buy", "WIDG", "WIDGET CO", "10", "$50.00", "", "-$500.00"]) }, { ...profile, expected: undefined });
    expect(result.problems).toEqual(["cash falls to -500.00 on 2013-03-04; a deposit, sale, or the opening cash is missing"]);
  });
});

describe("Schwab vests are valued from a vest of their own security", () => {
  const twoSecurities = awards(
    ...deposit("05/09/2013", "05/07/2013", "1", "$20.00", "W1").map((row) => row.replace('"ACME"', '"WIDG"')),
    ...deposit("05/07/2013", "05/05/2013", "1", "$100.00", "A1")
  );

  it("takes a delivery's date and value from its own security's vest, not a nearer vest of another", () => {
    const result = parseSchwabExports(
      { awards: twoSecurities, brokerage: brokerage(["05/08/2013", "Stock Plan Activity", "ACME", "ACME INC", "10", "", "", ""]) },
      options
    );
    expect(result.problems).toEqual([]);
    const delivered = result.transactions.filter((tx) => (tx.metadata as { schwab: { file: string } }).schwab.file === "brokerage");
    expect(delivered.map((tx) => [tx.type, tx.amount, tx.tradeDate.toISOString().slice(0, 10)])).toEqual([
      [TransactionType.DEPOSIT, "1000", "2013-05-05"],
      [TransactionType.BUY, "-1000", "2013-05-05"]
    ]);
  });

  it("refuses a delivery with no vest of its own security to pair with", () => {
    const result = parseSchwabExports(
      { awards: twoSecurities, brokerage: brokerage(["05/08/2013", "Stock Plan Activity", "WIDG", "WIDGET CO", "10", "", "", ""]) },
      { ...options, instruments: { ...options.instruments } }
    );
    // WIDG vested on 05/07 (within the window): that pairs. A third security with no vest does not.
    expect(result.problems).toEqual([]);
    const third = parseSchwabExports(
      { awards: twoSecurities, brokerage: brokerage(["05/08/2013", "Stock Plan Activity", "GIZM", "GIZMO CO", "10", "", "", ""]) },
      { ...options, instruments: { ...options.instruments, GIZM: { exchange: "NYSE" } } }
    );
    expect(third.problems).toEqual([
      "brokerage line 2: no fair market value for a vest of GIZM delivered on 2013-05-08; add its vest date to vestFairMarketValues in the profile"
    ]);
    expect(third.transactions.filter((tx) => tx.instrument?.symbol === "GIZM")).toEqual([]);
  });

  it("refuses a delivery that two vests of its security could be", () => {
    const result = parseSchwabExports(
      { brokerage: brokerage(["05/08/2013", "Stock Plan Activity", "ACME", "ACME INC", "10", "", "", ""]) },
      { ...options, vestFairMarketValues: { "2013-05-01": "90", "2013-05-06": "95" } }
    );
    expect(result.problems).toEqual([
      "brokerage line 2: ACME vested on 2013-05-01 and 2013-05-06, both within 10 days before the delivery on 2013-05-08; cannot tell which vest it is"
    ]);
  });

  it("lets two securities vest on one day at their own values, and asks whose a bare profile price is", () => {
    const sameDay = awards(
      ...deposit("05/09/2013", "05/07/2013", "1", "$20.00", "W1").map((row) => row.replace('"ACME"', '"WIDG"')),
      ...deposit("05/09/2013", "05/07/2013", "1", "$100.00", "A1")
    );
    expect(parseSchwabExports({ awards: sameDay }, options).problems).toEqual([]);

    const bare = parseSchwabExports({ awards: sameDay }, { ...options, vestFairMarketValues: { "2013-06-07": "101" } });
    expect(bare.problems).toEqual(['vestFairMarketValues 2013-06-07: the exports deliver vests of 2 securities; name the security, as { "<Symbol>": "<price>" }']);
    const named = parseSchwabExports(
      { awards: sameDay, brokerage: brokerage(["06/10/2013", "Stock Plan Activity", "WIDG", "WIDGET CO", "2", "", "", ""]) },
      { ...options, vestFairMarketValues: { "2013-06-07": { WIDG: "21" } } }
    );
    expect(named.problems).toEqual([]);
    expect(named.vests.at(-1)).toMatchObject({ vestDate: "2013-06-07", file: "brokerage", valueSource: "profile" });
    expect(named.vests.at(-1)?.fairMarketValue.toFixed()).toBe("21");
  });
});

describe("Schwab vest tax", () => {
  const lapse = (amount: string) => ["04/30/2013", "Journal", "", "Gencash transaction for SPS RS Lapse Tax", "", "", "", amount];

  it("refuses tax on a vest that is not less than the vest's value", () => {
    const result = parseSchwabExports(
      { brokerage: brokerage(["04/30/2013", "Stock Plan Activity", "ACME", "ACME INC", "1", "", "", ""], lapse("-$120.00")) },
      { ...options, openingCash: { date: "2013-01-01", amount: "500", evidence: "synthetic" }, vestFairMarketValues: { "2013-04-25": "100" } }
    );
    expect(result.problems).toEqual(["brokerage line 3: the tax taken (120.00) is not less than the value of the vest it is for (100.00)"]);
    expect(result.transactions.filter((tx) => tx.type === TransactionType.DEPOSIT && String(tx.amount).startsWith("-"))).toEqual([]);
  });

  it("pairs a day's tax journals with deliveries by their value, not their share count", () => {
    // 10 ACME at 100 (1,000) and 30 WIDG at 20 (600), each taxed at 35%.
    const result = parseSchwabExports(
      {
        brokerage: brokerage(
          ["04/30/2013", "Stock Plan Activity", "ACME", "ACME INC", "10", "", "", ""],
          ["04/30/2013", "Stock Plan Activity", "WIDG", "WIDGET CO", "30", "", "", ""],
          lapse("-$350.00"),
          lapse("-$210.00")
        )
      },
      { ...options, vestFairMarketValues: { "2013-04-25": { ACME: "100", WIDG: "20" } } }
    );
    expect(result.problems).toEqual([]);
    expect(result.transactions.filter((tx) => tx.type === TransactionType.DEPOSIT).map((tx) => tx.amount)).toEqual(["650", "390"]);
    expect(result.lapseTaxRates.map((entry) => entry.rate.toFixed(2))).toEqual(["0.35", "0.35"]);
  });

  it("refuses to choose between two deliveries of equal value given different tax", () => {
    const result = parseSchwabExports(
      {
        brokerage: brokerage(
          ["04/30/2013", "Stock Plan Activity", "ACME", "ACME INC", "10", "", "", ""],
          ["04/30/2013", "Stock Plan Activity", "ACME", "ACME INC", "10", "", "", ""],
          lapse("-$350.00"),
          lapse("-$300.00")
        )
      },
      { ...options, vestFairMarketValues: { "2013-04-25": "100" } }
    );
    expect(result.problems).toEqual(["brokerage line 3: deliveries of equal value on 2013-04-30 had different tax taken; cannot tell which tax is whose"]);
  });
});

describe("Schwab rows are checked against what they state", () => {
  it("refuses a dollar export loaded into an account in another currency", () => {
    const result = parseSchwabExports(
      { brokerage: brokerage(["06/10/2013", "Qualified Dividend", "WIDG", "WIDGET CO", "", "", "", "$100.00"]) },
      { ...options, account: { ...account, currency: "GBP" } }
    );
    expect(result.problems).toEqual(["the exports write their amounts in dollars ($); the profile's account is in GBP"]);
  });

  it("refuses a date that is not on the calendar", () => {
    expect(() =>
      parseSchwabExports({ brokerage: brokerage(["02/30/2024", "Credit Interest", "", "SCHWAB1 INT", "", "", "", "$1.00"]) }, options)
    ).toThrow('brokerage line 2: "02/30/2024" is not a day on the calendar');
    expect(schwabProfileSchema.shape.expected.unwrap().shape.asOf.safeParse("2024-02-30").success).toBe(false);
  });

  it.each([
    ["Credit Interest", "", "-$1.00", "Credit Interest needs a positive amount and no quantity, price, or fee"],
    ["Qualified Dividend", "", "-$1.00", "Qualified Dividend needs a positive amount and no quantity, price, or fee"],
    ["Foreign Tax Paid", "", "$1.00", "Foreign Tax Paid needs a negative amount and no quantity, price, or fee"],
    ["NRA Tax Adj", "", "$1.00", "NRA Tax Adj needs a negative amount and no quantity, price, or fee"],
    ["Service Fee", "", "$15.00", "Service Fee needs a negative amount and no quantity, price, or fee"],
    ["Wire Sent", "", "$15.00", "Wire Sent needs a negative amount and no quantity, price, or fee"],
    ["MoneyLink Transfer", "", "$0.00", "MoneyLink Transfer needs a non-zero amount and no quantity, price, or fee"],
    ["Credit Interest", "3", "$1.00", "Credit Interest needs a positive amount and no quantity, price, or fee"]
  ])("refuses a %s whose amount or quantity contradicts the action (case %#)", (action, quantity, amount, message) => {
    const result = parseSchwabExports({ brokerage: brokerage(["06/10/2013", action, "WIDG", "WIDGET CO", quantity, "", "", amount]) }, options);
    expect(result.problems).toEqual([`brokerage line 2: ${message}`]);
    expect(result.transactions).toEqual([]);
  });

  it("refuses award rows whose sign contradicts the action", () => {
    const result = parseSchwabExports(
      {
        awards: awards(
          award({ Date: "06/10/2013", Action: "Dividend", Symbol: "ACME", Description: "Credit", Amount: "-$4.00" }),
          award({ Date: "06/10/2013", Action: "Tax Withholding", Symbol: "ACME", Description: "Debit", Amount: "$0.60" }),
          award({ Date: "06/11/2013", Action: "Journal", Symbol: "ACME", Description: "Journal To Account ...111", Amount: "$5.00" })
        )
      },
      options
    );
    expect(result.problems).toEqual([
      "award line 2: Dividend needs a positive amount and no quantity",
      "award line 3: Tax Withholding needs a negative amount and no quantity",
      'award line 4: journal "Journal To Account ...111" is not a movement of shares, or of cash out, to the brokerage account'
    ]);
  });

  it("compares expected with the state on its own date, and counts the rows after it", () => {
    const profile: SchwabProfile = {
      account: { institutionSlug: "schwab", durableKey: "brokerage", name: "Schwab", accountType: "GIA", currency: "USD" },
      instruments: { WIDG: { exchange: "NYSE" } },
      expected: { asOf: "2013-03-02", source: "a synthetic statement", cash: "1000", positions: {} }
    };
    const file = brokerage(
      ["03/01/2013", "MoneyLink Transfer", "", "Tfr SOME BANK", "", "", "", "$1,000.00"],
      ["03/04/2013", "Buy", "WIDG", "WIDGET CO", "10", "$50.00", "", "-$500.00"]
    );
    const result = checkSchwabExports({ brokerage: file }, profile);
    expect(result.problems).toEqual([]);
    expect(result.rowsAfterExpected).toBe(1);
    // The same expected placed after the purchase no longer agrees.
    expect(checkSchwabExports({ brokerage: file }, { ...profile, expected: { ...profile.expected!, asOf: "2013-03-04" } }).problems).toEqual([
      "on 2013-03-04 cash is 500.00, expected 1000 (a synthetic statement)",
      "on 2013-03-04 WIDG is 10, expected 0 (a synthetic statement)"
    ]);
  });

  it("refuses a reinvestment whose amount is not its shares at its price", () => {
    const result = parseSchwabExports(
      { brokerage: brokerage(["09/15/2012", "Reinvest Shares", "WIDG", "WIDGET CO", "1", "$10.00", "", "-$100.00"]) },
      options
    );
    expect(result.problems).toEqual(["brokerage line 2: quantity times price plus fees is -10.00, not -100"]);
    expect(result.transactions).toEqual([]);
  });

  it("cancels a fee only against an entry that says it waives one", () => {
    const result = parseSchwabExports(
      {
        brokerage: brokerage(
          ["03/06/2013", "Service Fee", "", "WIRED FUNDS FEE", "", "", "", "-$15.00"],
          ["03/06/2013", "Misc Cash Entry", "", "CASH ADJUSTMENT", "", "", "", "$15.00"]
        )
      },
      options
    );
    expect(result.brokerage?.heldOut).toEqual([]);
    expect(result.transactions.map((tx) => [tx.type, tx.amount])).toEqual([[TransactionType.FEE, "-15"]]);
    expect(result.problems).toEqual(['brokerage line 3: unsupported action "Misc Cash Entry"']);
  });
});

describe("Schwab values are exact", () => {
  it("deposits the exact value of a tiny vest instead of rounding it to nothing", () => {
    const result = parseSchwabExports(
      { brokerage: brokerage(["04/30/2013", "Stock Plan Activity", "ACME", "ACME INC", "0.001", "", "", ""]) },
      { ...options, vestFairMarketValues: { "2013-04-25": "1" } }
    );
    expect(result.problems).toEqual([]);
    expect(result.transactions.map((tx) => [tx.type, tx.amount])).toEqual([
      [TransactionType.DEPOSIT, "0.001"],
      [TransactionType.BUY, "-0.001"]
    ]);
  });

  it("refuses a vest value with more decimal places than the ledger stores", () => {
    const result = parseSchwabExports(
      { brokerage: brokerage(["04/30/2013", "Stock Plan Activity", "ACME", "ACME INC", "0.0000001", "", "", ""]) },
      { ...options, vestFairMarketValues: { "2013-04-25": "1.000000000001" } }
    );
    expect(result.problems).toEqual([
      "brokerage line 2: 0.0000001 shares at 1.000000000001 is 0.0000001000000000001, more than 12 decimal places, which the ledger cannot store exactly"
    ]);
    expect(result.transactions).toEqual([]);
  });

  it("gives a sale of lots at one price that price, and refuses lots at different prices whose average is not exact", () => {
    const sale = (prices: [string, string]) =>
      parseSchwabExports(
        {
          awards: awards(
            award({ Date: "07/01/2013", Action: "Sale", Symbol: "ACME", Description: "Share Sale", Quantity: "3", Amount: "$31.00" }),
            award({ VestDate: "03/25/2013", VestFairMarketValue: "$9.00", Type: "RS", Shares: "1", SalePrice: prices[0], GrantId: "A1" }),
            award({ VestDate: "04/25/2013", VestFairMarketValue: "$9.00", Type: "RS", Shares: "2", SalePrice: prices[1], GrantId: "A1" }),
            ...deposit("04/29/2013", "04/25/2013", "2", "$9.00"),
            ...deposit("03/28/2013", "03/25/2013", "1", "$9.00")
          )
        },
        options
      );
    expect(sale(["$11.00", "$10.00"]).problems).toEqual([
      "award line 2: its lots were sold at different prices whose average per share has more than 12 decimal places"
    ]);
    const single = sale(["$10.3333", "$10.3333"]);
    expect(single.transactions.find((tx) => tx.type === TransactionType.SELL)?.price).toBe("10.3333");
  });
});

describe("Schwab rows keep their identity and time whatever else the export holds", () => {
  const rows = [
    ["06/10/2013", "Qualified Dividend", "WIDG", "WIDGET CO", "", "", "", "$10.00"],
    ["06/10/2013", "Buy", "WIDG", "WIDGET CO", "1", "$50.00", "", "-$50.00"],
    ["06/10/2013", "Buy", "WIDG", "WIDGET CO", "2", "$50.00", "", "-$100.00"],
    ["06/10/2013", "Credit Interest", "", "SCHWAB1 INT", "", "", "", "$0.10"]
  ];
  const identities = (content: string) =>
    new Map(parseSchwabExports({ brokerage: content }, options).transactions.map((tx) => [tx.externalId, tx.tradeDate.toISOString()]));

  it("gives each row the same identity and time when the export is re-ordered", () => {
    const forward = identities(brokerage(...rows));
    const swapped = identities(brokerage(rows[0], rows[2], rows[1], rows[3]));
    expect(forward.size).toBe(4);
    expect(swapped).toEqual(forward);
  });

  it("keeps every row's identity and time when a newer export adds a row on the same day", () => {
    const before = identities(brokerage(...rows.slice(1)));
    const after = identities(brokerage(rows[0], ["06/10/2013", "Buy", "WIDG", "WIDGET CO", "3", "$50.00", "", "-$150.00"], ...rows.slice(1)));
    for (const [id, time] of before) expect(after.get(id)).toBe(time);
    expect(after.size).toBe(before.size + 2);
  });
});

describe("Schwab's covered period", () => {
  // The award export's first event is the day the shares were posted (03/28); the vest's rows
  // are dated on the vest date (03/25), before it.
  const vest = (shares: string) => awards(...deposit("03/28/2013", "03/25/2013", shares, "$90.00"));

  it("includes a vest's rows dated before the export's first event, so a corrected vest finds the old rows", () => {
    const before = parseSchwabExports({ awards: vest("20") }, options);
    const after = parseSchwabExports({ awards: vest("21") }, options);
    expect(before.problems).toEqual([]);
    expect(after.problems).toEqual([]);
    expect(after.awards).toMatchObject({ from: "2013-03-28" });

    const stored = before.transactions.map((tx) => ({ externalId: tx.externalId ?? null, tradeDate: tx.tradeDate, importBatchId: "batch-earlier" }));
    expect(stored.map((row) => row.tradeDate.toISOString().slice(0, 10))).toEqual(["2013-03-25", "2013-03-25"]);
    const covers = schwabCovers(after, account);
    for (const row of stored) expect(covers(row.externalId!, "2013-03-25")).toBe(true);
    // A day before every row of the file stays outside.
    expect(covers(stored[0].externalId!, "2013-03-24")).toBe(false);

    const problems = rowsNoLongerWritten(stored, { source: "Schwab", accountKey: "schwab:brokerage", covers, writes: after.transactions.map((tx) => tx.externalId) });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("2 Schwab row(s)");
    expect(problems[0]).toContain("roll back batch(es) batch-earlier");
  });
});
