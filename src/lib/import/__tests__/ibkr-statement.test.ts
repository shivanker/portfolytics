import { describe, expect, it } from "vitest";
import { TransactionSource, TransactionType } from "@prisma/client";
import { checkIbkrStatementChain, parseIbkrStatement, zonedInstant } from "@/lib/import/ibkr-statement";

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
        reason: "This corporate action is not imported: only identifier changes (a new CUSIP or ISIN for the same holding) and splits whose ratio the statement states are. Record it as a correction; the self-check shows its effect on positions and cash.",
        text: "Stocks, USD, 2024-03-01, ABC split 2 for 1, 10"
      },
      {
        section: "Trades",
        row: 5,
        // An option Financial Instrument Information does not describe has no known contract size.
        reason: 'The option "ABC 240621C" is not described in Financial Instrument Information, so its contract size is not known; the row is not imported.',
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

/** A statement whose Ending Cash for USD is `usd` (the base statement ends with 1083.875 USD). */
function withUsdEnding(usd: string, lines: string[] = LINES) {
  return lines.map((line) => (line === "Cash Report,Data,Ending Cash,USD,1083.875,1083.875,0" ? `Cash Report,Data,Ending Cash,USD,${usd},${usd},0` : line));
}

const OPTION_INFO = [
  "Financial Instrument Information,Header,Asset Category,Symbol,Description,Conid,Underlying,Listing Exch,Multiplier,Expiry,Delivery Month,Type,Strike,Code",
  "Financial Instrument Information,Data,Equity and Index Options,ABC   240216P00100000,ABC 16FEB24 100 P,222,ABC,CBOE,100,2024-02-16,2024-02,P,100,"
];
const FUND_INFO = [
  "Financial Instrument Information,Header,Asset Category,Symbol,Description,Conid,Security ID,Underlying,Listing Exch,Multiplier,Code",
  "Financial Instrument Information,Data,Mutual Funds,FUNDX,A FUND CLASS Z,333,LU0000000009,FUNDX,,1,"
];

describe("Interactive Brokers options and mutual funds", () => {
  const optionTrades = [
    "Trades,Header,DataDiscriminator,Asset Category,Currency,Symbol,Date/Time,Quantity,T. Price,C. Price,Proceeds,Comm/Fee,Basis,Code",
    'Trades,Data,Order,Equity and Index Options,USD,ABC 16FEB24 100 P,"2024-01-26, 12:00:00",-3,4,4,1200,-2,-1198,O',
    'Trades,Data,Order,Equity and Index Options,USD,ABC 16FEB24 100 P,"2024-01-31, 12:00:00",3,5,5,-1500,-2,1198,C'
  ];
  const fundTrade = [
    "Trades,Header,DataDiscriminator,Asset Category,Currency,Symbol,Trade Date,Quantity,T. Price,C. Price,Proceeds,Comm/Fee,Basis,Code",
    "Trades,Data,Order,Mutual Funds,USD,FUNDX,2024-02-06,20.5,107.3170732,107.32,-2200,0,2200,O"
  ];
  const fundPosition = ["Open Positions,Header,DataDiscriminator,Asset Category,Currency,Symbol,Quantity,Mult", "Open Positions,Data,Summary,Mutual Funds,USD,FUNDX,20.5,1"];

  it("records an option in contracts times its multiplier at the per-share price, and a fund order at midnight on its trade date", () => {
    const result = parse([...withUsdEnding("-1420.125"), ...optionTrades, ...fundTrade, ...fundPosition, ...OPTION_INFO, ...FUND_INFO]);

    expect(result.problems).toEqual([]);
    expect(result.heldOut).toEqual([]);
    const rows = result.transactions.filter((tx) => ["222", "333"].includes(tx.instrument?.aliases?.[0]?.aliasValue ?? ""));
    expect(rows.map((tx) => [tx.tradeDate.toISOString(), tx.type, tx.quantity, tx.price, tx.amount, tx.fees])).toEqual([
      ["2024-01-26T17:00:00.000Z", TransactionType.SELL, "-300", "4", "1198", "2"],
      ["2024-01-31T17:00:00.000Z", TransactionType.BUY, "300", "5", "-1502", "2"],
      ["2024-02-06T05:00:00.000Z", TransactionType.BUY, "20.5", "107.3170732", "-2200", "0"]
    ]);
    expect(rows[0].description).toBe("Sell 300 ABC 16FEB24 100 P at 4 USD (3 contracts of 100)");
    expect(rows[0].metadata).toMatchObject({ ibkrStatement: { contracts: "-3", multiplier: "100", category: "Equity and Index Options", position: "222" } });
    // The option's statement symbol is not a ticker: it is known by its contract id and named as the statement names it.
    expect(rows[0].instrument).toEqual({
      name: "ABC 16FEB24 100 P",
      exchange: "CBOE",
      currency: "USD",
      assetType: "option",
      aliases: [{ source: "ibkr", aliasType: "conid", aliasValue: "222" }]
    });
    expect(rows[2].instrument).toEqual({
      symbol: "FUNDX",
      isin: "LU0000000009",
      name: "A FUND CLASS Z",
      exchange: undefined,
      currency: "USD",
      assetType: "fund",
      aliases: [{ source: "ibkr", aliasType: "conid", aliasValue: "333" }]
    });
    expect(result.positions.map((p) => [p.symbol, p.key, p.prior.toFixed(), p.computed.toFixed(), p.reported.toFixed()])).toEqual([
      ["ABC", "111", "10", "12", "12"],
      ["ABC 16FEB24 100 P", "222", "0", "0", "0"],
      ["FUNDX", "333", "0", "20.5", "20.5"]
    ]);
    expect(result.openPositions.complete).toBe(true);
    expect(result.openPositions.rows.find((row) => row.symbol === "FUNDX")?.instrument).toEqual(rows[2].instrument);
  });

  it("compares an open option position in contracts times the multiplier, and refuses a multiplier that disagrees", () => {
    const opening = [
      ...withUsdEnding("883.875"),
      "Trades,Header,DataDiscriminator,Asset Category,Currency,Symbol,Date/Time,Quantity,T. Price,C. Price,Proceeds,Comm/Fee,Basis,Code",
      'Trades,Data,Order,Equity and Index Options,USD,ABC 16FEB24 100 P,"2024-01-26, 12:00:00",1,2,2,-200,0,200,O',
      "Mark-to-Market Performance Summary,Data,Equity and Index Options,ABC 16FEB24 100 P,1,2,1.5",
      "Open Positions,Data,Summary,Equity and Index Options,USD,ABC 16FEB24 100 P,2,100",
      ...OPTION_INFO
    ];
    const result = parse(opening);

    expect(result.problems).toEqual([]);
    expect(result.positions.find((p) => p.key === "222")).toMatchObject({ symbol: "ABC 16FEB24 100 P" });
    expect(result.positions.filter((p) => p.key === "222").map((p) => [p.prior.toFixed(), p.computed.toFixed(), p.reported.toFixed()])).toEqual([["100", "200", "200"]]);
    expect(result.openPositions.rows.find((row) => row.key === "222")?.quantity.toFixed()).toBe("200");

    const wrong = parse(opening.map((line) => line.replace("ABC 16FEB24 100 P,2,100", "ABC 16FEB24 100 P,2,10")));
    expect(wrong.heldOut.map((row) => row.reason)).toEqual([
      "Open Positions ABC 16FEB24 100 P: the multiplier 10 differs from the 100 Financial Instrument Information states; the row is not imported."
    ]);
    expect(wrong.openPositions.complete).toBe(false);
  });

  it("holds out an option expiry, exercise, or assignment, and the stock leg of an assignment", () => {
    const result = parse([
      ...LINES,
      "Trades,Header,DataDiscriminator,Asset Category,Currency,Symbol,Date/Time,Quantity,T. Price,C. Price,Proceeds,Comm/Fee,Basis,Code",
      'Trades,Data,Order,Equity and Index Options,USD,ABC 16FEB24 100 P,"2024-02-16, 16:20:00",3,0,0,0,0,0,C;Ep',
      'Trades,Data,Order,Equity and Index Options,USD,ABC 16FEB24 100 P,"2024-02-16, 16:20:00",1,0,0,0,0,0,A;C',
      'Trades,Data,Order,Stocks,USD,ABC,"2024-02-16, 16:20:00",100,100,100,-10000,0,10000,A;O',
      ...OPTION_INFO
    ]);

    expect(result.heldOut.map((row) => [row.row, row.reason.slice(0, 60)])).toEqual([
      [5, "This trade is part of an option expiry (code Ep). The ledger"],
      [6, "This trade is part of an option assignment (code A). The led"],
      [7, "This trade is part of an option assignment (code A). The led"]
    ]);
    expect(result.transactions.some((tx) => tx.tradeDate.toISOString().startsWith("2024-02-16T21"))).toBe(false);
  });

  it("holds out an option whose contract size the statement does not state, and a fund whose ISIN is not one", () => {
    const result = parse([
      ...withUsdEnding("-1420.125"),
      ...optionTrades,
      ...fundTrade,
      ...fundPosition,
      ...OPTION_INFO.map((line) => line.replace(",CBOE,100,", ",CBOE,,")),
      ...FUND_INFO.map((line) => line.replace("LU0000000009", "LU0000000001"))
    ]);

    expect(result.heldOut.map((row) => `${row.section} ${row.row}: ${row.reason}`)).toEqual([
      'Trades 5: Financial Instrument Information states no multiplier for the option "ABC 16FEB24 100 P", so its contract size is not known; the row is not imported.',
      'Trades 6: Financial Instrument Information states no multiplier for the option "ABC 16FEB24 100 P", so its contract size is not known; the row is not imported.',
      'Trades 7: The ISIN "LU0000000001" is not a valid ISIN (12 characters ending in a check digit that agrees); the row is not imported.',
      'Open Positions 2: The ISIN "LU0000000001" is not a valid ISIN (12 characters ending in a check digit that agrees); the row is not imported.'
    ]);
  });
});

describe("Interactive Brokers transaction fees", () => {
  const fees = (...rows: string[]) => [
    ...LINES,
    "Transaction Fees,Header,Asset Category,Currency,Date/Time,Symbol,Description,Quantity,Trade Price,Amount,Code",
    ...rows,
    "Transaction Fees,Data,Total,,,,,,,-0.6,"
  ];

  it("splits stamp tax out of a trade's commission without moving more cash", () => {
    const result = parse(
      fees('Transaction Fees,Data,Stocks,USD,"2024-01-04, 10:05:00",ABC,Stamp Tax,2,100,-0.25,', 'Transaction Fees,Data,Stocks,USD,"2024-01-04, 10:05:00",ABC,Stamp Tax,3,100,-0.35,')
    );

    expect(result.transactions.find((tx) => tx.type === TransactionType.BUY)).toMatchObject({ amount: "-501", fees: "0.4", taxes: "0.6" });
    expect(result.problems).toEqual([]);
    expect(result.heldOut).toEqual([]);
    expect(result.ignored["Transaction Fees rows (already inside a trade's commission)"]).toBe(2);
  });

  it("holds out a fee with no trade, and fees larger than the commission, leaving the commission whole", () => {
    const result = parse(
      fees('Transaction Fees,Data,Stocks,USD,"2024-01-04, 10:05:00",ABC,Stamp Tax,5,100,-1.5,', 'Transaction Fees,Data,Stocks,USD,"2024-01-05, 10:05:00",ABC,Stamp Tax,3,100,-0.35,')
    );

    expect(result.transactions.find((tx) => tx.type === TransactionType.BUY)).toMatchObject({ amount: "-501", fees: "1", taxes: "0" });
    expect(result.heldOut.map((row) => [row.row, row.reason])).toEqual([
      [1, "The fees exceed the trade's commission (or are refunds), so they cannot be inside it. The trade's commission is imported as a whole."],
      [2, "No imported trade of this statement has this fee's symbol and time, so whether its cash is counted cannot be told; the row is not imported."]
    ]);
    expect(result.problems).toEqual([]);
  });
});

describe("Interactive Brokers instruments across renames and corporate actions", () => {
  const ABC_INFO = "Financial Instrument Information,Data,Stocks,ABC,ABC CORP,111,US0000000001,,NASDAQ,1,COMMON,";
  const CA_HEADER = "Corporate Actions,Header,Asset Category,Currency,Report Date,Date/Time,Description,Quantity,Proceeds,Value,Realized P/L,Code";

  it("follows an instrument through a ticker rename by its contract id, keeping each row's id", () => {
    const renamed = parse(
      replace(ABC_INFO, 'Financial Instrument Information,Data,Stocks,"OLD, ABC",ABC CORP,111,US0000000001,,NASDAQ,1,COMMON,').map((line) =>
        line.replace('Trades,Data,Order,Stocks,USD,ABC,"2024-01-04', 'Trades,Data,Order,Stocks,USD,OLD,"2024-01-04')
      )
    );

    expect(renamed.problems).toEqual([]);
    expect(renamed.positions.map((p) => [p.key, p.symbol, p.prior.toFixed(), p.computed.toFixed()])).toEqual([["111", "ABC", "10", "12"]]);
    const buy = renamed.transactions.find((tx) => tx.type === TransactionType.BUY)!;
    expect(buy.instrument).toEqual(parse().transactions.find((tx) => tx.type === TransactionType.BUY)!.instrument);
    // The row's id is built from the row's own text, so the same statement always gives the same id.
    expect(buy.externalId).toBe("ibkr:U0000001:trade:OLD:2024-01-04T10:05:00:5:100");
  });

  it("treats an ISIN change as one instrument and writes no row for it", () => {
    const result = parse([
      ...replace(ABC_INFO, "Financial Instrument Information,Data,Stocks,20240301ABC,ABC CORP,111,US0000000001,,NASDAQ,1,COMMON,"),
      "Financial Instrument Information,Data,Stocks,ABC,ABC CORP LTD,999,BM0000000009,,NASDAQ,1,COMMON,",
      // The statement lists the old and the new contract under the same ticker.
      "Mark-to-Market Performance Summary,Data,Stocks,ABC,0,12,--",
      CA_HEADER,
      'Corporate Actions,Data,Stocks,USD,2024-03-02,"2024-03-01, 20:25:00","ABC(US0000000001) CUSIP/ISIN Change to (BM0000000009) (20240301ABC, ABC CORP, US0000000001)",-15,0,0,0,',
      'Corporate Actions,Data,Stocks,USD,2024-03-02,"2024-03-01, 20:25:00","ABC(US0000000001) CUSIP/ISIN Change to (BM0000000009) (ABC, ABC CORP LTD, BM0000000009)",15,0,0,0,',
      "Corporate Actions,Data,Total,,,,,,0,0,0,",
      "Corporate Actions,Data,Total in GBP,,,,,,0,0,0,"
    ]);

    expect(result.problems).toEqual([]);
    expect(result.heldOut).toEqual([]);
    expect(result.identifierChanges).toEqual([{ from: "111", to: "999" }]);
    expect(result.transactions).toHaveLength(12);
    expect(result.ignored["Corporate Actions identifier-change rows (the same holding under a new identifier)"]).toBe(2);
    expect(result.positions.map((p) => [p.key, p.symbol, p.prior.toFixed(), p.computed.toFixed()])).toEqual([["999", "ABC", "10", "12"]]);
    // A dividend paid under the old ISIN and a trade under the old contract both name the new one.
    for (const tx of result.transactions.filter((row) => row.instrument)) {
      expect(tx.instrument).toMatchObject({
        symbol: "ABC",
        name: "ABC CORP LTD",
        aliases: [
          { source: "ibkr", aliasType: "conid", aliasValue: "111" },
          { source: "ibkr", aliasType: "conid", aliasValue: "999" }
        ]
      });
    }
  });

  it("holds out an identifier change with one side missing, or with different quantities", () => {
    const base = [
      ...replace(ABC_INFO, "Financial Instrument Information,Data,Stocks,20240301ABC,ABC CORP,111,US0000000001,,NASDAQ,1,COMMON,"),
      "Financial Instrument Information,Data,Stocks,ABC,ABC CORP LTD,999,BM0000000009,,NASDAQ,1,COMMON,",
      CA_HEADER
    ];
    const oneSide = parse([
      ...base,
      'Corporate Actions,Data,Stocks,USD,2024-03-02,"2024-03-01, 20:25:00","ABC(US0000000001) CUSIP/ISIN Change to (BM0000000009) (ABC, ABC CORP LTD, BM0000000009)",15,0,0,0,'
    ]);
    const uneven = parse([
      ...base,
      'Corporate Actions,Data,Stocks,USD,2024-03-02,"2024-03-01, 20:25:00","ABC(US0000000001) CUSIP/ISIN Change to (BM0000000009) (20240301ABC, ABC CORP, US0000000001)",-15,0,0,0,',
      'Corporate Actions,Data,Stocks,USD,2024-03-02,"2024-03-01, 20:25:00","ABC(US0000000001) CUSIP/ISIN Change to (BM0000000009) (ABC, ABC CORP LTD, BM0000000009)",1.5,0,0,0,'
    ]);

    expect(oneSide.heldOut.map((row) => row.reason.split(".")[0])).toEqual([
      "This identifier change does not have exactly one row taking the holding off the old identifier and one putting it on the new one, so it cannot be followed"
    ]);
    expect(uneven.heldOut.map((row) => row.reason.split(".")[0])).toEqual([
      "This identifier change removes and adds different quantities, so it is not only a change of identifier",
      "This identifier change removes and adds different quantities, so it is not only a change of identifier"
    ]);
    expect(oneSide.identifierChanges).toEqual([]);
    expect(uneven.identifierChanges).toEqual([]);
  });

  it("records a split whose quantity is exactly what its ratio does to the holding", () => {
    const split = (quantity: string) =>
      parse([
        ...replace("Open Positions,Data,Summary,Stocks,USD,ABC,12,1", "Open Positions,Data,Summary,Stocks,USD,ABC,24,1"),
        CA_HEADER,
        `Corporate Actions,Data,Stocks,USD,2024-03-13,"2024-03-12, 20:25:00","ABC(US0000000001) Split 2 for 1 (ABC, ABC CORP, US0000000001)",${quantity},0,0,0,`
      ]);
    const result = split("12");

    expect(result.problems).toEqual([]);
    expect(result.heldOut).toEqual([]);
    const row = result.transactions.find((tx) => tx.type === TransactionType.SPLIT)!;
    expect(row).toMatchObject({ amount: "0", quantity: "12", currency: "USD", externalId: "ibkr:U0000001:split:ABC:2024-03-12T20:25:00:12" });
    expect(row.tradeDate.toISOString()).toBe("2024-03-13T00:25:00.000Z");
    expect(row.description).toBe("ABC split 2 for 1: 12 shares added to 12");
    expect(row.instrument).toEqual(result.transactions.find((tx) => tx.type === TransactionType.BUY)!.instrument);
    expect(result.positions.map((p) => [p.symbol, p.computed.toFixed(), p.reported.toFixed()])).toEqual([["ABC", "24", "24"]]);

    // 2 for 1 of 12 held adds 12, not 13: the row is held out, never adjusted.
    const wrong = split("13");
    expect(wrong.transactions.some((tx) => tx.type === TransactionType.SPLIT)).toBe(false);
    expect(wrong.heldOut.map((r) => r.reason)).toEqual([
      "The split's quantity (13) is not what 2 for 1 does to the 12 shares held before it, so it is not imported; record it as a correction. The self-check shows its effect on positions."
    ]);
    expect(wrong.problems).toEqual(["ABC: trades give 12, Open Positions has 24"]);
  });

  it("holds out a merger, a spin-off, or a stock dividend", () => {
    const result = parse([
      ...LINES,
      CA_HEADER,
      'Corporate Actions,Data,Stocks,USD,2024-03-13,"2024-03-12, 20:25:00","ABC(US0000000001) Merged(Acquisition) FOR USD 120.00 PER SHARE (ABC, ABC CORP, US0000000001)",-12,1440,0,0,',
      'Corporate Actions,Data,Stocks,USD,2024-03-13,"2024-03-12, 20:25:00","ABC(US0000000001) Spinoff  1 for 4 (NEWCO, NEWCO INC, US0000000019)",3,0,0,0,'
    ]);

    expect(result.heldOut.map((row) => [row.row, row.reason])).toEqual([
      [1, "This corporate action is not imported: only identifier changes (a new CUSIP or ISIN for the same holding) and splits whose ratio the statement states are. Record it as a correction; the self-check shows its effect on positions and cash."],
      [2, "This corporate action is not imported: only identifier changes (a new CUSIP or ISIN for the same holding) and splits whose ratio the statement states are. Record it as a correction; the self-check shows its effect on positions and cash."]
    ]);
  });

  it("holds out a row whose name two instruments share", () => {
    const result = parse([...LINES, "Financial Instrument Information,Data,Stocks,ABC,ABC OTHER LISTING,112,US0000000027,,LSE,1,COMMON,"]);

    expect(result.heldOut.map((row) => `${row.section} ${row.row}: ${row.reason}`)).toContain(
      'Trades 1: Financial Instrument Information lists more than one instrument as "ABC", so the row cannot be told apart; the row is not imported.'
    );
  });

  it("notes the margin loan's collateral list instead of holding it out", () => {
    const result = parse([
      ...LINES,
      "Collateral for Customer Borrowing,Header,Asset Category,Currency,Symbol,Settled Quantity,Collateral Price,Value",
      "Collateral for Customer Borrowing,Data,Stocks,USD,ABC,12,110,1320",
      "Collateral for Customer Borrowing,Data,Total,,,,,1320"
    ]);

    expect(result.heldOut).toEqual([]);
    expect(result.problems).toEqual([]);
    expect(result.ignored["Collateral for Customer Borrowing rows (holdings pledged for a margin loan; they restate Open Positions)"]).toBe(2);
  });
});

describe("a chain of Interactive Brokers statements", () => {
  const NEXT = [
    "Statement,Header,Field Name,Field Value",
    "Statement,Data,Title,Activity Statement",
    'Statement,Data,Period,"March 29, 2024 - June 28, 2024"',
    "Account Information,Header,Field Name,Field Value",
    "Account Information,Data,Account,U0000001",
    "Account Information,Data,Base Currency,GBP",
    "Mark-to-Market Performance Summary,Header,Asset Category,Symbol,Prior Quantity,Current Quantity,Prior Price",
    "Mark-to-Market Performance Summary,Data,Stocks,ABC,12,12,110",
    "Cash Report,Header,Currency Summary,Currency,Total,Securities,Futures",
    "Cash Report,Data,Starting Cash,GBP,4895.63,4895.63,0",
    "Cash Report,Data,Ending Cash,GBP,4895.63,4895.63,0",
    "Cash Report,Data,Starting Cash,USD,1083.875,1083.875,0",
    "Cash Report,Data,Ending Cash,USD,1083.875,1083.875,0",
    "Open Positions,Header,DataDiscriminator,Asset Category,Currency,Symbol,Quantity,Mult",
    "Open Positions,Data,Summary,Stocks,USD,ABC,12,1",
    "Financial Instrument Information,Header,Asset Category,Symbol,Description,Conid,Security ID,Underlying,Listing Exch,Multiplier,Type,Code",
    "Financial Instrument Information,Data,Stocks,ABC,ABC CORP,111,US0000000001,,NASDAQ,1,COMMON,"
  ];
  const next = (edit: (line: string) => string = (line) => line) => parse(NEXT.map(edit));

  it("accepts statements whose ending is the next one's opening, in any order", () => {
    expect(next().problems).toEqual([]);
    expect(checkIbkrStatementChain([next(), parse()])).toEqual([]);
  });

  it("reports cash and positions that do not carry over", () => {
    const later = next((line) =>
      line
        .replace("Starting Cash,GBP,4895.63,4895.63", "Starting Cash,GBP,4000,4000")
        .replace("Ending Cash,GBP,4895.63,4895.63", "Ending Cash,GBP,4000,4000")
        .replace("Stocks,ABC,12,12,110", "Stocks,ABC,11,12,110")
    );

    expect(checkIbkrStatementChain([parse(), later])).toEqual([
      "2024-03-28 -> 2024-03-29: GBP cash ends at 4895.63 and reopens at 4000",
      "2024-03-28 -> 2024-03-29: ABC ends at 12 and reopens at 11"
    ]);
  });

  it("reports a gap, an overlap, a statement inside another's period, and a statement of another account", () => {
    const gap = next((line) => line.replace("March 29, 2024", "April 2, 2024"));
    const overlap = next((line) => line.replace("March 29, 2024", "March 1, 2024"));
    const inside = next((line) => line.replace("March 29, 2024 - June 28, 2024", "February 1, 2024 - March 28, 2024"));
    const other = next((line) => line.replace("Account,U0000001", "Account,U0000002"));

    expect(checkIbkrStatementChain([parse(), gap])).toEqual(["2024-03-28 -> 2024-04-02: there is a gap between the periods"]);
    expect(checkIbkrStatementChain([parse(), overlap])).toEqual(["2024-03-28 -> 2024-03-01: the periods overlap, so rows would be loaded twice"]);
    expect(checkIbkrStatementChain([parse(), inside, next()])).toEqual([
      "2024-02-01 to 2024-03-28 lies within the statement for 2024-01-02 to 2024-03-28, so importing both would load its rows twice; leave one out"
    ]);
    expect(checkIbkrStatementChain([parse(), other])).toEqual(["2024-03-28 -> 2024-03-29: statements of different accounts (U0000001, U0000002)"]);
  });

  it("carries a holding across a ticker rename between statements and an identifier change in the later one", () => {
    const renamed = next((line) => line.replace("Stocks,ABC,ABC CORP,111", "Stocks,ABCD,ABC CORP,111").replace(/Stocks,(USD,)?ABC,/, "Stocks,$1ABCD,"));
    expect(renamed.problems).toEqual([]);
    expect(checkIbkrStatementChain([parse(), renamed])).toEqual([]);

    const later = parseIbkrStatement(
      [
        ...NEXT.map((line) => line.replace("Stocks,ABC,ABC CORP,111", "Stocks,20240401ABC,ABC CORP,111")),
        "Financial Instrument Information,Data,Stocks,ABC,ABC CORP LTD,999,BM0000000009,,NASDAQ,1,COMMON,",
        "Corporate Actions,Header,Asset Category,Currency,Report Date,Date/Time,Description,Quantity,Proceeds,Value,Realized P/L,Code",
        'Corporate Actions,Data,Stocks,USD,2024-04-02,"2024-04-01, 20:25:00","ABC(US0000000001) CUSIP/ISIN Change to (BM0000000009) (20240401ABC, ABC CORP, US0000000001)",-12,0,0,0,',
        'Corporate Actions,Data,Stocks,USD,2024-04-02,"2024-04-01, 20:25:00","ABC(US0000000001) CUSIP/ISIN Change to (BM0000000009) (ABC, ABC CORP LTD, BM0000000009)",12,0,0,0,'
      ].join("\n"),
      { account }
    );

    expect(later.problems).toEqual([]);
    expect(checkIbkrStatementChain([parse(), later])).toEqual([]);
  });
});

describe("Interactive Brokers stocks and ETFs carry their ISIN (WP22)", () => {
  const ABC_INFO = "Financial Instrument Information,Data,Stocks,ABC,ABC CORP,111,US0000000001,,NASDAQ,1,COMMON,";
  const instrumentRows = (result: ReturnType<typeof parse>) => result.transactions.filter((tx) => tx.instrument);
  const withoutIncome = (lines: string[]) => lines.filter((line) => !/^(Dividends|Withholding Tax),Data,USD/.test(line));

  it("gives a stock the Security ID as its ISIN when the check digit agrees, and keeps every row's id", () => {
    const result = parse(LINES.map((line) => line.replaceAll("US0000000001", "US00000ABC09")));

    expect(result.problems).toEqual([]);
    expect(result.heldOut).toEqual([]);
    for (const tx of instrumentRows(result)) {
      expect(tx.instrument).toMatchObject({ symbol: "ABC", isin: "US00000ABC09", exchange: "NASDAQ", aliases: [{ source: "ibkr", aliasType: "conid", aliasValue: "111" }] });
    }
    // A row's id comes from its own text, never from Financial Instrument Information.
    const onlyTheIsin = parse(withoutIncome(replace(ABC_INFO, ABC_INFO.replace("US0000000001", "US00000ABC09"))));
    expect(instrumentRows(onlyTheIsin)[0].instrument?.isin).toBe("US00000ABC09");
    expect(onlyTheIsin.transactions.map((tx) => tx.externalId)).toEqual(parse(withoutIncome(LINES)).transactions.map((tx) => tx.externalId));
  });

  it("reads the Security ID upper-cased and trimmed", () => {
    const result = parse(withoutIncome(replace(ABC_INFO, "Financial Instrument Information,Data,Stocks,ABC,ABC CORP,111, us00000abc09 ,,NASDAQ,1,COMMON,")));
    expect(result.heldOut).toEqual([]);
    expect(instrumentRows(result).map((tx) => tx.instrument?.isin)).toEqual(instrumentRows(result).map(() => "US00000ABC09"));
  });

  it("leaves a stock known by its contract id when the Security ID is a CUSIP, empty, or an ISIN whose check digit disagrees, and holds nothing out", () => {
    for (const securityId of ["037833100", "", "US0000000001", "US00000ABC08"]) {
      const lines = withoutIncome(replace(ABC_INFO, `Financial Instrument Information,Data,Stocks,ABC,ABC CORP,111,${securityId},,NASDAQ,1,COMMON,`));
      const result = parse(lines);
      expect(result.heldOut, securityId).toEqual([]);
      for (const tx of instrumentRows(result)) {
        expect(tx.instrument, securityId).not.toHaveProperty("isin");
        expect(tx.instrument?.aliases).toEqual([{ source: "ibkr", aliasType: "conid", aliasValue: "111" }]);
      }
    }
  });

  it("names an instrument after an identifier change by its newest ISIN and every contract id it has had", () => {
    const CA_HEADER = "Corporate Actions,Header,Asset Category,Currency,Report Date,Date/Time,Description,Quantity,Proceeds,Value,Realized P/L,Code";
    const result = parse([
      ...LINES.filter((line) => line !== ABC_INFO).map((line) => line.replaceAll("US0000000001", "US00000ABC09")),
      "Financial Instrument Information,Data,Stocks,20240301ABC,ABC CORP,111,US00000ABC09,,NASDAQ,1,COMMON,",
      "Financial Instrument Information,Data,Stocks,ABC,ABC CORP LTD,999,BM00000ABC02,,NASDAQ,1,COMMON,",
      "Mark-to-Market Performance Summary,Data,Stocks,ABC,0,12,--",
      CA_HEADER,
      'Corporate Actions,Data,Stocks,USD,2024-03-02,"2024-03-01, 20:25:00","ABC(US00000ABC09) CUSIP/ISIN Change to (BM00000ABC02) (20240301ABC, ABC CORP, US00000ABC09)",-15,0,0,0,',
      'Corporate Actions,Data,Stocks,USD,2024-03-02,"2024-03-01, 20:25:00","ABC(US00000ABC09) CUSIP/ISIN Change to (BM00000ABC02) (ABC, ABC CORP LTD, BM00000ABC02)",15,0,0,0,',
      "Corporate Actions,Data,Total,,,,,,0,0,0,",
      "Corporate Actions,Data,Total in GBP,,,,,,0,0,0,"
    ]);

    expect(result.problems).toEqual([]);
    expect(result.heldOut).toEqual([]);
    expect(result.identifierChanges).toEqual([{ from: "111", to: "999" }]);
    for (const tx of instrumentRows(result)) {
      expect(tx.instrument).toMatchObject({
        symbol: "ABC",
        isin: "BM00000ABC02",
        aliases: [
          { source: "ibkr", aliasType: "conid", aliasValue: "111" },
          { source: "ibkr", aliasType: "conid", aliasValue: "999" }
        ]
      });
    }
  });
});
