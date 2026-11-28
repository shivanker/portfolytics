import { describe, expect, it } from "vitest";
import { TransactionSource, TransactionType } from "@prisma/client";
import { parseIbkrStatement, zonedInstant } from "@/lib/import/ibkr-statement";

const account = { institutionSlug: "interactive-brokers", durableKey: "num:U0000001", name: "IBKR test", currency: "GBP" };

/** A synthetic statement: opening cash GBP 1000 and 10 ABC, then one of every row kind. */
const LINES = [
  "Statement,Header,Field Name,Field Value",
  "Statement,Data,Title,Activity Statement",
  'Statement,Data,Period,"January 2, 2024 - March 28, 2024"',
  "Account Information,Header,Field Name,Field Value",
  "Account Information,Data,Account,U0000001",
  "Account Information,Data,Base Currency,GBP",
  "Mark-to-Market Performance Summary,Header,Asset Category,Symbol,Prior Quantity,Current Quantity,Prior Price",
  "Mark-to-Market Performance Summary,Data,Stocks,ABC,10,12,--",
  "Mark-to-Market Performance Summary,Data,Forex,GBP,1000,4895.63,1.0000",
  "Mark-to-Market Performance Summary,Data,Total,,,,",
  "Cash Report,Header,Currency Summary,Currency,Total,Securities,Futures",
  "Cash Report,Data,Starting Cash,Base Currency Summary,1000,1000,0",
  "Cash Report,Data,Ending Cash,Base Currency Summary,5750.1,5750.1,0",
  "Cash Report,Data,Starting Cash,GBP,1000,1000,0",
  "Cash Report,Data,Sales Tax,GBP,-0.6,-0.6,0",
  "Cash Report,Data,Ending Cash,GBP,4895.63,4895.63,0",
  "Cash Report,Data,Ending Settled Cash,GBP,4895.63,4895.63,0",
  "Cash Report,Data,Starting Cash,USD,0,0,0",
  "Cash Report,Data,Ending Cash,USD,1083.875,1083.875,0",
  "Open Positions,Header,DataDiscriminator,Asset Category,Currency,Symbol,Quantity,Mult",
  "Open Positions,Data,Summary,Stocks,USD,ABC,12,1",
  "Open Positions,Total,,Stocks,USD,,,",
  "Trades,Header,DataDiscriminator,Asset Category,Currency,Symbol,Date/Time,Quantity,T. Price,C. Price,Proceeds,Comm/Fee,Basis,Code",
  'Trades,Data,Order,Stocks,USD,ABC,"2024-01-04, 10:05:00",5,100,101,-500,-1,501,O',
  'Trades,Data,Trade,Stocks,USD,ABC,"2024-01-04, 10:05:00",5,100,101,-500,-1,501,O',
  'Trades,Data,Order,Stocks,USD,ABC,"2024-03-11, 09:30:00",-3,110,109,330,-1.5,-300.6,C',
  "Trades,SubTotal,,Stocks,USD,ABC,,2,,,-170,-2.5,200.4,",
  "Trades,Header,DataDiscriminator,Asset Category,Currency,Symbol,Date/Time,Quantity,T. Price,,Proceeds,Comm in GBP,,Code",
  'Trades,Data,Order,Forex,USD,GBP.USD,"2024-01-04, 10:00:00","-1,000",1.25,,1250,-2,,',
  "Deposits & Withdrawals,Header,Currency,Settle Date,Description,Amount",
  "Deposits & Withdrawals,Data,GBP,2024-01-03,Electronic Fund Transfer,5000",
  "Deposits & Withdrawals,Data,GBP,2024-03-20,Disbursement,-100",
  "Deposits & Withdrawals,Data,Total,,,4900",
  "Fees,Header,Subtitle,Currency,Date,Description,Amount",
  "Fees,Data,Other Fees,GBP,2024-02-05,Market data,-3",
  "Fees,Data,Total,,,,-3",
  "Dividends,Header,Currency,Date,Description,Amount",
  "Dividends,Data,USD,2024-02-15,ABC(US0000000001) Cash Dividend USD 0.50 per Share (Ordinary Dividend),7.5",
  "Dividends,Data,Total,,,7.5",
  "Withholding Tax,Header,Currency,Date,Description,Amount,Code",
  "Withholding Tax,Data,USD,2024-02-15,ABC(US0000000001) Cash Dividend USD 0.50 per Share - US Tax,-1.125,",
  "Withholding Tax,Data,Total,,,-1.125,",
  "Interest,Header,Currency,Date,Description,Amount",
  "Interest,Data,GBP,2024-02-05,GBP Credit Interest for Jan-2024,1.23",
  "Interest,Data,Total,,,1.23",
  "Financial Instrument Information,Header,Asset Category,Symbol,Description,Conid,Security ID,Underlying,Listing Exch,Multiplier,Type,Code",
  "Financial Instrument Information,Data,Stocks,ABC,ABC CORP,111,US0000000001,,NASDAQ,1,COMMON,",
  "Codes,Header,Code,Meaning",
  "Codes,Data,O,Opening Trade"
];

function parse(lines: string[] = LINES, options: Partial<Parameters<typeof parseIbkrStatement>[1]> = {}) {
  return parseIbkrStatement(lines.join("\n"), { account, ...options });
}

function replace(from: string, to: string) {
  expect(LINES).toContain(from);
  return LINES.map((line) => (line === from ? to : line));
}

describe("Interactive Brokers activity statements", () => {
  it("turns every cash-moving row into a ledger row that reproduces the statement", () => {
    const result = parse();

    expect(result.problems).toEqual([]);
    expect(result.statement).toEqual({ accountId: "U0000001", baseCurrency: "GBP", from: "2024-01-02", to: "2024-03-28" });
    expect(result.transactions.map((tx) => [tx.tradeDate.toISOString(), tx.type, tx.currency, tx.amount])).toEqual([
      ["2024-01-03T05:00:00.000Z", TransactionType.DEPOSIT, "GBP", "5000"],
      ["2024-01-04T15:00:00.000Z", TransactionType.FX, "GBP", "-1000"],
      ["2024-01-04T15:00:00.000Z", TransactionType.FX, "USD", "1250"],
      ["2024-01-04T15:00:00.000Z", TransactionType.FEE, "GBP", "-2"],
      ["2024-01-04T15:05:00.000Z", TransactionType.BUY, "USD", "-501"],
      ["2024-02-05T05:00:00.000Z", TransactionType.INTEREST, "GBP", "1.23"],
      ["2024-02-05T05:00:00.000Z", TransactionType.FEE, "GBP", "-3"],
      ["2024-02-15T05:00:00.000Z", TransactionType.DIVIDEND, "USD", "7.5"],
      ["2024-02-15T05:00:00.000Z", TransactionType.TAX, "USD", "-1.125"],
      // Daylight saving time started on 2024-03-10, so 09:30 Eastern is 13:30 UTC.
      ["2024-03-11T13:30:00.000Z", TransactionType.SELL, "USD", "328.5"],
      ["2024-03-20T04:00:00.000Z", TransactionType.WITHDRAWAL, "GBP", "-100"],
      ["2024-03-28T04:00:00.000Z", TransactionType.TAX, "GBP", "-0.6"]
    ]);
    expect(result.cash.map((line) => [line.currency, line.computed.toFixed(), line.reported.toFixed()])).toEqual([
      ["GBP", "4895.63", "4895.63"],
      ["USD", "1083.875", "1083.875"]
    ]);
    expect(result.positions.map((p) => [p.symbol, p.prior.toFixed(), p.computed.toFixed(), p.reported.toFixed()])).toEqual([
      ["ABC", "10", "12", "12"]
    ]);
    expect(result.ignored).toEqual({ "Trades Trade rows (detail of an Order row)": 1 });
  });

  it("keeps the commission inside a trade's amount and names the instrument by its listing", () => {
    const [buy, sell] = parse().transactions.filter((tx) => tx.instrument && tx.quantity);

    expect(buy).toMatchObject({ source: TransactionSource.CSV, quantity: "5", price: "100", amount: "-501", fees: "1" });
    expect(sell).toMatchObject({ quantity: "-3", price: "110", amount: "328.5", fees: "1.5" });
    expect(buy.instrument).toEqual({
      symbol: "ABC",
      name: "ABC CORP",
      exchange: "NASDAQ",
      currency: "USD",
      aliases: [{ source: "ibkr", aliasType: "conid", aliasValue: "111" }]
    });
    expect(buy.externalId).toBe("ibkr:U0000001:trade:ABC:2024-01-04T10:05:00:5:100");
  });

  it("attaches dividends and withholding tax to the instrument that paid them", () => {
    const paid = parse().transactions.filter((tx) => tx.type === TransactionType.DIVIDEND || tx.type === TransactionType.TAX);

    expect(paid.map((tx) => tx.instrument?.symbol)).toEqual(["ABC", "ABC", undefined]);
  });

  it("uses the caller's identity for a symbol so rows join an instrument a feed created", () => {
    const result = parse(LINES, {
      instruments: { ABC: { symbol: "ABC.L", figi: "BBG000000001", aliases: [{ source: "aggregator", aliasType: "symbol", aliasValue: "ABC.L" }] } }
    });

    expect(result.transactions.find((tx) => tx.type === TransactionType.BUY)?.instrument).toMatchObject({
      symbol: "ABC.L",
      figi: "BBG000000001",
      aliases: [
        { source: "ibkr", aliasType: "conid", aliasValue: "111" },
        { source: "aggregator", aliasType: "symbol", aliasValue: "ABC.L" }
      ]
    });
  });

  it("gives identical rows distinct ids", () => {
    const deposit = "Deposits & Withdrawals,Data,GBP,2024-01-03,Electronic Fund Transfer,5000";
    const lines = replace("Cash Report,Data,Ending Cash,GBP,4895.63,4895.63,0", "Cash Report,Data,Ending Cash,GBP,9895.63,9895.63,0");
    lines.splice(lines.indexOf(deposit), 0, deposit);
    const result = parse(lines);

    expect(result.problems).toEqual([]);
    const ids = result.transactions.filter((tx) => tx.type === TransactionType.DEPOSIT).map((tx) => tx.externalId);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(`${ids[0]}#2`);
  });

  it("reports cash that the rows do not explain", () => {
    const result = parse(replace("Cash Report,Data,Ending Cash,GBP,4895.63,4895.63,0", "Cash Report,Data,Ending Cash,GBP,4900,4900,0"));

    expect(result.problems).toEqual(["GBP cash: rows give 4895.63, the Cash Report ends with 4900 (difference -4.37)"]);
  });

  it("reports a position the trades do not explain", () => {
    const result = parse(replace("Open Positions,Data,Summary,Stocks,USD,ABC,12,1", "Open Positions,Data,Summary,Stocks,USD,ABC,15,1"));

    expect(result.problems).toEqual(["ABC: trades give 12, Open Positions has 15"]);
  });

  it("holds out sections and asset categories it does not understand instead of skipping them", () => {
    const result = parse([
      ...LINES,
      "Corporate Actions,Header,Asset Category,Currency,Report Date,Description,Quantity",
      "Corporate Actions,Data,Stocks,USD,2024-03-01,ABC split 2 for 1,10",
      "Trades,Header,DataDiscriminator,Asset Category,Currency,Symbol,Date/Time,Quantity,T. Price,C. Price,Proceeds,Comm/Fee",
      'Trades,Data,Order,Equity and Index Options,USD,ABC 240621C,"2024-03-12, 10:00:00",1,2,2,-200,-1'
    ]);

    // Held out rows are reported with a reason and the cells as the file has them; neither one
    // moved cash or the stock position here, so the statement's own totals still agree.
    expect(result.heldOut).toEqual([
      {
        section: "Corporate Actions",
        row: 1,
        reason: "Corporate actions (splits, mergers, spin-offs) are not imported yet. Record the action as a correction; the self-check shows its effect on positions and cash.",
        text: "Stocks, USD, 2024-03-01, ABC split 2 for 1, 10"
      },
      {
        section: "Trades",
        row: 5,
        reason: 'Trades in "Equity and Index Options" are not imported yet (only stocks, ETFs, and currency conversions are).',
        text: "Order, Equity and Index Options, USD, ABC 240621C, 2024-03-12, 10:00:00, 1, 2, 2, -200, -1"
      }
    ]);
    expect(result.transactions.some((tx) => tx.instrument?.symbol === "ABC 240621C")).toBe(false);
    expect(result.problems).toEqual([]);
  });

  it("rejects a file that is not an activity statement", () => {
    expect(() => parseIbkrStatement("Event,Date\nBUY,2024-01-01", { account })).toThrow("Not an Interactive Brokers activity statement");
  });

  it("converts wall-clock times in a zone to instants across daylight saving changes", () => {
    expect(zonedInstant("2023-09-21", "03:00:04", "America/New_York").toISOString()).toBe("2023-09-21T07:00:04.000Z");
    expect(zonedInstant("2023-12-15", "00:00:00", "America/New_York").toISOString()).toBe("2023-12-15T05:00:00.000Z");
    expect(zonedInstant("2024-06-03", "08:00:00", "Europe/London").toISOString()).toBe("2024-06-03T07:00:00.000Z");
  });
});
