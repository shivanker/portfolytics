import { describe, expect, it } from "vitest";
import { D } from "@/lib/decimal";
import { computeLedgerHoldings } from "@/lib/ledger/holdings";
import { checkClosingAgainstLedger, checkDailyIdentity, marketResidual } from "@/lib/valuation/checks";
import { computeValuation, type ValuationResult } from "@/lib/valuation/engine";
import type { ValuationInputs } from "@/lib/valuation/inputs";
import { buildInputs, closes, fxRows, IBKR_ACCOUNT, LDN, link, plain, tx, XYZ } from "./builders";

const EUR_GBP = "1"; // EUR→GBP fixed at 1 so USD per GBP equals EUR→USD

/** TECH_PLAN 8.1 golden portfolio. USD per GBP: 1.25, 1.10 (carried), then 1.20. */
function goldenInputs(options: { withLedgerSplit?: boolean } = {}): ValuationInputs {
  const transactions = [
    tx({ date: "2024-01-02", type: "DEPOSIT", amount: "10000" }),
    tx({ date: "2024-01-02", type: "BUY", instrument: XYZ, currency: "USD", quantity: "10", price: "100", amount: "-1000", fxRate: "1.25" }),
    ...(options.withLedgerSplit === false
      ? []
      : [tx({ at: "2024-01-04T08:00:00.000Z", type: "SPLIT", instrument: XYZ, currency: "USD", quantity: "10", amount: "0" })]),
    tx({ date: "2024-01-05", type: "DIVIDEND", instrument: XYZ, currency: "USD", amount: "2.20", fxRate: "1.10" }),
    tx({ date: "2024-01-08", type: "SELL", instrument: XYZ, currency: "USD", quantity: "-20", price: "60", amount: "1200", fxRate: "1.20" })
  ];
  return buildInputs({
    transactions,
    valuationDate: "2024-01-10",
    links: new Map([[XYZ.id, link("mkt-XYZ", "USD")]]),
    prices: new Map([["mkt-XYZ", closes({ "2024-01-02": "100", "2024-01-03": "110", "2024-01-04": "56", "2024-01-05": "57", "2024-01-08": "60" })]]),
    providerSplits: new Map([["mkt-XYZ", [{ exDate: "2024-01-04", ratio: D(2) }]]]),
    fxRows: fxRows({
      "2024-01-02": { GBP: EUR_GBP, USD: "1.25" },
      "2024-01-03": { GBP: EUR_GBP, USD: "1.10" },
      "2024-01-08": { GBP: EUR_GBP, USD: "1.20" },
      "2024-01-09": { GBP: EUR_GBP, USD: "1.20" }
    })
  });
}

function day(result: ValuationResult, date: string) {
  const row = result.portfolioDays.find((d) => d.date === date);
  if (!row) throw new Error(`no portfolio day ${date}`);
  const { otherCash: _other, ...rest } = row;
  void _other;
  return plain(rest);
}

function position(result: ValuationResult, date: string) {
  const row = result.positionDays.find((p) => p.date === date);
  return row ? plain(row) : undefined;
}

function expectConsistent(inputs: ValuationInputs, result: ValuationResult) {
  expect(checkDailyIdentity(result)).toEqual([]);
  expect(checkClosingAgainstLedger(result, computeLedgerHoldings(inputs.transactions), inputs.baseCurrency)).toEqual([]);
}

const ZERO_FLOWS = { deposits: "0", withdrawals: "0", externalFlow: "0", dividends: "0", interest: "0", fees: "0" };
const GBP_PER_USD_AT_110 = D(1).div("1.10").toFixed();
const GBP_PER_USD_AT_120 = D(1).div("1.20").toFixed();

describe("computeValuation: golden portfolio (TECH_PLAN 8.1)", () => {
  const inputs = goldenInputs();
  const result = computeValuation(inputs);

  it("emits one portfolio row per day and position rows while held or active", () => {
    expect(result.fromDate).toBe("2024-01-02");
    expect(result.toDate).toBe("2024-01-10");
    expect(result.portfolioDays.map((d) => d.date)).toEqual([
      "2024-01-02", "2024-01-03", "2024-01-04", "2024-01-05", "2024-01-06", "2024-01-07", "2024-01-08", "2024-01-09", "2024-01-10"
    ]);
    expect(result.positionDays.map((p) => p.date)).toEqual([
      "2024-01-02", "2024-01-03", "2024-01-04", "2024-01-05", "2024-01-06", "2024-01-07", "2024-01-08"
    ]);
    expect(result.latestPriceDate).toBeNull(); // nothing open on the valuation date
  });

  it("2024-01-02: deposit and purchase at the trade's settled pounds", () => {
    expect(day(result, "2024-01-02")).toEqual({
      accountId: "acct-a",
      date: "2024-01-02",
      holdingsValue: "800",
      cashValue: "9200",
      totalValue: "10000",
      deposits: "10000",
      withdrawals: "0",
      externalFlow: "10000",
      dividends: "0",
      interest: "0",
      fees: "0",
      fxEffect: "0",
      realisedGain: "0",
      costBasis: "800",
      marketPricedValue: "800",
      unpricedPositions: 0
    });
    expect(position(result, "2024-01-02")).toEqual({
      accountId: "acct-a",
      instrumentId: XYZ.id,
      date: "2024-01-02",
      quantity: "10",
      price: "100",
      priceCurrency: "USD",
      priceDate: "2024-01-02",
      priceSource: "MARKET",
      fxRate: "0.8",
      value: "800",
      tradeCash: "-800",
      income: "0",
      fees: "0",
      fxEffect: "0",
      realisedGain: "0",
      costBasis: "800",
      inKindFlow: "0"
    });
  });

  it("2024-01-03: a USD gain splits into £120 FX effect and £80 market gain", () => {
    expect(day(result, "2024-01-03")).toMatchObject({
      holdingsValue: "1000",
      cashValue: "9200",
      totalValue: "10200",
      ...ZERO_FLOWS,
      fxEffect: "120",
      realisedGain: "0",
      costBasis: "800",
      marketPricedValue: "1000"
    });
    const previous = result.portfolioDays.find((d) => d.date === "2024-01-02")!;
    const current = result.portfolioDays.find((d) => d.date === "2024-01-03")!;
    expect(marketResidual(current, previous.totalValue).toFixed()).toBe("80");
    expect(position(result, "2024-01-03")).toMatchObject({
      quantity: "10",
      price: "110",
      priceDate: "2024-01-03",
      fxRate: GBP_PER_USD_AT_110,
      value: "1000",
      tradeCash: "0",
      fxEffect: "120",
      costBasis: "800"
    });
  });

  it("2024-01-04: ledger split and raw post-split close keep value right; the cost pool is unchanged", () => {
    expect(day(result, "2024-01-04")).toMatchObject({
      holdingsValue: "1018.181818181818", // 20 × 56 / 1.10
      cashValue: "9200",
      totalValue: "10218.181818181818",
      ...ZERO_FLOWS,
      fxEffect: "0",
      costBasis: "800"
    });
    expect(position(result, "2024-01-04")).toMatchObject({ quantity: "20", price: "56", priceDate: "2024-01-04", fxEffect: "0", costBasis: "800" });
  });

  it("2024-01-05: the dividend is £2 of income on the position", () => {
    expect(day(result, "2024-01-05")).toMatchObject({
      holdingsValue: "1036.363636363636",
      cashValue: "9202",
      totalValue: "10238.363636363636",
      dividends: "2",
      externalFlow: "0",
      fees: "0"
    });
    expect(position(result, "2024-01-05")).toMatchObject({ quantity: "20", price: "57", income: "2" });
  });

  it("carries the Friday close over the weekend as a fresh market price", () => {
    for (const date of ["2024-01-06", "2024-01-07"]) {
      expect(position(result, date)).toMatchObject({
        quantity: "20",
        price: "57",
        priceDate: "2024-01-05",
        priceSource: "MARKET",
        value: "1036.363636363636",
        tradeCash: "0",
        income: "0",
        fxEffect: "0"
      });
      expect(day(result, date)).toMatchObject({ totalValue: "10238.363636363636", ...ZERO_FLOWS, fxEffect: "0" });
    }
  });

  it("2024-01-08: the sale realises £200 against the £800 pool and the position closes", () => {
    expect(day(result, "2024-01-08")).toEqual({
      accountId: "acct-a",
      date: "2024-01-08",
      holdingsValue: "0",
      cashValue: "10202",
      totalValue: "10202",
      ...ZERO_FLOWS,
      fxEffect: "-90.909090909091", // 20 × 60 × (1/1.20 − 1/1.10)
      realisedGain: "200",
      costBasis: "0",
      marketPricedValue: "0",
      unpricedPositions: 0
    });
    expect(position(result, "2024-01-08")).toEqual({
      accountId: "acct-a",
      instrumentId: XYZ.id,
      date: "2024-01-08",
      quantity: "0",
      price: "60",
      priceCurrency: "USD",
      priceDate: "2024-01-08",
      priceSource: "MARKET",
      fxRate: GBP_PER_USD_AT_120,
      value: "0",
      tradeCash: "1000",
      income: "0",
      fees: "0",
      fxEffect: "-90.909090909091",
      realisedGain: "200",
      costBasis: "0",
      inKindFlow: "0"
    });
    const previous = result.portfolioDays.find((d) => d.date === "2024-01-07")!;
    const current = result.portfolioDays.find((d) => d.date === "2024-01-08")!;
    // 20 × ($60 − $57) at the previous day's 1/1.10
    expect(marketResidual(current, previous.totalValue).toFixed()).toBe("54.545454545455");
  });

  it("keeps cash-only days after the sale", () => {
    expect(day(result, "2024-01-10")).toMatchObject({ holdingsValue: "0", cashValue: "10202", totalValue: "10202", ...ZERO_FLOWS, fxEffect: "0" });
  });

  it("matches the provider split, raises no issues, and ties out exactly", () => {
    expect(result.issues).toEqual([]);
    expect(result.stats.splitCheck).toEqual({ matched: 1, missingInLedger: 0, missingInMarketData: 0 });
    expectConsistent(inputs, result);
  });

  it("without the ledger SPLIT row: SPLIT_MISSING_IN_LEDGER and VALUE_JUMP, ledger truth stands", () => {
    const broken = goldenInputs({ withLedgerSplit: false });
    const brokenResult = computeValuation(broken);
    const kinds = brokenResult.issues.map((i) => i.kind);
    expect(kinds).toContain("SPLIT_MISSING_IN_LEDGER");
    expect(kinds).toContain("VALUE_JUMP");
    const missing = brokenResult.issues.find((i) => i.kind === "SPLIT_MISSING_IN_LEDGER")!;
    expect(missing).toMatchObject({ severity: "error", accountId: "acct-a", instrumentId: XYZ.id, date: "2024-01-04" });
    expect(missing.detail).toMatchObject({ ratio: "2", quantityBefore: "10" });
    expect(brokenResult.issues.find((i) => i.kind === "VALUE_JUMP")).toMatchObject({ date: "2024-01-04", severity: "warn" });
    // 10 pre-split shares at the raw post-split close: the value is wrong by the factor, as flagged.
    expect(position(brokenResult, "2024-01-04")).toMatchObject({ quantity: "10", value: "509.090909090909" });
    // Selling 20 of 10 leaves the ledger oversold.
    expect(kinds).toContain("NEGATIVE_QUANTITY");
    expectConsistent(broken, brokenResult);
  });
});

describe("computeValuation: further cases", () => {
  it("TRANSFER_IN with shares is an external flow at market value", () => {
    const inputs = buildInputs({
      transactions: [tx({ date: "2024-03-01", type: "TRANSFER_IN", instrument: LDN, currency: "GBX", quantity: "100", amount: "0" })],
      valuationDate: "2024-03-02",
      links: new Map([[LDN.id, link("mkt-LDN", "GBX")]]),
      prices: new Map([["mkt-LDN", closes({ "2024-03-01": "250", "2024-03-02": "260" })]])
    });
    const result = computeValuation(inputs);
    expect(day(result, "2024-03-01")).toMatchObject({
      holdingsValue: "250",
      externalFlow: "250",
      deposits: "0",
      costBasis: "250",
      totalValue: "250"
    });
    expect(position(result, "2024-03-01")).toMatchObject({ inKindFlow: "250", priceCurrency: "GBX", price: "250", fxRate: "1", costBasis: "250" });
    expect(day(result, "2024-03-02")).toMatchObject({ holdingsValue: "260", externalFlow: "0" });
    expect(result.issues.map((i) => i.kind)).toEqual(["IN_KIND_TRANSFER"]);
    expect(result.issues[0]).toMatchObject({ severity: "info", date: "2024-03-01", instrumentId: LDN.id });
    expectConsistent(inputs, result);
  });

  it("TRANSFER_OUT with shares is an outflow at market value with no realised gain", () => {
    const inputs = buildInputs({
      transactions: [
        tx({ date: "2024-03-01", type: "DEPOSIT", amount: "1000" }),
        tx({ date: "2024-03-01", type: "BUY", instrument: LDN, currency: "GBX", quantity: "100", price: "250", amount: "-25000" }),
        tx({ date: "2024-03-02", type: "TRANSFER_OUT", instrument: LDN, currency: "GBX", quantity: "-40", amount: "0" })
      ],
      valuationDate: "2024-03-02",
      links: new Map([[LDN.id, link("mkt-LDN", "GBX")]]),
      prices: new Map([["mkt-LDN", closes({ "2024-03-01": "250", "2024-03-02": "300" })]])
    });
    const result = computeValuation(inputs);
    expect(position(result, "2024-03-02")).toMatchObject({ quantity: "60", value: "180", inKindFlow: "-120", realisedGain: "0", costBasis: "150" });
    expect(day(result, "2024-03-02")).toMatchObject({ externalFlow: "-120", withdrawals: "0", realisedGain: "0" });
    expectConsistent(inputs, result);
  });

  it("a short position's sale and cover are realised, and no cost carries into a later long position", () => {
    const OPTION = { id: "inst-opt", name: "XYZ 20JUN25 2 P", symbol: null, currency: "GBP" };
    const inputs = buildInputs({
      transactions: [
        tx({ date: "2024-03-01", type: "DEPOSIT", amount: "1000" }),
        tx({ date: "2024-03-01", type: "SELL", instrument: OPTION, quantity: "-100", price: "2", amount: "200" }),
        tx({ date: "2024-03-04", type: "BUY", instrument: OPTION, quantity: "100", price: "1", amount: "-100" }),
        tx({ date: "2024-03-05", type: "BUY", instrument: OPTION, quantity: "100", price: "1", amount: "-100" })
      ],
      valuationDate: "2024-03-05"
    });
    const result = computeValuation(inputs);
    expect(day(result, "2024-03-01")).toMatchObject({ realisedGain: "200", costBasis: "0" });
    expect(day(result, "2024-03-04")).toMatchObject({ realisedGain: "-100", costBasis: "0" });
    expect(day(result, "2024-03-05")).toMatchObject({ realisedGain: "0", costBasis: "100" });
    expect(position(result, "2024-03-05")).toMatchObject({ quantity: "100", costBasis: "100" });
    expect(computeLedgerHoldings(inputs.transactions).holdings[0]).toMatchObject({ quantity: D(100), bookCost: D(100) });
  });

  it("a negative adjustment that takes a long position through zero leaves no cost, even when a purchase reopens it that day", () => {
    const FUND = { id: "inst-fund", name: "Synthetic Fund", symbol: null, currency: "GBP" };
    const inputs = buildInputs({
      transactions: [
        tx({ date: "2024-03-01", type: "DEPOSIT", amount: "1000" }),
        tx({ date: "2024-03-01", type: "BUY", instrument: FUND, quantity: "10", price: "50", amount: "-500" }),
        // Through zero to a short of 2: the long is exhausted.
        tx({ date: "2024-03-04", type: "ADJUSTMENT", instrument: FUND, quantity: "-12", amount: "0" }),
        // The same day a purchase covers the short and opens a long of 3.
        tx({ date: "2024-03-04", type: "BUY", instrument: FUND, quantity: "5", price: "20", amount: "-100" }),
        // Another adjustment through zero on a later day, then a purchase on the next.
        tx({ date: "2024-03-05", type: "ADJUSTMENT", instrument: FUND, quantity: "-3", amount: "0" }),
        tx({ date: "2024-03-06", type: "BUY", instrument: FUND, quantity: "1", price: "30", amount: "-30" })
      ],
      valuationDate: "2024-03-06"
    });
    const result = computeValuation(inputs);
    // 100 paid for 5, 2 of which covered the short: 60 is the cost of the 3 held.
    expect(position(result, "2024-03-04")).toMatchObject({ quantity: "3", costBasis: "60" });
    expect(position(result, "2024-03-06")).toMatchObject({ quantity: "1", costBasis: "30" });
    expect(computeLedgerHoldings(inputs.transactions).holdings[0]).toMatchObject({ quantity: D(1), bookCost: D(30) });
    expectConsistent(inputs, result);
  });

  it("INTEREST and FEE rows hit income and fees; embedded trade fees convert at the trade's fxRate", () => {
    const inputs = buildInputs({
      transactions: [
        tx({ date: "2024-02-01", type: "DEPOSIT", amount: "1000" }),
        tx({ date: "2024-02-01", type: "INTEREST", amount: "0.45" }),
        tx({ date: "2024-02-01", type: "FEE", amount: "-1.50" }),
        tx({ date: "2024-02-01", type: "TAX", amount: "0.25" }),
        tx({ date: "2024-02-01", type: "BUY", instrument: XYZ, currency: "USD", quantity: "1", price: "100", amount: "-101.25", fees: "1.25", fxRate: "1.25" })
      ],
      valuationDate: "2024-02-01",
      links: new Map([[XYZ.id, link("mkt-XYZ", "USD")]]),
      prices: new Map([["mkt-XYZ", closes({ "2024-02-01": "100" })]]),
      fxRows: fxRows({ "2024-02-01": { GBP: "1", USD: "1.25" } })
    });
    const result = computeValuation(inputs);
    expect(day(result, "2024-02-01")).toMatchObject({
      interest: "0.45",
      fees: "2.75", // 1.50 FEE + 0.25 TAX refund as a magnitude + 1.25 USD / 1.25 embedded
      deposits: "1000",
      holdingsValue: "80",
      cashValue: "918.2"
    });
    expect(position(result, "2024-02-01")).toMatchObject({ fees: "1", tradeCash: "-81", costBasis: "81" });
    expectConsistent(inputs, result);
  });

  it("UNKNOWN rows are counted and change nothing", () => {
    const inputs = buildInputs({
      transactions: [
        tx({ date: "2024-02-01", type: "DEPOSIT", amount: "100" }),
        tx({ date: "2024-02-01", type: "UNKNOWN", amount: "55" }),
        tx({ date: "2024-02-02", type: "UNKNOWN", amount: "0" })
      ],
      valuationDate: "2024-02-02"
    });
    const result = computeValuation(inputs);
    const unknown = result.issues.find((i) => i.kind === "UNKNOWN_TRANSACTION");
    expect(unknown).toMatchObject({ accountId: "acct-a", date: "2024-02-01", severity: "warn" });
    expect(unknown?.detail.count).toBe(2);
    expect(day(result, "2024-02-02")).toMatchObject({ totalValue: "100" });
    expectConsistent(inputs, result);
  });

  it("a London-day boundary assigns a 23:30Z trade to the next day in BST", () => {
    const inputs = buildInputs({
      transactions: [
        tx({ date: "2024-06-29", type: "DEPOSIT", amount: "500" }),
        tx({ at: "2024-06-30T23:30:00.000Z", type: "DEPOSIT", amount: "100" })
      ],
      valuationDate: "2024-07-01"
    });
    const result = computeValuation(inputs);
    expect(day(result, "2024-06-30")).toMatchObject({ deposits: "0", totalValue: "500" });
    expect(day(result, "2024-07-01")).toMatchObject({ deposits: "100", totalValue: "600" });
  });

  it("a multi-currency (non-T212) account keeps USD cash and earns FX effect on it", () => {
    const inputs = buildInputs({
      transactions: [
        tx({ date: "2024-01-02", type: "DEPOSIT", currency: "USD", amount: "1000", account: IBKR_ACCOUNT, accountId: "acct-ibkr" }),
        tx({ date: "2024-01-03", type: "INTEREST", currency: "USD", amount: "11", account: IBKR_ACCOUNT, accountId: "acct-ibkr" })
      ],
      valuationDate: "2024-01-03",
      fxRows: fxRows({ "2024-01-02": { GBP: "1", USD: "1.25" }, "2024-01-03": { GBP: "1", USD: "1.10" } })
    });
    const result = computeValuation(inputs);
    expect(day(result, "2024-01-02")).toMatchObject({ deposits: "800", cashValue: "800", fxEffect: "0" });
    expect(day(result, "2024-01-03")).toMatchObject({
      cashValue: "919.090909090909", // 1011 / 1.10
      interest: "10",
      fxEffect: "109.090909090909" // 1000 × (1/1.10 − 1/1.25)
    });
    expect(result.closing.cash).toEqual([{ accountId: "acct-ibkr", currency: "USD", balance: D(1011) }]);
    expect(checkDailyIdentity(result)).toEqual([]);
  });

  it("values a ledger with no market data from trade prices, flagging every point's provenance", () => {
    const inputs = buildInputs({
      transactions: [
        tx({ date: "2024-04-01", type: "DEPOSIT", amount: "2000" }),
        tx({ date: "2024-04-01", type: "BUY", instrument: LDN, currency: "GBX", quantity: "10", price: "100", amount: "-1000" }),
        tx({ date: "2024-04-03", type: "BUY", instrument: LDN, currency: "GBX", quantity: "10", price: "121", amount: "-1210" })
      ],
      valuationDate: "2024-05-10"
    });
    const result = computeValuation(inputs);
    expect(position(result, "2024-04-02")).toMatchObject({ price: "110", priceSource: "TRADE_INTERPOLATED", value: "11", priceDate: "2024-04-02" });
    expect(position(result, "2024-04-03")).toMatchObject({ price: "121", priceSource: "TRADE_INTERPOLATED", value: "24.2" });
    expect(position(result, "2024-05-10")).toMatchObject({ price: "121", priceSource: "TRADE_CARRIED", priceDate: "2024-04-03" });
    expect(result.positionDays.every((p) => p.priceSource !== "MARKET")).toBe(true);
    const carried = result.issues.find((i) => i.kind === "UNPRICED_POSITION");
    expect(carried).toMatchObject({ severity: "warn", date: "2024-05-04" }); // 31 days after the anchor
    expect(carried?.detail).toMatchObject({ reason: "CARRIED_LONG", maxCarriedDays: 37 });
    expect(result.issues.find((i) => i.kind === "UNRESOLVED_SYMBOL")).toMatchObject({ instrumentId: LDN.id, severity: "warn" });
    expect(result.stats.latestDay).toMatchObject({ marketPricedValue: "0", openPositions: 1 });
    expect(result.stats.instrumentsWithoutLink).toBe(1);
    expectConsistent(inputs, result);
  });

  it("counts a position with no price at all as zero and flags it UNPRICED", () => {
    const inputs = buildInputs({
      transactions: [tx({ date: "2024-04-01", type: "TRANSFER_IN", instrument: LDN, currency: "GBX", quantity: "10", amount: "0" })],
      valuationDate: "2024-04-02"
    });
    const result = computeValuation(inputs);
    expect(position(result, "2024-04-02")).toMatchObject({ priceSource: "UNPRICED", value: "0", price: null, fxRate: null });
    expect(day(result, "2024-04-02")).toMatchObject({ unpricedPositions: 1 });
    expect(result.issues.find((i) => i.kind === "UNPRICED_POSITION")).toMatchObject({ severity: "error" });
    expectConsistent(inputs, result);
  });

  it("an FX gap values the position at zero as UNPRICED and raises FX_MISSING", () => {
    const ibkr = { account: IBKR_ACCOUNT, accountId: "acct-ibkr" };
    const inputs = buildInputs({
      transactions: [
        tx({ ...ibkr, date: "2024-04-01", type: "DEPOSIT", amount: "1000" }),
        tx({ ...ibkr, date: "2024-04-01", type: "BUY", instrument: XYZ, currency: "USD", quantity: "1", price: "100", amount: "-100", fxRate: "1.25" })
      ],
      valuationDate: "2024-04-01",
      links: new Map([[XYZ.id, link("mkt-XYZ", "USD")]]),
      prices: new Map([["mkt-XYZ", closes({ "2024-04-01": "100" })]])
    });
    const result = computeValuation(inputs);
    expect(position(result, "2024-04-01")).toMatchObject({ priceSource: "UNPRICED", value: "0", price: "100", fxRate: null });
    expect(result.issues.map((i) => i.kind).sort()).toEqual(["FX_MISSING", "UNPRICED_POSITION"]);
    expectConsistent(inputs, result);
  });

  it("with no ECB rates at all, converts Trading 212 positions at the ledger's own rates and flags it", () => {
    const inputs = buildInputs({
      transactions: [
        tx({ date: "2024-04-01", type: "DEPOSIT", amount: "1000" }),
        tx({ date: "2024-04-01", type: "BUY", instrument: XYZ, currency: "USD", quantity: "2", price: "100", amount: "-200", fxRate: "1.25" }),
        tx({ date: "2024-04-04", type: "DIVIDEND", instrument: XYZ, currency: "USD", amount: "1.6", fxRate: "1.6" })
      ],
      valuationDate: "2024-04-05"
    });
    const result = computeValuation(inputs);
    expect(position(result, "2024-04-01")).toMatchObject({ priceSource: "TRADE_INTERPOLATED", value: "160", fxRate: "0.8" });
    expect(position(result, "2024-04-03")).toMatchObject({ priceSource: "TRADE_CARRIED", value: "160", fxEffect: "0" });
    // The dividend's own rate (1.6 USD per GBP) becomes the latest implied rate.
    expect(position(result, "2024-04-04")).toMatchObject({ value: "125", fxRate: "0.625", fxEffect: "-35" });
    expect(result.positionDays.every((p) => p.priceSource !== "UNPRICED")).toBe(true);
    const fxIssue = result.issues.find((i) => i.kind === "FX_STALE");
    expect(fxIssue).toMatchObject({ severity: "warn", date: "2024-04-01" });
    expect(fxIssue?.detail).toMatchObject({ currency: "USD", reason: "LEDGER_IMPLIED", days: 5, maxAgeDays: 2 });
    expect(result.issues.some((i) => i.kind === "FX_MISSING")).toBe(false);
    expectConsistent(inputs, result);
  });

  it("flags a stale FX rate and a stale market close", () => {
    const inputs = buildInputs({
      transactions: [
        tx({ date: "2024-04-01", type: "DEPOSIT", amount: "1000" }),
        tx({ date: "2024-04-01", type: "BUY", instrument: XYZ, currency: "USD", quantity: "1", price: "100", amount: "-100", fxRate: "1.25" })
      ],
      valuationDate: "2024-04-12",
      links: new Map([[XYZ.id, link("mkt-XYZ", "USD")]]),
      prices: new Map([["mkt-XYZ", closes({ "2024-04-01": "100" })]]),
      fxRows: fxRows({ "2024-04-01": { GBP: "1", USD: "1.25" } })
    });
    const result = computeValuation(inputs);
    expect(position(result, "2024-04-06")).toMatchObject({ priceSource: "MARKET" });
    expect(position(result, "2024-04-07")).toMatchObject({ priceSource: "MARKET_STALE" });
    const stale = result.issues.find((i) => i.kind === "STALE_MARKET_PRICE");
    expect(stale).toMatchObject({ date: "2024-04-07" });
    expect(stale?.detail).toMatchObject({ maxAgeDays: 11, days: 6 });
    const fx = result.issues.find((i) => i.kind === "FX_STALE");
    expect(fx).toMatchObject({ date: "2024-04-09" });
    expect(fx?.detail).toMatchObject({ currency: "USD", maxAgeDays: 11 });
    expect(result.latestPriceDate).toBeNull(); // the latest close used is stale
    expectConsistent(inputs, result);
  });

  it("uses a broker snapshot for price only, never quantity", () => {
    const inputs = buildInputs({
      transactions: [tx({ date: "2024-04-01", type: "BUY", instrument: LDN, currency: "GBX", quantity: "10", price: "100", amount: "-1000" })],
      valuationDate: "2024-04-03",
      snapshotAnchors: [{ instrumentId: LDN.id, date: "2024-04-03", price: D("150"), currency: "GBX" }]
    });
    const result = computeValuation(inputs);
    expect(position(result, "2024-04-03")).toMatchObject({ quantity: "10", price: "150", priceSource: "BROKER_SNAPSHOT", value: "15" });
    expectConsistent(inputs, result);
  });

  it("reports the newest fresh market close of open positions as latestPriceDate", () => {
    const inputs = buildInputs({
      transactions: [tx({ date: "2024-04-01", type: "BUY", instrument: LDN, currency: "GBX", quantity: "10", price: "100", amount: "-1000" })],
      valuationDate: "2024-04-07",
      links: new Map([[LDN.id, link("mkt-LDN", "GBX")]]),
      prices: new Map([["mkt-LDN", closes({ "2024-04-01": "100", "2024-04-05": "104" })]])
    });
    const result = computeValuation(inputs);
    expect(result.latestPriceDate).toBe("2024-04-05");
    expect(result.stats.latestDay).toMatchObject({ date: "2024-04-07", marketPricedValue: "10.4", totalValue: "0.4" });
  });

  it("returns an empty result for an empty ledger", () => {
    const result = computeValuation(buildInputs({ transactions: [], valuationDate: "2024-04-07" }));
    expect(result).toMatchObject({ fromDate: null, toDate: "2024-04-07", portfolioDays: [], positionDays: [], issues: [] });
  });
});
