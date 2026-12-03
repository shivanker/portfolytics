import { describe, expect, it } from "vitest";
import { TransactionSource, TransactionType } from "@prisma/client";
import { checkIbkrStatementChain, NOTHING_TO_CHECK, numberRepeated, parseIbkrStatement, zonedInstant } from "@/lib/import/ibkr-statement";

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
    // The contract id, the wall-clock time, the quantity, and the price.
    expect(buy.externalId).toBe("ibkr:U0000001:trade:111:2024-01-04T10:05:00:5:100");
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
    // The row's id names the contract, not the ticker the row prints, so a rename changes nothing.
    expect(buy.externalId).toBe("ibkr:U0000001:trade:111:2024-01-04T10:05:00:5:100");
    expect(buy.externalId).toBe(parse().transactions.find((tx) => tx.type === TransactionType.BUY)!.externalId);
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
    expect(row).toMatchObject({ amount: "0", quantity: "12", currency: "USD", externalId: "ibkr:U0000001:split:111:2024-03-12T20:25:00:12" });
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

  it("never compares cash or positions a statement does not state as zero", () => {
    const noStart = next((line) => (line === "Cash Report,Data,Starting Cash,USD,1083.875,1083.875,0" ? "" : line));
    const noPrior = parse(NEXT.filter((line) => !line.startsWith("Mark-to-Market")));

    expect(checkIbkrStatementChain([parse(), noStart])).toEqual(["2024-03-28 -> 2024-03-29: USD cash cannot be compared, because a Cash Report does not state it"]);
    expect(checkIbkrStatementChain([parse(), noPrior])).toEqual(["2024-03-28 -> 2024-03-29: positions cannot be compared, because the later statement's opening quantities are not complete"]);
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

describe("Interactive Brokers text that reaches the shared catalogue", () => {
  const ABC_INFO = "Financial Instrument Information,Data,Stocks,ABC,ABC CORP,111,US0000000001,,NASDAQ,1,COMMON,";
  const instrumentText = (result: ReturnType<typeof parse>) => JSON.stringify(result.transactions.map((tx) => tx.instrument ?? null).concat(result.openPositions.rows.map((row) => row.instrument)));

  it("holds out every row of an instrument whose contract id is not a bounded decimal number, and never writes the text", () => {
    for (const conid of ["U0000001 note", "12-34", "1234567890123"]) {
      const result = parse(replace(ABC_INFO, ABC_INFO.replace(",111,", `,${conid},`)));
      const abcRows = result.heldOut.filter((row) => row.reason.startsWith("The contract id of an instrument in Financial Instrument Information is not a number of at most 12 digits"));
      // Both trades, the dividend, the withholding tax, and the open position.
      expect(abcRows.map((row) => `${row.section} ${row.row}`)).toEqual(["Trades 1", "Trades 3", "Dividends 1", "Withholding Tax 1", "Open Positions 1"]);
      expect(instrumentText(result)).not.toContain(conid);
      expect(result.heldOut.every((row) => !row.reason.includes(conid))).toBe(true);
      expect(result.openPositions.complete).toBe(false);
    }
  });

  it("holds out an instrument whose listing exchange is not an exchange code, and accepts the codes the statement uses", () => {
    const free = parse(replace(ABC_INFO, ABC_INFO.replace(",NASDAQ,", ",Account U0000001 call back,")));
    expect(free.heldOut.map((row) => row.reason)).toContain(
      "The listing exchange of an instrument in Financial Instrument Information is not an exchange code (capital letters and digits); the row is not imported."
    );
    expect(free.transactions.some((tx) => tx.type === TransactionType.BUY)).toBe(false);
    expect(instrumentText(free)).not.toContain("call back");

    for (const code of ["LSEETF", "BVME.ETF", "IBIS2"]) {
      const ok = parse(replace(ABC_INFO, ABC_INFO.replace(",NASDAQ,", `,${code},`)));
      expect(ok.heldOut).toEqual([]);
      expect(ok.transactions.find((tx) => tx.type === TransactionType.BUY)?.instrument?.exchange).toBe(code);
    }
    // No exchange at all is no exchange, not an empty one.
    expect(parse(replace(ABC_INFO, ABC_INFO.replace(",NASDAQ,", ",,"))).transactions.find((tx) => tx.type === TransactionType.BUY)?.instrument?.exchange).toBeUndefined();
  });

  const OPTION_HEADER = "Financial Instrument Information,Header,Asset Category,Symbol,Description,Conid,Underlying,Listing Exch,Multiplier,Expiry,Delivery Month,Type,Strike,Code";
  const optionInfo = (description: string, conid = "222", parts = "ABC,CBOE,100,2024-02-16,2024-02,P,100") =>
    `Financial Instrument Information,Data,Equity and Index Options,ABC   240216P00100000,${description},${conid},${parts},`;
  const optionBuy = [
    ...withUsdEnding("883.875"),
    "Trades,Header,DataDiscriminator,Asset Category,Currency,Symbol,Date/Time,Quantity,T. Price,C. Price,Proceeds,Comm/Fee,Basis,Code",
    'Trades,Data,Order,Equity and Index Options,USD,MY NOTE ACCT U0000001,"2024-01-26, 12:00:00",1,2,2,-200,0,200,O',
    "Mark-to-Market Performance Summary,Data,Equity and Index Options,MY NOTE ACCT U0000001,0,1,0",
    "Open Positions,Data,Summary,Equity and Index Options,USD,MY NOTE ACCT U0000001,1,100",
    OPTION_HEADER
  ];

  it("names an option from its underlying, expiry, strike, and right, never from the statement's description", () => {
    const result = parse([...optionBuy, optionInfo("MY NOTE ACCT U0000001")]);

    expect(result.heldOut).toEqual([]);
    expect(result.problems).toEqual([]);
    const buy = result.transactions.find((tx) => tx.instrument?.assetType === "option")!;
    expect(buy.instrument).toEqual({
      name: "ABC 16FEB24 100 P",
      exchange: "CBOE",
      currency: "USD",
      assetType: "option",
      aliases: [{ source: "ibkr", aliasType: "conid", aliasValue: "222" }]
    });
    expect(instrumentText(result)).not.toContain("MY NOTE");
  });

  it("holds out an option whose parts cannot be read, or that has no contract id", () => {
    const noStrike = parse([...optionBuy, optionInfo("MY NOTE ACCT U0000001", "222", "ABC,CBOE,100,2024-02-16,2024-02,P,")]);
    const badExpiry = parse([...optionBuy, optionInfo("MY NOTE ACCT U0000001", "222", "ABC,CBOE,100,2024-02-30,2024-02,P,100")]);
    const noConid = parse([...optionBuy, optionInfo("MY NOTE ACCT U0000001", "")]);

    for (const result of [noStrike, badExpiry]) {
      expect(result.heldOut.map((row) => `${row.section} ${row.row}`)).toEqual(["Trades 5", "Open Positions 2"]);
      expect(result.heldOut[0].reason).toMatch(/^An option in Financial Instrument Information does not state its underlying ticker, expiry date, strike, and right/);
    }
    expect(noConid.heldOut.map((row) => [`${row.section} ${row.row}`, row.reason])).toEqual([
      ["Trades 5", "An option in Financial Instrument Information has no contract id, so nothing would identify it to a later statement; the row is not imported."],
      ["Open Positions 2", "An option in Financial Instrument Information has no contract id, so nothing would identify it to a later statement; the row is not imported."]
    ]);
    for (const result of [noStrike, badExpiry, noConid]) {
      expect(result.transactions.some((tx) => tx.instrument?.assetType === "option")).toBe(false);
      expect(result.openPositions.complete).toBe(false);
      // The option's prior quantity is known, but it cannot be named: the opening is not complete for the warning.
    }
  });
});

describe("Interactive Brokers trades whose figures do not agree", () => {
  const TRADE_HEADER = "Trades,Header,DataDiscriminator,Asset Category,Currency,Symbol,Date/Time,Quantity,T. Price,C. Price,Proceeds,Comm/Fee,Basis,Code";
  const optionTrade = (cells: string) => [
    ...withUsdEnding("1283.875"),
    TRADE_HEADER,
    `Trades,Data,Order,Equity and Index Options,USD,ABC 16FEB24 100 P,"2024-01-26, 12:00:00",${cells},O`,
    "Open Positions,Data,Summary,Equity and Index Options,USD,ABC 16FEB24 100 P,1,100",
    ...OPTION_INFO
  ];

  it("holds out a purchase whose proceeds put cash into the account, so the self-check fails instead of passing", () => {
    // One contract of 100 at 2 with proceeds of +200: a purchase cannot be paid to the account.
    const result = parse(optionTrade("1,2,2,200,0,-200"));

    expect(result.heldOut.map((row) => row.reason)).toEqual([
      "Trades ABC 16FEB24 100 P 2024-01-26, 12:00:00: the proceeds 200 do not pay for a purchase; the row is not imported."
    ]);
    expect(result.transactions.some((tx) => tx.type === TransactionType.BUY && tx.instrument?.assetType === "option")).toBe(false);
    expect(result.problems).toContain("USD cash: rows give 1083.875, the Cash Report ends with 1283.875 (difference -200)");
    expect(result.problems).toContain("ABC 16FEB24 100 P: trades give 0, Open Positions has 100");
  });

  it("holds out a sale that pays out, proceeds that are not quantity times price, and a commission that pays the account", () => {
    const reasons = (cells: string) => parse(optionTrade(cells)).heldOut.map((row) => row.reason.replace(/^Trades ABC 16FEB24 100 P 2024-01-26, 12:00:00: /, ""));

    expect(reasons("-1,2,2,-200,0,200")).toEqual(["the proceeds -200 are not received for a sale; the row is not imported."]);
    expect(reasons("1,2,2,-20,0,20")).toEqual(["the proceeds -20 are not the quantity times the price (-200); the row is not imported."]);
    expect(reasons("1,2,2,-200,1,199")).toEqual(["the commission 1 pays the account, so it cannot be recorded as a fee; the row is not imported."]);
    // Within the rounding of the printed price (half of 0.001 on 100 shares) and a cent: 0.06 either way of 200.1.
    expect(reasons("1,2.001,2,-200.1,0,200")).toEqual([]);
    expect(reasons("1,2.001,2,-200.16,0,200")).toEqual([]);
    expect(reasons("1,2.001,2,-200.17,0,200")).toEqual(["the proceeds -200.17 are not the quantity times the price (-200.1); the row is not imported."]);
  });

  it("holds out a trade with a missing quantity, price, proceeds, or commission instead of reading it as zero", () => {
    const reasons = (cells: string) => parse(optionTrade(cells)).heldOut.map((row) => row.reason.replace(/^Trades ABC 16FEB24 100 P 2024-01-26, 12:00:00: /, ""));

    expect(reasons(",2,2,-200,0,200")).toEqual(["the Quantity cell is empty; the row is not imported."]);
    expect(reasons("1,,2,-200,0,200")).toEqual(["the T. Price cell is empty; the row is not imported."]);
    expect(reasons("1,2,2,--,0,200")).toEqual(["the Proceeds cell is empty; the row is not imported."]);
    expect(reasons("1,2,2,-200,,200")).toEqual(["the Comm/Fee cell is empty; the row is not imported."]);
    expect(reasons("0,2,2,0,0,0")).toEqual(["the quantity is zero; the row is not imported."]);
  });

  it("holds out a currency conversion whose proceeds have the quantity's sign", () => {
    const result = parse(replace('Trades,Data,Order,Forex,USD,GBP.USD,"2024-01-04, 10:00:00","-1,000",1.25,,1250,-2,,', 'Trades,Data,Order,Forex,USD,GBP.USD,"2024-01-04, 10:00:00","-1,000",1.25,,-1250,-2,,'));

    expect(result.heldOut.map((row) => row.reason)).toEqual(["Trades GBP.USD 2024-01-04, 10:00:00: the proceeds -1250 are not received for a sale; the row is not imported."]);
    expect(result.transactions.some((tx) => tx.type === TransactionType.FX)).toBe(false);
  });

  it("imports a currency conversion of no quantity whose proceeds are under a cent, and holds out one with more", () => {
    const FX = 'Trades,Data,Order,Forex,USD,GBP.USD,"2024-01-04, 10:00:00","-1,000",1.25,,1250,-2,,';
    const after = (rows: string[]) => LINES.flatMap((line) => (line === FX ? [line, ...rows] : [line]));

    // The broker's rounding residue: nothing of the first currency, a billionth of the second, either sign.
    const residue = parse(
      after([
        'Trades,Data,Order,Forex,USD,GBP.USD,"2024-01-05, 17:00:00",0,1.2586,,-0.000000001,0,,',
        'Trades,Data,Order,Forex,USD,GBP.USD,"2024-01-05, 17:00:00",0,1.2586,,0.000000001,0,,'
      ])
    );
    expect(residue.heldOut).toEqual([]);
    expect(residue.problems).toEqual([]);
    const legs = residue.transactions.filter((tx) => tx.type === TransactionType.FX && tx.externalId?.includes("2024-01-05"));
    expect(legs.map((tx) => [tx.externalId, tx.currency, tx.amount])).toEqual([
      ["ibkr:U0000001:fx:GBP.USD:2024-01-05T17:00:00:0:1.2586:GBP", "GBP", "0"],
      ["ibkr:U0000001:fx:GBP.USD:2024-01-05T17:00:00:0:1.2586:USD", "USD", "-0.000000001"],
      ["ibkr:U0000001:fx:GBP.USD:2024-01-05T17:00:00:0:1.2586:GBP#2", "GBP", "0"],
      ["ibkr:U0000001:fx:GBP.USD:2024-01-05T17:00:00:0:1.2586:USD#2", "USD", "0.000000001"]
    ]);

    // A cent or more for nothing, or no price, is not a residue.
    const reasons = (cells: string) => parse(after([`Trades,Data,Order,Forex,USD,GBP.USD,"2024-01-05, 17:00:00",${cells},0,,`])).heldOut.map((row) => row.reason);
    expect(reasons("0,1.2586,,0.01")).toEqual(["Trades GBP.USD 2024-01-05, 17:00:00: the quantity is zero; the row is not imported."]);
    expect(reasons("0,1.2586,,-5")).toEqual(["Trades GBP.USD 2024-01-05, 17:00:00: the quantity is zero; the row is not imported."]);
    expect(reasons("0,0,,0.000000001")).toEqual(["Trades GBP.USD 2024-01-05, 17:00:00: the quantity is zero; the row is not imported."]);
  });

  it("holds out transaction fees with a refund among them, so a trade's fee is never negative", () => {
    // A -5 tax and a +4 refund net to -1, inside a -2 commission: the tax alone exceeds the fee.
    const result = parse([
      ...LINES,
      "Transaction Fees,Header,Asset Category,Currency,Date/Time,Symbol,Description,Quantity,Trade Price,Amount,Code",
      'Transaction Fees,Data,Stocks,USD,"2024-03-11, 09:30:00",ABC,Stamp Tax,-3,110,-5,',
      'Transaction Fees,Data,Stocks,USD,"2024-03-11, 09:30:00",ABC,Exchange Fee Rebate,-3,110,4,'
    ]);

    const sell = result.transactions.find((tx) => tx.type === TransactionType.SELL)!;
    expect(sell).toMatchObject({ amount: "328.5", fees: "1.5", taxes: "0" });
    expect(result.heldOut.map((row) => row.reason)).toEqual([
      "The fees exceed the trade's commission (or are refunds), so they cannot be inside it. The trade's commission is imported as a whole.",
      "The fees exceed the trade's commission (or are refunds), so they cannot be inside it. The trade's commission is imported as a whole."
    ]);
  });
});

describe("Interactive Brokers numbers and dates", () => {
  const DEPOSIT = "Deposits & Withdrawals,Data,GBP,2024-01-03,Electronic Fund Transfer,5000";
  const reasons = (lines: string[]) => parse(lines).heldOut.map((row) => row.reason);

  it("reads thousands separators only between groups of three digits", () => {
    expect(reasons(replace(DEPOSIT, 'Deposits & Withdrawals,Data,GBP,2024-01-03,Electronic Fund Transfer,"5,000"'))).toEqual([]);
    expect(reasons(replace(DEPOSIT, 'Deposits & Withdrawals,Data,GBP,2024-01-03,Electronic Fund Transfer,"5,000.25"')).length).toBe(0);
    for (const text of ["5,0", "50,00", "5,,000", ",5000", "5000,"]) {
      expect(reasons(replace(DEPOSIT, `Deposits & Withdrawals,Data,GBP,2024-01-03,Electronic Fund Transfer,"${text}"`))).toEqual([
        `Deposits & Withdrawals 2024-01-03: "${text}" is not a number; the row is not imported.`
      ]);
    }
  });

  it("refuses a date the calendar does not have, and a time the clock does not show", () => {
    expect(reasons(replace(DEPOSIT, "Deposits & Withdrawals,Data,GBP,2024-02-30,Electronic Fund Transfer,5000"))).toEqual([
      'Deposits & Withdrawals 2024-02-30: "2024-02-30" is not a YYYY-MM-DD date; the row is not imported.'
    ]);
    const trade = 'Trades,Data,Order,Stocks,USD,ABC,"2024-01-04, 10:05:00",5,100,101,-500,-1,501,O';
    for (const stamp of ["2024-02-30, 10:05:00", "2024-01-04, 24:00:00", "2024-01-04, 10:60:00"]) {
      expect(reasons(replace(trade, trade.replace("2024-01-04, 10:05:00", stamp)))).toEqual([`Trades: "${stamp}" is not a date and time; the row is not imported.`]);
    }
    // 02:30 did not happen in New York on 2024-03-10, and 01:30 happened twice on 2024-11-03.
    expect(reasons(replace(trade, trade.replace("2024-01-04, 10:05:00", "2024-03-10, 02:30:00")))).toEqual([
      "Trades ABC 2024-03-10, 02:30:00: 2024-03-10 02:30:00 is not one moment in America/New_York (the clocks skipped it or showed it twice); the row is not imported."
    ]);
    expect(reasons(replace(trade, trade.replace("2024-01-04, 10:05:00", "2024-11-03, 01:30:00")))).toEqual([
      "Trades ABC 2024-11-03, 01:30:00: 2024-11-03 01:30:00 is not one moment in America/New_York (the clocks skipped it or showed it twice); the row is not imported."
    ]);
    expect(() => parse(replace('Statement,Data,Period,"January 2, 2024 - March 28, 2024"', 'Statement,Data,Period,"January 2, 2024 - February 30, 2024"'))).toThrow(
      'Statement period: "February 30, 2024" is not a date'
    );
  });
});

describe("Interactive Brokers evidence is complete only when the statement states it", () => {
  it("does not store positions as complete when a position row has the wrong number of cells", () => {
    const result = parse(replace("Open Positions,Data,Summary,Stocks,USD,ABC,12,1", "Open Positions,Data,Summary,Stocks,USD,ABC,12,1,extra"));

    expect(result.heldOut.map((row) => `${row.section} ${row.row}`)).toEqual(["Open Positions 1"]);
    expect(result.openPositions).toMatchObject({ complete: false, note: "A position row could not be read, so the position list is not stored as complete evidence." });
    expect(result.problems).toContain("1 row of Open Positions could not be read, so the figures it states are not complete");
  });

  it("does not store positions as complete when the statement has no Open Positions section", () => {
    const result = parse(LINES.filter((line) => !line.startsWith("Open Positions")).map((line) => line.replace("Stocks,ABC,10,12,--", "Stocks,ABC,0,0,--")).filter((line) => !line.startsWith("Trades,Data,Order,Stocks") && !line.startsWith("Trades,Data,Trade,")));

    expect(result.openPositions).toMatchObject({ complete: false, note: "The statement has no Open Positions section, so it states no positions to store as evidence." });
  });

  it("never reads absent starting or ending cash as zero", () => {
    const noEnding = parse(LINES.filter((line) => line !== "Cash Report,Data,Ending Cash,USD,1083.875,1083.875,0"));
    expect(noEnding.problems).toContain("USD: the Cash Report does not state its Ending Cash, so the cash cannot be checked");
    expect(noEnding.endingCash).toBeNull();
    expect(noEnding.endingCashNote).toBe("The Cash Report does not state every currency's ending cash in a row that could be read, so no cash is stored as evidence.");
    expect(noEnding.cash.find((line) => line.currency === "USD")).toMatchObject({ stated: false });

    const noStarting = parse(LINES.filter((line) => line !== "Cash Report,Data,Starting Cash,USD,0,0,0"));
    expect(noStarting.problems).toContain("USD: the Cash Report does not state its Starting Cash, so the cash cannot be checked");
    expect(noStarting.openingCash).toEqual({ lines: [{ currency: "GBP", balance: expect.anything() }], complete: false });

    const blank = parse(replace("Cash Report,Data,Ending Cash,GBP,4895.63,4895.63,0", "Cash Report,Data,Ending Cash,GBP,--,--,0"));
    expect(blank.heldOut.map((row) => row.reason)).toEqual(["Cash Report GBP Ending Cash: the Total cell is empty; the row is not imported."]);
    expect(blank.problems).toContain("1 row of Cash Report could not be read, so the figures it states are not complete");
    expect(blank.endingCash).toBeNull();

    const wide = parse(replace("Cash Report,Data,Ending Cash,GBP,4895.63,4895.63,0", "Cash Report,Data,Ending Cash,GBP,4895.63,4895.63,0,1"));
    expect(wide.endingCash).toBeNull();
    expect(wide.problems).toContain("GBP: the Cash Report does not state its Ending Cash, so the cash cannot be checked");
  });

  it("states the opening positions as complete only when the Mark-to-Market section is there and read whole", () => {
    expect(parse().openingComplete).toBe(true);
    expect(parse(LINES.filter((line) => !line.startsWith("Mark-to-Market"))).openingComplete).toBe(false);
    expect(parse(replace("Mark-to-Market Performance Summary,Data,Stocks,ABC,10,12,--", "Mark-to-Market Performance Summary,Data,Stocks,ABC,,12,--")).openingComplete).toBe(false);
    expect(parse(replace("Mark-to-Market Performance Summary,Data,Stocks,ABC,10,12,--", "Mark-to-Market Performance Summary,Data,Stocks,ABC,10,12,--,x")).openingComplete).toBe(false);
    // A bond the statement opens with is part of the opening this parser does not read.
    expect(parse([...LINES, "Mark-to-Market Performance Summary,Data,Bonds,XS0000000009,5,5,100"]).openingComplete).toBe(false);
  });
});

describe("Interactive Brokers trade identities", () => {
  it("are the same whatever order the statement lists two same-time executions in", () => {
    const first = 'Trades,Data,Order,Stocks,USD,ABC,"2024-01-04, 10:05:00",5,100,101,-500,-1,501,O';
    const second = 'Trades,Data,Order,Stocks,USD,ABC,"2024-01-04, 10:05:00",5,100,101,-500,-2,502,O';
    const withSecond = (order: string[]) => {
      const lines = LINES.filter((line) => line !== first && !line.startsWith("Trades,Data,Trade,"))
        .map((line) => line.replace("Ending Cash,USD,1083.875,1083.875", "Ending Cash,USD,581.875,581.875").replace("Summary,Stocks,USD,ABC,12,1", "Summary,Stocks,USD,ABC,17,1"));
      lines.splice(lines.indexOf('Trades,Data,Order,Stocks,USD,ABC,"2024-03-11, 09:30:00",-3,110,109,330,-1.5,-300.6,C'), 0, ...order);
      return parse(lines);
    };
    const byFees = (result: ReturnType<typeof parse>) => new Map(result.transactions.filter((tx) => tx.type === TransactionType.BUY).map((tx) => [tx.fees, tx.externalId]));
    const forward = withSecond([first, second]);
    const reversed = withSecond([second, first]);

    expect(forward.problems).toEqual([]);
    expect(byFees(forward)).toEqual(byFees(reversed));
    // Numbered by proceeds and commission: -500|-1 before -500|-2.
    expect(byFees(forward).get("1")).toBe("ibkr:U0000001:trade:111:2024-01-04T10:05:00:5:100");
    expect(byFees(forward).get("2")).toBe("ibkr:U0000001:trade:111:2024-01-04T10:05:00:5:100#2");
  });

  it("are the same for a fund order dated only by its day and one at midnight, and whatever the zone", () => {
    const FUND = [
      ...withUsdEnding("-1116.125"),
      "Trades,Header,DataDiscriminator,Asset Category,Currency,Symbol,Trade Date,Quantity,T. Price,C. Price,Proceeds,Comm/Fee,Basis,Code",
      "Trades,Data,Order,Mutual Funds,USD,FUNDX,2024-02-06,20.5,107.3170732,107.32,-2200,0,2200,O",
      "Open Positions,Data,Summary,Mutual Funds,USD,FUNDX,20.5,1",
      ...FUND_INFO
    ];
    const timed = FUND.map((line) =>
      line
        .replace("Symbol,Trade Date,Quantity", "Symbol,Date/Time,Quantity")
        .replace("FUNDX,2024-02-06,20.5", 'FUNDX,"2024-02-06, 00:00:00",20.5')
    );
    const idOf = (result: ReturnType<typeof parse>) => result.transactions.find((tx) => tx.instrument?.assetType === "fund")?.externalId;

    expect(idOf(parse(FUND))).toBe("ibkr:U0000001:trade:333:2024-02-06T00:00:00:20.5:107.3170732");
    expect(idOf(parse(timed))).toBe(idOf(parse(FUND)));
    expect(idOf(parse(FUND, { timeZone: "Europe/London" }))).toBe(idOf(parse(FUND)));
  });

  it("name the contract a trade was in, even when the statement also covers a later identifier change", () => {
    const before = parse();
    const changed = parse([
      ...replace(
        "Financial Instrument Information,Data,Stocks,ABC,ABC CORP,111,US0000000001,,NASDAQ,1,COMMON,",
        "Financial Instrument Information,Data,Stocks,20240312ABC,ABC CORP,111,US0000000001,,NASDAQ,1,COMMON,"
      ),
      "Financial Instrument Information,Data,Stocks,ABC,ABC CORP LTD,999,BM0000000009,,NASDAQ,1,COMMON,",
      "Corporate Actions,Header,Asset Category,Currency,Report Date,Date/Time,Description,Quantity,Proceeds,Value,Realized P/L,Code",
      'Corporate Actions,Data,Stocks,USD,2024-03-13,"2024-03-12, 20:25:00","ABC(US0000000001) CUSIP/ISIN Change to (BM0000000009) (20240312ABC, ABC CORP, US0000000001)",-12,0,0,0,',
      'Corporate Actions,Data,Stocks,USD,2024-03-13,"2024-03-12, 20:25:00","ABC(US0000000001) CUSIP/ISIN Change to (BM0000000009) (ABC, ABC CORP LTD, BM0000000009)",12,0,0,0,'
    ]);
    const ids = (result: ReturnType<typeof parse>) => result.transactions.filter((tx) => tx.quantity).map((tx) => tx.externalId);

    expect(changed.heldOut).toEqual([]);
    expect(changed.identifierChanges).toEqual([{ from: "111", to: "999" }]);
    // Both trades happened before the change, under contract 111, as the earlier statement says.
    expect(ids(changed)).toEqual(ids(before));
  });
});

describe("Interactive Brokers instruments without a contract id", () => {
  const ABC_INFO = "Financial Instrument Information,Data,Stocks,ABC,ABC CORP,111,US0000000001,,NASDAQ,1,COMMON,";
  const NO_CONID = "An instrument in Financial Instrument Information has no contract id, so its rows would take another identity in a statement that states one; the row is not imported.";

  it("holds out every row of a stock whose contract id is blank, so a later statement stating it cannot add the trade again", () => {
    const blank = parse(replace(ABC_INFO, ABC_INFO.replace(",111,", ",,")));

    expect(blank.heldOut.map((row) => [`${row.section} ${row.row}`, row.reason])).toEqual([
      ["Trades 1", NO_CONID],
      ["Trades 3", NO_CONID],
      ["Dividends 1", NO_CONID],
      ["Withholding Tax 1", NO_CONID],
      ["Open Positions 1", NO_CONID]
    ]);
    expect(blank.transactions.some((tx) => tx.instrument?.symbol === "ABC")).toBe(false);
    expect(blank.transactions.some((tx) => tx.externalId?.includes("?ABC"))).toBe(false);
    expect(blank.openPositions.complete).toBe(false);
    // The statement that states the contract id imports the trade under its one identity.
    expect(parse().transactions.find((tx) => tx.type === TransactionType.BUY)?.externalId).toBe("ibkr:U0000001:trade:111:2024-01-04T10:05:00:5:100");
  });

  it("holds out every row of a fund whose contract id is blank", () => {
    const fund = [
      ...withUsdEnding("-1116.125"),
      "Trades,Header,DataDiscriminator,Asset Category,Currency,Symbol,Trade Date,Quantity,T. Price,C. Price,Proceeds,Comm/Fee,Basis,Code",
      "Trades,Data,Order,Mutual Funds,USD,FUNDX,2024-02-06,20.5,107.3170732,107.32,-2200,0,2200,O",
      "Open Positions,Data,Summary,Mutual Funds,USD,FUNDX,20.5,1",
      ...FUND_INFO.map((line) => line.replace(",333,", ",,"))
    ];
    const result = parse(fund);

    expect(result.heldOut.filter((row) => row.reason === NO_CONID).map((row) => `${row.section} ${row.row}`)).toEqual(["Trades 5", "Open Positions 2"]);
    expect(result.transactions.some((tx) => tx.instrument?.assetType === "fund")).toBe(false);
  });

  it("holds out the rows of a stock Financial Instrument Information does not describe, and still reports it", () => {
    const result = parse(LINES.filter((line) => line !== ABC_INFO));

    expect(result.heldOut.map((row) => `${row.section} ${row.row}`)).toEqual(["Trades 1", "Trades 3", "Dividends 1", "Withholding Tax 1", "Open Positions 1"]);
    expect(result.heldOut[0].reason).toBe(
      "ABC is not described in Financial Instrument Information, so it has no contract id to identify its rows to a later statement; the row is not imported."
    );
    expect(result.transactions.some((tx) => tx.type === TransactionType.BUY || tx.type === TransactionType.SELL)).toBe(false);
    expect(result.problems).toContain("symbol ABC is missing from Financial Instrument Information");
  });

  it("holds out a dividend and its tax whose payer is not in Financial Instrument Information instead of writing income from no instrument", () => {
    const result = parse(LINES.filter((line) => line !== ABC_INFO));

    expect(result.heldOut.filter((row) => row.section === "Dividends" || row.section === "Withholding Tax").map((row) => row.reason)).toEqual([
      "The paying instrument (ABC, ISIN US0000000001) is not described in Financial Instrument Information, so the income cannot be given to a holding; download the statement again with that section included; the row is not imported.",
      "The paying instrument (ABC, ISIN US0000000001) is not described in Financial Instrument Information, so the income cannot be given to a holding; download the statement again with that section included; the row is not imported."
    ]);
    expect(result.transactions.filter((tx) => tx.description?.includes("Cash Dividend"))).toEqual([]);
  });

  it("finds a dividend's payer by its ticker when Financial Instrument Information gives a CUSIP or no Security ID", () => {
    for (const securityId of ["000000AB1", ""]) {
      const result = parse(replace(ABC_INFO, ABC_INFO.replace(",US0000000001,", `,${securityId},`)));
      expect(result.heldOut).toEqual([]);
      const income = result.transactions.filter((tx) => tx.description?.includes("Cash Dividend"));
      expect(income.map((tx) => [tx.type, tx.instrument?.symbol])).toEqual([
        [TransactionType.DIVIDEND, "ABC"],
        [TransactionType.TAX, "ABC"]
      ]);
      // The row's identity is as before: it never names the instrument.
      expect(income.map((tx) => tx.externalId)).toEqual(parse().transactions.filter((tx) => tx.description?.includes("Cash Dividend")).map((tx) => tx.externalId));
    }
    // A ticker described with another ISIN is another security: the row is held out.
    const other = parse(replace(ABC_INFO, ABC_INFO.replace(",US0000000001,", ",US00000QRS05,")));
    expect(other.heldOut.map((row) => `${row.section} ${row.row}`)).toEqual(["Dividends 1", "Withholding Tax 1"]);
  });

  it("finds a dividend's payer by a Security ID written in lower case, never by a ticker another contract shares (review finding 4)", () => {
    const income = (result: ReturnType<typeof parse>) => result.transactions.filter((tx) => tx.description?.includes("Cash Dividend"));
    const conidsOf = (tx: { instrument?: { aliases?: Array<{ aliasValue: string }> } }) => tx.instrument?.aliases?.map((alias) => alias.aliasValue);
    // The statement with a payer ISIN whose check digit agrees (US00000QRS05).
    const valid = LINES.map((line) => line.replaceAll("US0000000001", "US00000QRS05"));
    const VALID_INFO = ABC_INFO.replace(",US0000000001,", ",US00000QRS05,");
    // The payer's Security ID in lower case, and another contract under the same ticker with none.
    const OTHER = "Financial Instrument Information,Data,Stocks,ABC,ABC OTHER LISTING,112,,,LSE,1,COMMON,";
    const withInfo = (info: string) => [...valid.map((line) => (line === VALID_INFO ? info : line)), OTHER];
    const lower = parse(withInfo(ABC_INFO.replace(",US0000000001,", ",us00000qrs05,")));
    expect(income(lower).map((tx) => [tx.type, conidsOf(tx)])).toEqual([
      [TransactionType.DIVIDEND, ["111"]],
      [TransactionType.TAX, ["111"]]
    ]);
    expect(income(lower).map((tx) => tx.externalId)).toEqual(income(parse(valid)).map((tx) => tx.externalId));

    // A ticker two contracts carry, neither stating the dividend's ISIN: which paid cannot be told.
    const shared = parse(withInfo(ABC_INFO.replace(",US0000000001,", ",US00000ABC09,")));
    expect(income(shared)).toEqual([]);
    expect(shared.heldOut.filter((row) => row.section === "Dividends" || row.section === "Withholding Tax").map((row) => row.reason)).toEqual([
      "Financial Instrument Information lists more than one instrument as ABC and none with ISIN US00000QRS05, so which one paid cannot be told; the row is not imported.",
      "Financial Instrument Information lists more than one instrument as ABC and none with ISIN US00000QRS05, so which one paid cannot be told; the row is not imported."
    ]);
  });

  it("holds out a dividend whose description names no instrument", () => {
    const result = parse(
      replace(
        "Dividends,Data,USD,2024-02-15,ABC(US0000000001) Cash Dividend USD 0.50 per Share (Ordinary Dividend),7.5",
        "Dividends,Data,USD,2024-02-15,Cash Dividend USD 0.50 per Share (Ordinary Dividend),7.5"
      )
    );

    expect(result.heldOut.map((row) => `${row.section} ${row.row}`)).toEqual(["Dividends 1"]);
    expect(result.heldOut[0].reason).toContain("does not name the paying instrument by ticker and ISIN");
    expect(result.transactions.filter((tx) => tx.type === TransactionType.DIVIDEND)).toEqual([]);
    // The tax row's payer is found and it is written with its instrument.
    expect(result.transactions.find((tx) => tx.type === TransactionType.TAX)?.instrument?.symbol).toBe("ABC");
  });
});

describe("Interactive Brokers evidence and self-check when rows cannot be read", () => {
  it("does not store cash as complete when a Cash Report row's currency cannot be read", () => {
    const result = parse(replace("Cash Report,Data,Ending Cash,USD,1083.875,1083.875,0", "Cash Report,Data,Ending Cash,US$,1083.875,1083.875,0"));

    expect(result.heldOut.map((row) => [`${row.section} ${row.row}`, row.reason])).toEqual([
      ["Cash Report 8", 'Cash Report Ending Cash: "US$" is not a currency code; the row is not imported.']
    ]);
    expect(result.endingCash).toBeNull();
    expect(result.problems).toContain("1 row of Cash Report could not be read, so the figures it states are not complete");
    // The base-currency summary is known and restates the blocks: it is not a row that could not be read.
    expect(parse().heldOut).toEqual([]);
    expect(parse().endingCash).not.toBeNull();
  });

  it("does not store positions as complete when an Open Positions row is of a kind not known, and notes the lots", () => {
    const unknown = parse([...LINES, "Open Positions,Data,Pending,Stocks,USD,ABC,5,1"]);
    expect(unknown.heldOut.map((row) => [`${row.section} ${row.row}`, row.reason])).toEqual([
      ["Open Positions 2", 'Open Positions rows of kind "Pending" are not understood by this importer; the row is not imported.']
    ]);
    expect(unknown.openPositions).toMatchObject({ complete: false, note: "A position row could not be read, so the position list is not stored as complete evidence." });
    expect(unknown.problems).toContain("1 row of Open Positions could not be read, so the figures it states are not complete");

    const lots = parse([...LINES, "Open Positions,Data,Lot,Stocks,USD,ABC,12,1"]);
    expect(lots.heldOut).toEqual([]);
    expect(lots.openPositions.complete).toBe(true);
    expect(lots.ignored["Open Positions Lot rows (detail of a Summary row)"]).toBe(1);
  });

  it("does not store positions as complete when a lot's instrument has no Summary row", () => {
    const orphan = parse([...LINES, "Open Positions,Data,Lot,Stocks,USD,XYZ,4,1"]);
    expect(orphan.heldOut).toEqual([]);
    expect(orphan.openPositions).toMatchObject({
      complete: false,
      note: "Open Positions lists lots of XYZ without a Summary row of the position that could be read, so the position list is not stored as complete evidence; download the statement again with Open Positions in full."
    });
    // A lot of the same symbol in another category is another instrument.
    expect(parse([...LINES, "Open Positions,Data,Lot,Options,USD,ABC,4,1"]).openPositions.complete).toBe(false);
  });

  it("reports that the self-check could not be made when the statement states no cash and no positions", () => {
    const empty = parse([
      "Statement,Header,Field Name,Field Value",
      "Statement,Data,Title,Activity Statement",
      'Statement,Data,Period,"January 2, 2024 - March 28, 2024"',
      "Account Information,Header,Field Name,Field Value",
      "Account Information,Data,Account,U0000001",
      "Account Information,Data,Base Currency,GBP"
    ]);

    expect(empty.problems).toEqual([NOTHING_TO_CHECK]);
    expect(empty.check([]).otherProblems).toEqual([NOTHING_TO_CHECK]);
    expect(parse().problems).toEqual([]);
  });

  it("holds out a currency conversion whose commission is not stated in a column that names its currency", () => {
    const fx = 'Trades,Data,Order,Forex,USD,GBP.USD,"2024-01-04, 10:00:00","-1,000",1.25,,1250,-2,,';
    const fxHeader = "Trades,Header,DataDiscriminator,Asset Category,Currency,Symbol,Date/Time,Quantity,T. Price,,Proceeds,Comm in GBP,,Code";
    const reason = 'Trades GBP.USD 2024-01-04, 10:00:00: the conversion\'s commission is not stated in one "Comm in" column that names its currency; the row is not imported.';

    // A Comm/Fee cell names no currency: the commission would otherwise be read as zero.
    const commFee = parse(replace(fxHeader, fxHeader.replace("Comm in GBP", "Comm/Fee")));
    expect(commFee.heldOut.map((row) => row.reason)).toEqual([reason]);
    expect(commFee.transactions.some((tx) => tx.type === TransactionType.FX)).toBe(false);

    const none = parse(replace(fxHeader, fxHeader.replace("Comm in GBP", "Note")));
    expect(none.heldOut.map((row) => row.reason)).toEqual([reason]);

    expect(parse().transactions.filter((tx) => tx.type === TransactionType.FEE && tx.description?.startsWith("Commission on currency")).map((tx) => tx.amount)).toEqual(["-2"]);
    expect(LINES).toContain(fx);
  });
});

describe("Interactive Brokers identity numbering", () => {
  it("numbers repeated identities by rank, then file order, whatever order the rows come in", () => {
    const entries = [
      { key: "a", rank: "2", order: 0 },
      { key: "b", rank: "", order: 1 },
      { key: "a", rank: "1", order: 2 },
      { key: "a", rank: "1", order: 3 }
    ];
    expect(numberRepeated(entries)).toEqual(["a#3", "b", "a", "a#2"]);
  });

  it("numbers a long run of one identity in linear time", () => {
    // Copying the group for every entry made this quadratic: hours at this size. Appending takes well under a second.
    const count = 300_000;
    const entries = Array.from({ length: count }, (_, order) => ({ key: "cash:GBP:2024-01-03:1:abc", rank: "", order }));
    const started = performance.now();
    const ids = numberRepeated(entries);
    const elapsed = performance.now() - started;

    expect(ids[0]).toBe("cash:GBP:2024-01-03:1:abc");
    expect(ids[count - 1]).toBe(`cash:GBP:2024-01-03:1:abc#${count}`);
    expect(new Set(ids).size).toBe(count);
    expect(elapsed).toBeLessThan(15_000);
  }, 60_000);

  it("gives every row of a statement with many identical rows its own id", () => {
    const count = 2_000;
    const deposit = "Deposits & Withdrawals,Data,GBP,2024-01-03,Electronic Fund Transfer,1";
    const result = parse([
      "Statement,Header,Field Name,Field Value",
      "Statement,Data,Title,Activity Statement",
      'Statement,Data,Period,"January 2, 2024 - March 28, 2024"',
      "Account Information,Header,Field Name,Field Value",
      "Account Information,Data,Account,U0000001",
      "Account Information,Data,Base Currency,GBP",
      "Deposits & Withdrawals,Header,Currency,Settle Date,Description,Amount",
      ...Array.from({ length: count }, () => deposit)
    ]);
    const ids = result.transactions.map((tx) => tx.externalId!);
    expect(new Set(ids).size).toBe(count);
    expect(ids[0]).toMatch(/^ibkr:U0000001:cash:GBP:2024-01-03:1:[0-9a-f]{10}$/);
    expect(ids[count - 1]).toBe(`${ids[0]}#${count}`);
  });
});
