import { describe, expect, it } from "vitest";
import { TransactionSource, TransactionType } from "@prisma/client";
import { Decimal } from "@/lib/decimal";
import { checkSnowballExport, parseSnowballExport, snowballProfileSchema } from "@/lib/import/snowball";
import { computeLedgerHoldings, type LedgerTransactionInput } from "@/lib/ledger/holdings";

const HEADER = "Event,Date,Symbol,Price,Quantity,Currency,FeeTax,Exchange,FeeCurrency,DoNotAdjustCash,Note";
const account = { institutionSlug: "schwab", durableKey: "brokerage", name: "Schwab", currency: "USD" };

function csv(...rows: string[]) {
  return [HEADER, ...rows].join("\n");
}

function parse(...rows: string[]) {
  return parseSnowballExport(csv(...rows), { account, instruments: { MSFT: { figi: "BBG000BPHFS9" } } });
}

function summary(result: ReturnType<typeof parse>) {
  return result.transactions.map((tx) => [tx.type, tx.amount, tx.tradeDate.toISOString()]);
}

describe("Snowball exports for accounts without a cash record", () => {
  it("records a purchase as a deposit of its cost followed by the buy", () => {
    const result = parse('"BUY","2023-06-02 00:00:00","MSFT","335.22941176","17","USD","0","NASDAQ","","False","Buy_MICROSOFT CORP"');

    expect(summary(result)).toEqual([
      [TransactionType.DEPOSIT, "5698.9", "2023-06-02T12:00:00.000Z"],
      [TransactionType.BUY, "-5698.9", "2023-06-02T12:00:01.000Z"]
    ]);
    const buy = result.transactions[1];
    expect(buy.source).toBe(TransactionSource.CSV);
    expect(buy.quantity).toBe("17");
    expect(buy.price).toBe("335.22941176");
    expect(buy.description).toBe("Buy_MICROSOFT CORP");
    expect(buy.instrument).toEqual({ symbol: "MSFT", exchange: "NASDAQ", figi: "BBG000BPHFS9", name: undefined, currency: "USD" });
    expect(result.transactions[0].instrument).toBeUndefined();
  });

  it("records a sale as the sell followed by a withdrawal of the proceeds after fees", () => {
    const result = parse(
      '"BUY","2022-04-14 00:00:00","TWTR","46.08","80","USD","0","NYSE","","False",""',
      '"SELL","2022-09-08 00:00:00","TWTR","41.95","80","USD","0.08","NYSE","","False",""'
    );

    expect(summary(result).slice(2)).toEqual([
      [TransactionType.SELL, "3355.92", "2022-09-08T12:00:01.000Z"],
      [TransactionType.WITHDRAWAL, "-3355.92", "2022-09-08T12:00:02.000Z"]
    ]);
    expect(result.transactions[2].fees).toBe("0.08");
    expect(result.positions).toEqual([{ symbol: "TWTR", instrument: expect.objectContaining({ symbol: "TWTR", exchange: "NYSE" }), quantity: expect.anything() }]);
    expect(result.positions[0].quantity.isZero()).toBe(true);
  });

  it("records a dividend net of withholding and withdraws it", () => {
    const result = parse(
      '"BUY","2024-03-25 00:00:00","GOOG","151.77","9.541","USD","0","NASDAQ","","False","Manual"',
      '"DIVIDEND","2024-06-17 00:00:00","GOOG","0","25.02","USD","3.75","NASDAQ","","False","DIVIDEND"'
    );

    const [dividend, withdrawal] = result.transactions.slice(2);
    expect(dividend.type).toBe(TransactionType.DIVIDEND);
    expect(dividend.amount).toBe("21.27");
    expect(dividend.taxes).toBe("3.75");
    expect(dividend.instrument?.symbol).toBe("GOOG");
    expect(withdrawal.type).toBe(TransactionType.WITHDRAWAL);
    expect(withdrawal.amount).toBe("-21.27");
  });

  it("holds out a dividend on an instrument the file never recorded buying", () => {
    const result = parse(
      '"DIVIDEND","2021-12-28 00:00:00","VOO","0","130.66","USD","0","NYSEARCA","","False",""',
      '"BUY","2023-05-03 00:00:00","AAPL","165.1","30","USD","0","NASDAQ","","False",""',
      '"SELL","2025-09-05 00:00:00","AAPL","240","30","USD","0","NASDAQ","","False",""',
      '"DIVIDEND","2025-11-13 00:00:00","AAPL","0","7.8","USD","0","NASDAQ","","False",""'
    );

    expect(result.heldOut).toEqual([
      { line: 2, event: "DIVIDEND", date: "2021-12-28", symbol: "VOO", reason: "DIVIDEND_WITHOUT_HOLDING", amount: "130.66", currency: "USD" }
    ]);
    // A dividend paid after the holding was sold is still that holding's income.
    expect(result.transactions.filter((tx) => tx.type === TransactionType.DIVIDEND)).toHaveLength(1);
  });

  it("keeps such a dividend when the profile says to, without changing any other row", () => {
    const rows = [
      '"DIVIDEND","2021-03-30 00:00:00","SYNA","0","41.20","USD","0","NYSEARCA","","False",""',
      '"DIVIDEND","2023-04-12 00:00:00","SYNB","0","12.34","USD","0","NASDAQ","","False",""',
      '"BUY","2023-04-12 00:00:00","SYNC","50.5","20","USD","0","NASDAQ","","False",""',
      '"DIVIDEND","2025-10-20 00:00:00","SYNC","0","3.3","USD","0","NASDAQ","","False",""'
    ];
    const held = parse(...rows);
    const kept = parseSnowballExport(csv(...rows), { account, keepDividendsWithoutHolding: true });

    expect(held.heldOut.map((row) => row.symbol)).toEqual(["SYNA", "SYNB"]);
    expect(kept.heldOut).toEqual([]);
    expect(kept.transactions.map((tx) => [tx.type, tx.amount, tx.tradeDate.toISOString()])).toEqual([
      // Each row owns three seconds of its day (the leg before the trade, the trade, the leg
      // after it); a kept dividend takes a slot after every row of its day.
      [TransactionType.DIVIDEND, "41.2", "2021-03-30T12:00:04.000Z"],
      [TransactionType.WITHDRAWAL, "-41.2", "2021-03-30T12:00:05.000Z"],
      [TransactionType.DEPOSIT, "1010", "2023-04-12T12:00:03.000Z"],
      [TransactionType.BUY, "-1010", "2023-04-12T12:00:04.000Z"],
      // Kept dividends come after the day's other rows, though the file lists this one first.
      [TransactionType.DIVIDEND, "12.34", "2023-04-12T12:00:07.000Z"],
      [TransactionType.WITHDRAWAL, "-12.34", "2023-04-12T12:00:08.000Z"],
      [TransactionType.DIVIDEND, "3.3", "2025-10-20T12:00:01.000Z"],
      [TransactionType.WITHDRAWAL, "-3.3", "2025-10-20T12:00:02.000Z"]
    ]);
    expect(kept.transactions[0].metadata).toMatchObject({ snowball: { rule: expect.stringContaining("no purchase of the shares that paid it") } });
    // The rows the file could already support keep their ids and times.
    const added = new Set(["SYNA", "SYNB"]);
    const dividendIds = new Set(kept.transactions.filter((tx) => added.has(tx.instrument?.symbol ?? "")).map((tx) => tx.externalId?.replace(/:dividend$/, "")));
    const others = kept.transactions.filter((tx) => !dividendIds.has(tx.externalId?.replace(/:(dividend|withdrawal)$/, "")));
    expect(others).toEqual(held.transactions);
  });

  it("holds out cash rows, custom prices, and splits on nothing held", () => {
    const result = parse(
      '"CASH_IN","2019-01-22 00:00:00","USD","1","153675.95","USD","0","","","False",""',
      '"CUSTOM_HOLDING_PRICE","2024-07-15 00:00:00","GB00B5B71Q71","952.28","0","GBP","0","EUFUND","","",""',
      '"BUY","2023-09-01 00:00:00","AVGO","872.4","1","USD","0","NASDAQ","","False",""',
      '"SELL","2023-09-01 00:00:00","AVGO","871.425","1","USD","0.01","NASDAQ","","False",""',
      '"SPLIT","2024-07-14 03:00:00","AVGO","10","0","USD","0","NASDAQ","","",""'
    );

    expect(result.heldOut.map((row) => [row.event, row.reason, row.amount])).toEqual([
      ["CASH_IN", "CASH_ROW", "153675.95"],
      ["SPLIT", "SPLIT_WITHOUT_HOLDING", undefined],
      ["CUSTOM_HOLDING_PRICE", "CUSTOM_PRICE", undefined]
    ]);
    expect(result.transactions.map((tx) => tx.type)).toEqual([
      TransactionType.DEPOSIT,
      TransactionType.BUY,
      TransactionType.SELL,
      TransactionType.WITHDRAWAL
    ]);
  });

  it("turns a split ratio into the shares it adds to the quantity held", () => {
    const result = parse(
      '"BUY","2024-03-11 00:00:00","NVDA","864","4","USD","0","NASDAQ","","False",""',
      '"SPLIT","2024-06-09 03:00:00","NVDA","10","0","USD","0","NASDAQ","","",""'
    );

    const split = result.transactions[2];
    expect(split.type).toBe(TransactionType.SPLIT);
    expect(split.quantity).toBe("36");
    expect(split.amount).toBe("0");
    expect(result.positions[0].quantity.toFixed()).toBe("40");
  });

  it("identifies funds by ISIN and names them from the custom holding settings", () => {
    const note =
      "{@*@Holding@*@:{@*@Note@*@:null,@*@Currency@*@:@*@GBP@*@,@*@Description@*@:@*@L\\u0026G Global Tech C Acc@*@},@*@Settings@*@:{}}";
    const result = parseSnowballExport(
      csv(
        '"BUY","2024-01-06 00:00:00","GB00BJLP1W53","1.7254628","6870.69","GBP","0","EUFUND","GBP","False",""',
        '"BUY","2024-07-16 00:00:00","GB00B460GC50","1.429999","1315.99","GBP","0","EUFUND","","False",""',
        `"CUSTOM_HOLDING_SETTINGS","2026-11-21 00:00:00","GB00BJLP1W53","0","0","GBP","0","EUFUND","","","${note}"`
      ),
      {
        account: { institutionSlug: "hargreaves_lansdown", durableKey: "main", name: "Hargreaves", currency: "GBP" },
        instruments: { GB00B460GC50: { name: "M&G UK Inflation Linked Corporate Bond Fund I Acc" } }
      }
    );

    expect(result.transactions[1].instrument).toEqual({
      isin: "GB00BJLP1W53",
      name: "L&G Global Tech C Acc",
      figi: undefined,
      currency: "GBP",
      assetType: "fund"
    });
    expect(result.transactions[1].amount).toBe("-11855.12");
    expect(result.transactions[3].instrument?.name).toBe("M&G UK Inflation Linked Corporate Bond Fund I Acc");
  });

  it("gives identical rows distinct ids that do not change when rows are added before them", () => {
    const rows = [
      '"BUY","2024-08-14 00:00:00","MSFT","400","1","USD","0","NASDAQ","","False",""',
      '"BUY","2024-08-14 00:00:00","MSFT","400","1","USD","0","NASDAQ","","False",""'
    ];
    const first = parse(...rows).transactions.map((tx) => tx.externalId);
    const later = parse('"BUY","2024-08-01 00:00:00","MSFT","390","2","USD","0","NASDAQ","","False",""', ...rows)
      .transactions.map((tx) => tx.externalId);

    expect(new Set(first).size).toBe(4);
    expect(first[0]).toBe("snowball:schwab:brokerage:2024-08-14:MSFT:NASDAQ:USD:BUY:400:1:0:1:deposit");
    expect(first[3]).toBe("snowball:schwab:brokerage:2024-08-14:MSFT:NASDAQ:USD:BUY:400:1:0:2:buy");
    expect(later.slice(2)).toEqual(first);
  });

  it("reports a sale of more than the file holds without altering it", () => {
    const result = parse(
      '"BUY","2023-05-03 00:00:00","NVDA","277.5","8","USD","0","NASDAQ","","False",""',
      '"SELL","2024-04-02 00:00:00","NVDA","880.3499","8.0019","USD","0.15","NASDAQ","","False",""'
    );

    expect(result.oversold.map((row) => [row.line, row.symbol, row.quantity.toFixed()])).toEqual([[3, "NVDA", "-0.0019"]]);
    expect(result.transactions[2].quantity).toBe("8.0019");
  });

  it("rejects events it does not understand and malformed rows", () => {
    expect(() => parse('"STAKE","2024-01-01 00:00:00","ETH","1","1","USD","0","CRYPTO","","False",""')).toThrow(
      /unsupported Snowball event "STAKE"/
    );
    expect(() => parse('"BUY","01/02/2024","MSFT","1","1","USD","0","NASDAQ","","False",""')).toThrow(/Date/);
    expect(() => parse('"BUY","2024-01-01 00:00:00","MSFT","1","0","USD","0","NASDAQ","","False",""')).toThrow(/positive/);
    expect(() => parse('"SELL","2024-01-01 00:00:00","MSFT","1","1","USD","0.5","NASDAQ","GBP","False",""')).toThrow(/fee currency/);
    expect(() => parseSnowballExport("Date,Amount\n2024-01-01,5", { account })).toThrow(/Not a Snowball export/);
  });

  it("stops at a value or an identity the ledger would have to repair", () => {
    expect(() => parse('"BUY","2024-01-01 00:00:00","MSFT","1.1234567890123","1","USD","0","NASDAQ","","False",""')).toThrow(
      /Line 2: Price "1\.1234567890123" has more than 12 decimal places/
    );
    // The shape of an ISIN with a check digit that does not agree.
    expect(() => parse('"BUY","2024-01-01 00:00:00","GB00B0000010","1","1","GBP","0","EUFUND","","False",""')).toThrow(/Line 2: The ISIN "GB00B0000010" is not a valid ISIN/);
    expect(() => parse('"BUY","2024-01-01 00:00:00","NOT A TICKER!","1","1","USD","0","NASDAQ","","False",""')).toThrow(/Line 2: The symbol "NOT A TICKER!" is not a ticker/);
    expect(() =>
      parseSnowballExport(csv('"BUY","2024-01-01 00:00:00","MSFT","1","1","USD","0","NASDAQ","","False",""'), { account, instruments: { MSFT: { name: "x".repeat(121) } } })
    ).toThrow(/Line 2: The instrument name is longer than 120 characters/);
    expect(() =>
      parseSnowballExport(csv('"BUY","2024-01-01 00:00:00","MSFT","1","1","USD","0","NASDAQ","","False",""'), { account, instruments: { MSFT: { figi: "bbg-lower" } } })
    ).toThrow(/FIGI for MSFT is not a FIGI/);
  });

  it("leaves no cash in the account and the file's own positions in the ledger", () => {
    const result = parse(
      '"BUY","2023-06-02 00:00:00","MSFT","335.22941176","17","USD","0","NASDAQ","","False",""',
      '"DIVIDEND","2023-09-14 00:00:00","MSFT","0","11.56","USD","0","NASDAQ","","False",""',
      '"BUY","2023-09-15 00:00:00","MSFT","333.22033898","0.0295","USD","0","NASDAQ","","False","Reinvest"',
      '"SELL","2026-04-21 00:00:00","MSFT","425.83","4.0295","USD","0","NASDAQ","","False",""'
    );
    const inputs: LedgerTransactionInput[] = result.transactions.map((tx) => ({
      accountId: "a",
      instrumentId: tx.instrument ? "msft" : null,
      type: tx.type,
      currency: tx.currency,
      quantity: tx.quantity ?? null,
      amount: tx.amount ?? "0",
      fxRate: null,
      account: { name: "Schwab", currency: "USD", institution: { name: "Charles Schwab", slug: "schwab" } },
      instrument: tx.instrument ? { id: "msft", name: "Microsoft", symbol: "MSFT", currency: "USD" } : null
    }));

    const { holdings, cash } = computeLedgerHoldings(inputs);

    expect(cash).toEqual([]);
    expect(holdings).toHaveLength(1);
    expect(holdings[0].quantity.toFixed()).toBe("13");
    expect(holdings[0].costCurrency).toBe("USD");
  });

  it("holds out rows from the day the broker's own statement takes over, leaving earlier rows unchanged", () => {
    const rows = [
      '"BUY","2022-03-01 00:00:00","SYNA","25.5","40","USD","0","NYSE","","False",""',
      '"SELL","2022-08-15 00:00:00","SYNA","22.25","40","USD","0.05","NYSE","","False",""',
      '"BUY","2022-10-03 00:00:00","MSFT","200","1","USD","0","NASDAQ","","False",""',
      '"DIVIDEND","2023-06-08 00:00:00","MSFT","0","0.5","USD","0","NASDAQ","","False",""'
    ];
    const whole = parseSnowballExport(csv(...rows), { account });
    const cut = parseSnowballExport(csv(...rows), { account, supersededFrom: "2022-10-03" });

    expect(cut.transactions).toEqual(whole.transactions.slice(0, 4));
    expect(cut.heldOut.map((row) => [row.line, row.event, row.reason])).toEqual([
      [4, "BUY", "SUPERSEDED"],
      [5, "DIVIDEND", "SUPERSEDED"]
    ]);
    expect(cut.positions.map((position) => [position.symbol, position.quantity.toFixed()])).toEqual([["SYNA", "0"]]);
    expect(() => parseSnowballExport(csv(...rows), { account, supersededFrom: "03/10/2022" })).toThrow(/not a real YYYY-MM-DD date/);
    expect(() => parseSnowballExport(csv(...rows), { account, supersededFrom: "2022-02-30" })).toThrow(/not a real YYYY-MM-DD date/);
  });

  it("holds out rows up to the day the broker's own statements end, leaving later rows unchanged", () => {
    const rows = [
      '"BUY","2022-03-01 00:00:00","MSFT","200","10","USD","0","NASDAQ","","False",""',
      '"SPLIT","2022-05-02 00:00:00","MSFT","2","0","USD","0","NASDAQ","","False",""',
      '"SELL","2023-01-16 00:00:00","MSFT","110","15","USD","0","NASDAQ","","False",""',
      '"DIVIDEND","2023-06-08 00:00:00","MSFT","0","0.5","USD","0","NASDAQ","","False",""'
    ];
    const whole = parseSnowballExport(csv(...rows), { account });
    const cut = parseSnowballExport(csv(...rows), { account, supersededThrough: "2022-05-02" });

    // The sale and the dividend keep their ids, times, and amounts.
    expect(cut.transactions).toEqual(whole.transactions.slice(3));
    expect(cut.heldOut.map((row) => [row.line, row.event, row.reason])).toEqual([
      [2, "BUY", "SUPERSEDED"],
      [3, "SPLIT", "SUPERSEDED"]
    ]);
    // The rows held out still count towards what the file holds, so the sale is not oversold.
    expect(cut.oversold).toEqual([]);
    expect(cut.positions.map((position) => [position.symbol, position.quantity.toFixed()])).toEqual([["MSFT", "5"]]);
    expect(() => parseSnowballExport(csv(...rows), { account, supersededThrough: "2 May 2022" })).toThrow(/not a real YYYY-MM-DD date/);
    // What the file holds when the statements hand over, for the loader to compare with the ledger.
    expect(cut.handoff?.through).toBe("2022-05-02");
    expect(cut.handoff?.positions.map((position) => [position.symbol, position.quantity.toFixed()])).toEqual([["MSFT", "20"]]);
  });

  describe("an account that pays nothing out", () => {
    const pension = { institutionSlug: "aviva_mymoney", durableKey: "main", name: "Pension test", currency: "GBP" };
    const OLD = "GB00B0000018";
    const NEW_A = "GB00B0000026";
    const NEW_B = "GB00B0000034";
    const rows = [
      `"BUY","2025-02-03 00:00:00","${OLD}","2","1500","GBP","0","EUFUND","GBP","False",""`,
      `"SELL","2025-02-07 00:00:00","${OLD}","2.1","3","GBP","0","EUFUND","GBP","False",""`,
      `"SELL","2025-02-18 00:00:00","${OLD}","2.2","1000","GBP","0","EUFUND","GBP","False",""`,
      `"BUY","2025-02-19 00:00:00","${NEW_A}","5","240","GBP","0","EUFUND","GBP","False",""`,
      `"BUY","2025-02-20 00:00:00","${NEW_B}","4","250","GBP","0","EUFUND","GBP","False",""`,
      `"BUY","2025-02-20 00:00:00","${NEW_B}","4","30","GBP","0","EUFUND","GBP","False",""`
    ];
    const switches = [
      {
        note: "Switch out of the old fund",
        trades: [
          { date: "2025-02-18", fund: OLD, side: "SELL" as const, value: "2200.00" },
          { date: "2025-02-19", fund: NEW_A, side: "BUY" as const, value: "1200.00" },
          { date: "2025-02-20", fund: NEW_B, side: "BUY" as const, value: "1000.00" }
        ]
      }
    ];
    const run = (internalCash: Parameters<typeof parseSnowballExport>[1]["internalCash"]) => parseSnowballExport(csv(...rows), { account: pension, internalCash });

    it("gives a named switch no deposit or withdrawal and turns every other sale into a charge", () => {
      const result = run({ switches, chargeSalesUpTo: "25.00" });
      expect(result.transactions.map((tx) => [tx.tradeDate.toISOString().slice(0, 10), tx.type, tx.amount, (tx.externalId as string).split(":").pop()])).toEqual([
        ["2025-02-03", TransactionType.DEPOSIT, "3000", "deposit"],
        ["2025-02-03", TransactionType.BUY, "-3000", "buy"],
        ["2025-02-07", TransactionType.SELL, "6.3", "sell"],
        ["2025-02-07", TransactionType.FEE, "-6.3", "fee"],
        ["2025-02-18", TransactionType.SELL, "2200", "sell"],
        ["2025-02-19", TransactionType.BUY, "-1200", "buy"],
        ["2025-02-20", TransactionType.BUY, "-1000", "buy"],
        // The same fund on the same day for a different amount is not the switch: a contribution.
        ["2025-02-20", TransactionType.DEPOSIT, "120", "deposit"],
        ["2025-02-20", TransactionType.BUY, "-120", "buy"]
      ]);
      const fee = result.transactions[3];
      expect(fee.instrument).toBeUndefined();
      expect(fee.description).toBe(`Charge paid by the sale of ${OLD}`);
      expect((result.transactions[4].metadata as { snowball: { rule: string } }).snowball.rule).toContain("Switch out of the old fund");
      // Cash ends where it began: the switch paid for itself and the charge took its sale.
      expect(result.transactions.reduce((sum, tx) => sum.plus(String(tx.amount)), new Decimal(0)).toFixed()).toBe("0");
    });

    it("leaves every row as it was when the profile says nothing", () => {
      const result = run(undefined);
      expect(result.transactions.filter((tx) => tx.type === TransactionType.DEPOSIT)).toHaveLength(4);
      expect(result.transactions.filter((tx) => tx.type === TransactionType.WITHDRAWAL)).toHaveLength(2);
      expect(result.transactions.some((tx) => tx.type === TransactionType.FEE)).toBe(false);
    });

    it("gives every trade the same time whichever cash rule applies to it", () => {
      const tradeTimes = (result: ReturnType<typeof run>) =>
        result.transactions
          .filter((tx) => tx.type === TransactionType.BUY || tx.type === TransactionType.SELL)
          .map((tx) => [tx.externalId, tx.tradeDate.toISOString()]);
      // A changed cash rule changes only the cash legs, so a re-run finds the trades as they were.
      expect(tradeTimes(run({ switches, chargeSalesUpTo: "25.00" }))).toEqual(tradeTimes(run(undefined)));
    });

    it("stops at a sale too large to be a charge that no switch names", () => {
      expect(() => run({ chargeSalesUpTo: "25.00" })).toThrow(/2025-02-18.*2200\.00.*above the largest charge sale/);
    });

    it("stops when a named switch trade is not in the file, or a switch does not balance", () => {
      const moved = [{ ...switches[0], trades: [{ ...switches[0].trades[0], date: "2025-02-17" }, ...switches[0].trades.slice(1)] }];
      expect(() => run({ switches: moved, chargeSalesUpTo: "9999.00" })).toThrow(/names 1 switch trade\(s\) the file does not import.*2025-02-17 SELL/);
      const short = [{ ...switches[0], trades: switches[0].trades.slice(0, 2) }];
      expect(() => run({ switches: short, chargeSalesUpTo: "25.00" })).toThrow(/sales \(2200\.00\) and purchases \(1200\.00\) must be equal/);
    });
  });

  describe("checkSnowballExport", () => {
    const profile = (overrides: Record<string, unknown> = {}) =>
      snowballProfileSchema.parse({
        account: { institutionSlug: "schwab", institutionName: "Any name", durableKey: "brokerage", name: "Schwab", accountType: "GIA", currency: "USD" },
        ...overrides
      });
    const file = { filename: "export.csv", content: csv('"BUY","2024-01-02 00:00:00","MSFT","300","2","USD","0","NASDAQ","","False",""') };

    it("reads the file under the profile's options and finds nothing wrong", () => {
      const checked = checkSnowballExport(file, profile({ instruments: { MSFT: { figi: "BBG000BPHFS9" } } }));
      expect(checked.problems).toEqual([]);
      expect(checked.accountKey).toBe("schwab:brokerage");
      expect(checked.account).toEqual({ institutionSlug: "schwab", durableKey: "brokerage", name: "Schwab", accountType: "GIA", currency: "USD" });
      expect(checked.parsed?.transactions.map((tx) => tx.type)).toEqual([TransactionType.DEPOSIT, TransactionType.BUY]);
      expect(checked.cashLeft.map((cash) => [cash.currency, cash.amount.toFixed()])).toEqual([["USD", "0"]]);
    });

    it("refuses an institution outside the catalogue and reports a file it cannot read", () => {
      const outside = checkSnowballExport(file, profile({ account: { ...profile().account, institutionSlug: "pension" } }));
      expect(outside.problems).toEqual([`the profile's institutionSlug "pension" is not in the institution catalogue (src/lib/ledger/institutions.ts)`]);
      const broken = checkSnowballExport({ filename: "broken.csv", content: "Date,Amount\n2024-01-01,5" }, profile());
      expect(broken.parsed).toBeNull();
      expect(broken.problems).toEqual(["broken.csv: Not a Snowball export: missing column(s) Event, Symbol, Price, Quantity, Currency, FeeTax, Exchange"]);
    });

    it("accepts the predecessor's profile keys and refuses unknown ones", () => {
      expect(() => profile({ supersededThrough: "2024-01-01", keepDividendsWithoutHolding: true, internalCash: { chargeSalesUpTo: "10.00" } })).not.toThrow();
      expect(() => profile({ cutoff: "2024-01-01" })).toThrow();
    });
  });

  describe("reading values, dates, and identities strictly", () => {
    const row = (event: string, date: string, symbol: string, price: string, quantity: string, currency = "USD", fee = "0", exchange = "NASDAQ", note = "") =>
      `"${event}","${date} 00:00:00","${symbol}","${price}","${quantity}","${currency}","${fee}","${exchange}","","False","${note}"`;

    it("reads GBp as pence and refuses it rather than taking pence for pounds", () => {
      expect(() => parse(row("BUY", "2024-01-02", "SYNL", "250", "1", "GBp", "0", "LSE"))).toThrow(/Line 2: BUY is priced in pence \(GBp\)/);
      expect(() => parse(row("BUY", "2024-01-02", "SYNL", "250", "1", "GBX", "0", "LSE"))).toThrow(/priced in pence/);
    });

    it("takes a blank FeeCurrency as the trade's currency, as Snowball's format defines it, and refuses another", () => {
      const result = parse(row("BUY", "2024-01-02", "MSFT", "10", "1", "USD", "0.5"));
      expect(result.transactions[1]).toMatchObject({ currency: "USD", fees: "0.5", amount: "-10.5" });
      expect(() => parse(`"BUY","2024-01-02 00:00:00","MSFT","10","1","USD","0.5","NASDAQ","EUR","False",""`)).toThrow(/fee currency EUR differs from USD/);
    });

    it("refuses an exchange cell that is not an exchange code, and passes on a profile name exactly as checked", () => {
      expect(() => parse(row("BUY", "2024-01-02", "MSFT", "1", "1", "USD", "0", "bought in the app"))).toThrow(/Line 2: The exchange "bought in the app" is not an exchange code/);
      const named = parseSnowballExport(csv(row("BUY", "2024-01-02", "MSFT", "1", "1")), { account, instruments: { MSFT: { name: " Synthetic Software Corp \t" } } });
      expect(named.transactions[1].instrument).toMatchObject({ symbol: "MSFT", name: "Synthetic Software Corp", exchange: "NASDAQ" });
    });

    it("refuses impossible dates and times", () => {
      expect(() => parse(row("BUY", "2024-02-30", "MSFT", "1", "1"))).toThrow(/Line 2: Date "2024-02-30 00:00:00" is not a real date and time/);
      expect(() => parse(`"BUY","2024-01-02 25:00:00","MSFT","1","1","USD","0","NASDAQ","","False",""`)).toThrow(/not a real date and time/);
      expect(() => snowballProfileSchema.parse({ account: { institutionSlug: "schwab", institutionName: "x", durableKey: "k", name: "n", accountType: "GIA", currency: "USD" }, supersededFrom: "2024-02-30" })).toThrow();
    });

    it("refuses a sale whose fee takes all its proceeds", () => {
      expect(() => parse(row("BUY", "2024-01-02", "MSFT", "10", "1"), row("SELL", "2024-01-03", "MSFT", "10", "1", "USD", "12"))).toThrow(
        /Line 3: SELL leaves no positive proceeds after its fee \(-2\)/
      );
      expect(() => parse(row("BUY", "2024-01-02", "MSFT", "10", "1"), row("SELL", "2024-01-03", "MSFT", "0.001", "1", "USD", "0"))).toThrow(/no positive proceeds/);
    });

    it("refuses a purchase whose cost rounds to nothing, as it refuses such a sale", () => {
      expect(() => parse(row("BUY", "2024-01-02", "MSFT", "1", "0.001"))).toThrow(
        /Line 2: BUY costs 0\.00 once rounded to the penny; a purchase that costs nothing would add a holding with no cost/
      );
      // Half a penny rounds up to a penny, which is a cost.
      expect(parse(row("BUY", "2024-01-02", "MSFT", "1", "0.005")).transactions.map((tx) => tx.amount)).toEqual(["0.01", "-0.01"]);
    });

    it("refuses a trade or dividend with a blank FeeTax, which the format requires, and still reads 0", () => {
      const blank = (event: string, date: string, price: string, quantity: string) => `"${event}","${date} 00:00:00","MSFT","${price}","${quantity}","USD","","NASDAQ","","False",""`;
      expect(() => parse(blank("BUY", "2024-01-02", "10", "1"))).toThrow(/Line 2: BUY has a blank FeeTax; Snowball's format requires it/);
      expect(() => parse(row("BUY", "2024-01-02", "MSFT", "10", "1"), blank("SELL", "2024-01-03", "10", "1"))).toThrow(/Line 3: SELL has a blank FeeTax/);
      expect(() => parse(row("BUY", "2024-01-02", "MSFT", "10", "1"), blank("DIVIDEND", "2024-02-01", "0", "1.5"))).toThrow(/Line 3: DIVIDEND has a blank FeeTax/);
      // Rows whose fee writes nothing may leave it blank.
      const cash = `"CASH_IN","2024-01-02 00:00:00","USD","1","100","USD","","","","False",""`;
      expect(parse(cash).heldOut.map((held) => held.reason)).toEqual(["CASH_ROW"]);
    });

    it("refuses, offline, an exchange the instrument catalogue would refuse at commit", () => {
      expect(() => parse(row("BUY", "2024-01-02", "SYNV", "10", "1", "USD", "0", "NYSE ARCA"))).toThrow(/Line 2: The exchange "NYSE ARCA" is not an exchange code/);
      const offline = checkSnowballExport({ filename: "arca.csv", content: csv(row("BUY", "2024-01-02", "SYNV", "10", "1", "USD", "0", "NYSE ARCA")) }, snowballProfileSchema.parse({ account: { ...account, institutionName: "Schwab", accountType: "GIA" } }));
      expect(offline.problems).toEqual([expect.stringMatching(/^arca\.csv: Line 2: The exchange "NYSE ARCA" is not an exchange code/)]);
      expect(parse(row("BUY", "2024-01-02", "SYNV", "10", "1", "USD", "0", "NYSEARCA")).transactions[1].instrument).toMatchObject({ exchange: "NYSEARCA" });
    });

    it("computes a split's added shares exactly before checking that the ledger can store them", () => {
      // 10^23 + 10^-12 shares, then a ratio of 2 + 10^-12: the shares added have a digit in the
      // twenty-fourth decimal place, which forty significant digits would round away.
      const held = "100000000000000000000000.000000000001";
      expect(() =>
        parse(row("BUY", "2024-01-02", "SYNX", "0.000000000001", held), `"SPLIT","2024-02-01 03:00:00","SYNX","2.000000000001","0","USD","0","NASDAQ","","",""`)
      ).toThrow(/Line 3: the split of SYNX adds 100000000000100000000000\.000000000001000000000001 shares, which has more than 12 decimal places/);
    });

    it("refuses a figure, or a split's shares, that the ledger cannot store exactly", () => {
      expect(() => parse(row("BUY", "2024-01-02", "MSFT", "1", "1000000000000000000000000"))).toThrow(/Line 2: Quantity "1000000000000000000000000" has more than 24 integer digits/);
      expect(() => parse(row("BUY", "2024-01-02", "MSFT", "1", "0.123456789011"), `"SPLIT","2024-03-01 03:00:00","MSFT","1.5","0","USD","0","NASDAQ","","",""`)).toThrow(
        /Line 3: the split of MSFT adds 0\.0617283945055 shares, which has more than 12 decimal places/
      );
    });

    it("counts physical lines, past blank lines and notes that span lines", () => {
      const content = [HEADER, row("BUY", "2024-01-02", "MSFT", "1", "1", "USD", "0", "NASDAQ", "first line\nsecond line"), "", row("DIVIDEND", "2024-01-05", "SYNV", "0", "3")].join("\n");
      const result = parseSnowballExport(content, { account });
      expect(result.heldOut).toEqual([expect.objectContaining({ line: 5, symbol: "SYNV", reason: "DIVIDEND_WITHOUT_HOLDING" })]);
      expect(result.transactions[0].metadata).toMatchObject({ snowball: { line: 2 } });
      expect(parseSnowballExport(content.replace(/\n/g, "\r\n"), { account }).heldOut[0].line).toBe(5);
    });

    it("gives a day's rows the same ids and times whatever order the file lists them in", () => {
      const a = row("BUY", "2024-05-01", "SYNA", "10", "2");
      const b = row("BUY", "2024-05-01", "SYNB", "20", "1");
      const key = (result: ReturnType<typeof parse>) => result.transactions.map((tx) => [tx.externalId, tx.tradeDate.toISOString(), tx.amount]).sort();
      expect(key(parse(a, b))).toEqual(key(parse(b, a)));
      // Rows that differ only in exchange are not copies of each other: each is the first of its kind.
      const nyse = row("BUY", "2024-05-02", "SYNC", "5", "1", "USD", "0", "NYSE");
      const nasdaq = row("BUY", "2024-05-02", "SYNC", "5", "1", "USD", "0", "NASDAQ");
      const ids = (result: ReturnType<typeof parse>) => result.transactions.map((tx) => tx.externalId as string).filter((id) => id.includes(":NYSE:")).sort();
      expect(ids(parse(nyse, nasdaq))).toEqual(ids(parse(nasdaq, nyse)));
      expect(ids(parse(nyse, nasdaq))[0]).toBe("snowball:schwab:brokerage:2024-05-02:SYNC:NYSE:USD:BUY:5:1:0:1:buy");
    });

    it("holds out a dividend paid on the day of the first purchase, whichever comes first in the file", () => {
      const buy = row("BUY", "2024-06-03", "SYND", "10", "5");
      const dividend = row("DIVIDEND", "2024-06-03", "SYND", "0", "1.5");
      for (const rows of [[buy, dividend], [dividend, buy]]) {
        expect(parse(...rows).heldOut.map((held) => held.reason)).toEqual(["DIVIDEND_WITHOUT_HOLDING"]);
      }
    });

    it("keeps holdings per instrument, so a split on one listing ignores another with the same ticker", () => {
      const result = parse(
        row("BUY", "2024-01-02", "SYNE", "10", "10", "USD", "0", "NYSE"),
        row("BUY", "2024-01-03", "SYNE", "8", "5", "GBP", "0", "LSE"),
        `"SPLIT","2024-02-01 03:00:00","SYNE","2","0","USD","0","NYSE","","",""`
      );
      const split = result.transactions.find((tx) => tx.type === TransactionType.SPLIT);
      expect(split).toMatchObject({ quantity: "10", instrument: expect.objectContaining({ exchange: "NYSE" }) });
      expect(result.positions.map((position) => [position.instrument.exchange, position.quantity.toFixed()])).toEqual([
        ["NYSE", "20"],
        ["LSE", "5"]
      ]);
    });

    it("reads the rows that carry holdings across supersededThrough as strictly as rows it imports", () => {
      const later = row("SELL", "2023-02-01", "MSFT", "20", "5");
      expect(() => parseSnowballExport(csv(`"TRANSFER_IN","2022-03-01 00:00:00","MSFT","0","10","USD","0","NASDAQ","","False",""`, later), { account, supersededThrough: "2022-12-31" })).toThrow(
        /Line 2: unsupported Snowball event "TRANSFER_IN" in the period supersededThrough covers/
      );
      expect(() => parseSnowballExport(csv(row("BUY", "2022-03-01", "MSFT", "-5", "10"), later), { account, supersededThrough: "2022-12-31" })).toThrow(/Line 2: BUY needs a positive price and quantity/);
      expect(() => parseSnowballExport(csv(row("BUY", "2022-03-01", "MSFT", "5", "10", "USD", "0", "a note"), later), { account, supersededThrough: "2022-12-31" })).toThrow(/not an exchange code/);
    });

    it("refuses a switch whose legs are in different currencies, and internal cash on an account that is not a pension", () => {
      const pensionProfile = (accountType: string) =>
        snowballProfileSchema.parse({
          account: { institutionSlug: "aviva_mymoney", institutionName: "Aviva", durableKey: "plan", name: "Pension test", accountType, currency: "GBP" },
          internalCash: {
            switches: [
              {
                note: "Across currencies",
                trades: [
                  { date: "2025-02-18", fund: "GB00B0000018", side: "SELL", value: "100.00" },
                  { date: "2025-02-18", fund: "GB00B0000026", side: "BUY", value: "100.00" }
                ]
              }
            ],
            chargeSalesUpTo: "10.00"
          }
        });
      const file = {
        filename: "pension.csv",
        content: csv(
          row("BUY", "2025-01-02", "GB00B0000018", "100", "1", "USD", "0", "EUFUND"),
          row("SELL", "2025-02-18", "GB00B0000018", "100", "1", "USD", "0", "EUFUND"),
          row("BUY", "2025-02-18", "GB00B0000026", "100", "1", "GBP", "0", "EUFUND")
        )
      };
      const checked = checkSnowballExport(file, pensionProfile("PENSION"));
      expect(checked.parsed).toBeNull();
      expect(checked.problems).toEqual([expect.stringMatching(/the sale of GB00B0000018 is in USD.*account's GBP/)]);
      expect(checkSnowballExport({ filename: "x.csv", content: csv(row("BUY", "2025-01-02", "MSFT", "1", "1")) }, { ...pensionProfile("GIA"), internalCash: { chargeSalesUpTo: "10.00" } }).problems).toContain(
        "the profile has internalCash, which says the account pays nothing out, but its accountType is GIA, not PENSION"
      );
    });
  });
});
