/**
 * The engine with live quotes and rates (WP31): the valuation date's figures use them under the
 * two rules, every earlier day is valued exactly as without them, and the build records which it
 * used. Synthetic data only.
 */
import { describe, expect, it } from "vitest";
import { D, Decimal } from "@/lib/decimal";
import { computeValuation } from "@/lib/valuation/engine";
import type { ValuationInputs } from "@/lib/valuation/inputs";
import type { ValuationLiveRate } from "@/lib/valuation/live-fx";
import type { ValuationQuote } from "@/lib/valuation/live-quote";
import { buildInputs, closes, fxRows, IBKR_ACCOUNT, link, tx, XYZ } from "./builders";

const IBKR = { account: IBKR_ACCOUNT, accountId: "acct-ibkr" };
const CHF_CO = { id: "inst-chf", name: "Alpine Co", symbol: "ALP", currency: "CHF" };

function quote(over: Partial<ValuationQuote> = {}): ValuationQuote {
  return {
    marketSymbolId: "mkt-XYZ",
    price: D("103.25"),
    currencyRaw: "USD",
    quotedAt: new Date("2026-12-07T15:42:10Z"),
    sessionDate: "2026-12-07",
    sessionEnd: new Date("2026-12-07T21:00:00Z"),
    delayed: false,
    ...over
  };
}

function rate(currency: string, value: string, quotedAt = "2026-12-07T15:41:59Z"): [string, ValuationLiveRate] {
  return [currency, { quote: currency, rate: D(value), quotedAt: new Date(quotedAt), sessionEnd: new Date("2026-12-07T23:59:00Z") }];
}

/** USD cash and ten XYZ shares in a GBP account, closes to Friday 4 Dec, valued on Monday 7 Dec. */
function inputs(over: Partial<ValuationInputs> = {}): ValuationInputs {
  return buildInputs({
    transactions: [
      tx({ ...IBKR, date: "2026-12-01", type: "DEPOSIT", currency: "USD", amount: "2000" }),
      tx({ ...IBKR, date: "2026-12-01", type: "BUY", instrument: XYZ, currency: "USD", quantity: "10", price: "100", amount: "-1000" })
    ],
    valuationDate: "2026-12-07",
    links: new Map([[XYZ.id, link("mkt-XYZ", "USD")]]),
    prices: new Map([["mkt-XYZ", closes({ "2026-12-01": "100", "2026-12-04": "100" })]]),
    fxRows: fxRows({ "2026-12-01": { GBP: "0.84", USD: "1.05" }, "2026-12-04": { GBP: "0.84", USD: "1.05" } }),
    quotes: new Map([["mkt-XYZ", quote()]]),
    liveRates: new Map([rate("GBP", "0.85"), rate("USD", "1.06")]),
    ...over
  });
}

const day = (result: ReturnType<typeof computeValuation>, date: string) => result.portfolioDays.find((d) => d.date === date)!;
const position = (result: ReturnType<typeof computeValuation>, date: string, instrumentId = XYZ.id) => result.positionDays.find((p) => p.date === date && p.instrumentId === instrumentId)!;
const LIVE_USD = D("0.85").div("1.06");

describe("a build with live quotes and rates", () => {
  it("values the valuation date's position from the quote at the live rate, as market-priced", () => {
    const result = computeValuation(inputs());
    const row = position(result, "2026-12-07");
    expect(row.priceSource).toBe("MARKET_LIVE");
    expect(row.price).toEqual(D("103.25"));
    expect(row.priceDate).toBe("2026-12-07");
    expect(row.fxRate!.toFixed(10)).toBe(LIVE_USD.toFixed(10));
    expect(row.value.toFixed(6)).toBe(D("1032.5").times(LIVE_USD).toFixed(6));
    expect(day(result, "2026-12-07").marketPricedValue.toFixed(6)).toBe(row.value.toFixed(6));
    expect(result.latestPriceDate).toBe("2026-12-07");
    expect(result.stats.positionDaysBySource.MARKET_LIVE).toBe(1);
  });

  it("converts foreign cash on the valuation date at the live rate", () => {
    const result = computeValuation(inputs());
    expect(day(result, "2026-12-07").cashValue.toFixed(6)).toBe(D("1000").times(LIVE_USD).toFixed(6));
  });

  it("values every earlier day exactly as a build without live data does", () => {
    const withLive = computeValuation(inputs());
    const without = computeValuation(inputs({ quotes: new Map(), liveRates: new Map() }));
    const before = (r: typeof withLive) => ({
      portfolio: r.portfolioDays.filter((d) => d.date < "2026-12-07"),
      positions: r.positionDays.filter((p) => p.date < "2026-12-07")
    });
    expect(before(withLive)).toEqual(before(without));
    expect(without.liveQuotes).toEqual([]);
    expect(without.liveFx).toEqual([]);
    expect(without.stats.positionDaysBySource).not.toHaveProperty("MARKET_LIVE");
    expect(position(without, "2026-12-07")).toMatchObject({ priceSource: "MARKET", priceDate: "2026-12-04" });
  });

  it("records each live quote once per instrument and each live rate once per currency, the base included", () => {
    const result = computeValuation(
      inputs({
        transactions: [
          tx({ ...IBKR, date: "2026-12-01", type: "DEPOSIT", currency: "USD", amount: "2000" }),
          tx({ ...IBKR, date: "2026-12-01", type: "BUY", instrument: XYZ, currency: "USD", quantity: "10", price: "100", amount: "-1000" }),
          tx({ account: IBKR_ACCOUNT, accountId: "acct-ibkr-2", date: "2026-12-01", type: "DEPOSIT", currency: "USD", amount: "2000" }),
          tx({ account: IBKR_ACCOUNT, accountId: "acct-ibkr-2", date: "2026-12-01", type: "BUY", instrument: XYZ, currency: "USD", quantity: "5", price: "100", amount: "-500" })
        ]
      })
    );
    expect(result.liveQuotes).toEqual([{ instrumentId: XYZ.id, quotedAt: "2026-12-07T15:42:10.000Z", sessionEnd: "2026-12-07T21:00:00.000Z", delayed: false }]);
    expect(result.liveFx).toEqual([
      { currency: "GBP", perEuro: "0.85", quotedAt: "2026-12-07T15:41:59.000Z", sessionEnd: "2026-12-07T23:59:00.000Z" },
      { currency: "USD", perEuro: "1.06", quotedAt: "2026-12-07T15:41:59.000Z", sessionEnd: "2026-12-07T23:59:00.000Z" }
    ]);
  });

  it("lists no base leg for a euro base, and only the currencies a conversion used", () => {
    const result = computeValuation(inputs({ baseCurrency: "EUR", liveRates: new Map([rate("GBP", "0.85"), rate("USD", "1.06"), rate("CHF", "0.94")]) }));
    expect(result.liveFx.map((r) => r.currency)).toEqual(["USD"]);
  });

  it("uses daily rates for both legs when the base's live rate is set aside", () => {
    const result = computeValuation(inputs({ liveRates: new Map([rate("GBP", "0.5"), rate("USD", "1.06")]) }));
    expect(position(result, "2026-12-07").fxRate!.toFixed(10)).toBe(D("0.84").div("1.05").toFixed(10));
    expect(result.liveFx).toEqual([]);
    expect(result.issues.filter((i) => i.kind === "LIVE_DATA_SET_ASIDE").map((i) => i.detail.currency)).toEqual(["GBP"]);
  });

  it("the next day values the quote's day from closes and the daily rate, and keeps a quote of a session whose close is not stored", () => {
    const next = computeValuation(inputs({ valuationDate: "2026-12-08", fxRows: fxRows({ "2026-12-01": { GBP: "0.84", USD: "1.05" }, "2026-12-04": { GBP: "0.84", USD: "1.05" }, "2026-12-07": { GBP: "0.845", USD: "1.055" } }) }));
    expect(position(next, "2026-12-07")).toMatchObject({ priceSource: "MARKET", priceDate: "2026-12-04" });
    expect(position(next, "2026-12-07").fxRate!.toFixed(10)).toBe(D("0.845").div("1.055").toFixed(10));
    // On the 8th Monday's quote still stands in for Monday's close, at Monday's daily rate (the live rate traded on the 7th).
    expect(position(next, "2026-12-08")).toMatchObject({ priceSource: "MARKET_LIVE", priceDate: "2026-12-07" });
    expect(next.liveFx).toEqual([]);
    // Once Monday's close is stored it wins.
    const stored = computeValuation(inputs({ valuationDate: "2026-12-08", prices: new Map([["mkt-XYZ", closes({ "2026-12-01": "100", "2026-12-04": "100", "2026-12-07": "103" })]]) }));
    expect(position(stored, "2026-12-08")).toMatchObject({ priceSource: "MARKET", priceDate: "2026-12-07", price: D("103") });
    expect(stored.liveQuotes).toEqual([]);
  });

  it("prefers today's daily rate once it was fixed after the live rate traded, and a later live rate over it", () => {
    const todayDaily = fxRows({ "2026-12-01": { GBP: "0.84", USD: "1.05" }, "2026-12-07": { GBP: "0.845", USD: "1.055" } });
    const early = computeValuation(inputs({ fxRows: todayDaily, liveRates: new Map([rate("GBP", "0.85", "2026-12-07T11:00:00Z"), rate("USD", "1.06", "2026-12-07T11:00:00Z")]) }));
    expect(position(early, "2026-12-07").fxRate!.toFixed(10)).toBe(D("0.845").div("1.055").toFixed(10));
    expect(early.liveFx).toEqual([]);
    // Older than the daily rate is not a reason to tell the user.
    expect(early.issues.filter((i) => i.kind === "LIVE_DATA_SET_ASIDE")).toEqual([]);
    const late = computeValuation(inputs({ fxRows: todayDaily }));
    expect(position(late, "2026-12-07").fxRate!.toFixed(10)).toBe(LIVE_USD.toFixed(10));
  });

  it("raises a set-aside issue only for an instrument held and a currency needed on the valuation date", () => {
    const result = computeValuation(
      inputs({
        transactions: [
          tx({ ...IBKR, date: "2026-12-01", type: "DEPOSIT", currency: "USD", amount: "2000" }),
          tx({ ...IBKR, date: "2026-12-01", type: "BUY", instrument: XYZ, currency: "USD", quantity: "10", price: "100", amount: "-1000" }),
          tx({ ...IBKR, date: "2026-12-04", type: "SELL", instrument: XYZ, currency: "USD", quantity: "-10", price: "100", amount: "1000" })
        ],
        quotes: new Map([["mkt-XYZ", quote({ price: D("200") })]]),
        liveRates: new Map([rate("GBP", "0.85"), rate("USD", "1.06"), rate("CHF", "2")])
      })
    );
    expect(result.issues.filter((i) => i.kind === "LIVE_DATA_SET_ASIDE")).toEqual([]);
    expect(result.liveQuotes).toEqual([]);
    // Sold on the valuation date: its quote is looked at for the day's trade, but nothing is held.
    const soldToday = computeValuation(
      inputs({
        transactions: [
          tx({ ...IBKR, date: "2026-12-01", type: "DEPOSIT", currency: "USD", amount: "2000" }),
          tx({ ...IBKR, date: "2026-12-01", type: "BUY", instrument: XYZ, currency: "USD", quantity: "10", price: "100", amount: "-1000" }),
          tx({ ...IBKR, date: "2026-12-07", type: "SELL", instrument: XYZ, currency: "USD", quantity: "-10", price: "100", amount: "1000" })
        ],
        quotes: new Map([["mkt-XYZ", quote({ price: D("200") })]])
      })
    );
    expect(soldToday.issues.filter((i) => i.kind === "LIVE_DATA_SET_ASIDE")).toEqual([]);
  });

  it("keeps a listing's quote off an instrument whose quote is in another currency than its listing", () => {
    const result = computeValuation(
      inputs({
        transactions: [
          tx({ ...IBKR, date: "2026-12-01", type: "DEPOSIT", currency: "CHF", amount: "2000" }),
          tx({ ...IBKR, date: "2026-12-01", type: "BUY", instrument: CHF_CO, currency: "CHF", quantity: "10", price: "50", amount: "-500" })
        ],
        links: new Map([[CHF_CO.id, link("mkt-ALP", "CHF")]]),
        prices: new Map([["mkt-ALP", closes({ "2026-12-04": "50" })]]),
        fxRows: fxRows({ "2026-12-01": { GBP: "0.84", CHF: "0.93" } }),
        quotes: new Map([["mkt-ALP", quote({ marketSymbolId: "mkt-ALP", price: D("51"), currencyRaw: "EUR" })]])
      })
    );
    expect(position(result, "2026-12-07", CHF_CO.id)).toMatchObject({ priceSource: "MARKET", priceDate: "2026-12-04" });
    expect(new Decimal(position(result, "2026-12-07", CHF_CO.id).price!).toFixed()).toBe("50");
  });
});
