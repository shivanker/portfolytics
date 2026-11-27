import { describe, expect, it } from "vitest";
import { TransactionSource, TransactionType } from "@prisma/client";
import { parseSnowballExport } from "@/lib/import/snowball";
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
      [TransactionType.SELL, "3355.92", "2022-09-08T12:00:00.000Z"],
      [TransactionType.WITHDRAWAL, "-3355.92", "2022-09-08T12:00:01.000Z"]
    ]);
    expect(result.transactions[2].fees).toBe("0.08");
    expect(result.positions).toEqual([{ symbol: "TWTR", quantity: expect.anything() }]);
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
      '"DIVIDEND","2021-12-28 00:00:00","VOO","0","130.66","USD","0","NYSE ARCA","","False",""',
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
    expect(first[0]).toBe("snowball:schwab:brokerage:2024-08-14:MSFT:BUY:400:1:0:1:deposit");
    expect(first[3]).toBe("snowball:schwab:brokerage:2024-08-14:MSFT:BUY:400:1:0:2:buy");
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
});
