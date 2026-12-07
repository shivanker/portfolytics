/**
 * WP31's two rules (a quote prices an instrument, a live rate converts a currency) and how the
 * resolvers apply them: only on the valuation date, never as a close or a daily rate. Synthetic
 * data only.
 */
import { describe, expect, it } from "vitest";
import { toLocalDate, toLocalTime, zonedInstant } from "@/lib/analytics/dates";
import { D, Decimal } from "@/lib/decimal";
import { buildFallbackAnchors } from "@/lib/valuation/fallback";
import { createFxResolver } from "@/lib/valuation/fx-resolver";
import { decideLiveRate, ecbFixingInstant, type ValuationLiveRate } from "@/lib/valuation/live-fx";
import { decideQuote, type ValuationQuote } from "@/lib/valuation/live-quote";
import { createPriceResolver } from "@/lib/valuation/price-resolver";
import { closes, fxRows, link, XYZ } from "./builders";

const ONE = new Decimal(1);
const noSplits = () => ONE;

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

const base = {
  date: "2026-12-07",
  valuationDate: "2026-12-07",
  quote: quote(),
  lastClose: { date: "2026-12-04", close: D("100") },
  listingCurrency: "USD",
  providerCurrency: true,
  splitFactor: noSplits
};

describe("the rule for using a quote", () => {
  it("prices the valuation date from a newer session's quote within the band", () => {
    expect(decideQuote(base)).toEqual({ use: true, price: D("103.25"), sessionDate: "2026-12-07" });
  });

  it("gives the first rule that fails as the reason", () => {
    expect(decideQuote({ ...base, date: "2026-12-06" })).toEqual({ use: false, reason: "NOT_VALUATION_DATE" });
    expect(decideQuote({ ...base, quote: null })).toEqual({ use: false, reason: "NO_QUOTE" });
    expect(decideQuote({ ...base, lastClose: null })).toEqual({ use: false, reason: "NO_CLOSE" });
    // Once the session's close is stored it wins.
    expect(decideQuote({ ...base, lastClose: { date: "2026-12-07", close: D("103") } })).toEqual({ use: false, reason: "NOT_NEWER" });
    // A Tokyo Monday while the user's date is still Sunday.
    expect(decideQuote({ ...base, date: "2026-12-06", valuationDate: "2026-12-06", quote: quote({ sessionDate: "2026-12-07" }) })).toEqual({ use: false, reason: "AFTER_DATE" });
    expect(decideQuote({ ...base, date: "2026-12-13", valuationDate: "2026-12-13", quote: quote({ sessionDate: "2026-12-07" }) })).toEqual({ use: false, reason: "TOO_OLD" });
    expect(decideQuote({ ...base, quote: quote({ currencyRaw: "EUR" }) })).toEqual({ use: false, reason: "CURRENCY" });
    expect(decideQuote({ ...base, quote: quote({ price: D("70") }) })).toEqual({ use: false, reason: "OUT_OF_BAND" });
  });

  it("keeps a quote six days later only while it is within the fresh-close window", () => {
    expect(decideQuote({ ...base, date: "2026-12-12", valuationDate: "2026-12-12" })).toMatchObject({ use: true });
  });

  it("reads pence as pence, and a quote without a currency only for a currency the provider stated", () => {
    const gbx = { ...base, listingCurrency: "GBX", lastClose: { date: "2026-12-04", close: D("1000") } };
    expect(decideQuote({ ...gbx, quote: quote({ currencyRaw: "GBp", price: D("1010") }) })).toMatchObject({ use: true });
    expect(decideQuote({ ...gbx, quote: quote({ currencyRaw: "GBP", price: D("1010") }) })).toEqual({ use: false, reason: "CURRENCY" });
    expect(decideQuote({ ...base, quote: quote({ currencyRaw: null }) })).toMatchObject({ use: true });
    expect(decideQuote({ ...base, providerCurrency: false, quote: quote({ currencyRaw: null }) })).toEqual({ use: false, reason: "CURRENCY" });
  });

  it("keeps the band strictly: 0.7 and 1/0.7 of the last close are set aside", () => {
    expect(decideQuote({ ...base, quote: quote({ price: D("70.0001") }) })).toMatchObject({ use: true });
    expect(decideQuote({ ...base, quote: quote({ price: D("70") }) })).toMatchObject({ use: false, reason: "OUT_OF_BAND" });
    expect(decideQuote({ ...base, quote: quote({ price: D(100).div(0.7).minus("0.0001") }) })).toMatchObject({ use: true });
    expect(decideQuote({ ...base, quote: quote({ price: D(100).div(0.7) }) })).toMatchObject({ use: false, reason: "OUT_OF_BAND" });
  });

  it("compares across a known split, and divides by a split after the quote's session", () => {
    // A 2-for-1 split on the quote's session: the close carried to it is 50.
    const onSession = (from: string, to: string) => (from < "2026-12-07" && to >= "2026-12-07" ? D(2) : ONE);
    expect(decideQuote({ ...base, quote: quote({ price: D("51") }), splitFactor: onSession })).toEqual({ use: true, price: D("51"), sessionDate: "2026-12-07" });
    // The quote's session is before a split that took effect by the valuation date.
    const afterSession = (from: string, to: string) => (from < "2026-12-08" && to >= "2026-12-08" ? D(2) : ONE);
    expect(decideQuote({ ...base, date: "2026-12-08", valuationDate: "2026-12-08", splitFactor: afterSession })).toEqual({ use: true, price: D("51.625"), sessionDate: "2026-12-07" });
  });
});

const daily = { date: "2026-12-07", rate: D("1.05") };
function live(over: Partial<ValuationLiveRate> = {}): ValuationLiveRate {
  return { quote: "USD", rate: D("1.06"), quotedAt: new Date("2026-12-07T15:41:59Z"), sessionEnd: new Date("2026-12-07T23:59:00Z"), ...over };
}
const rateBase = { date: "2026-12-07", valuationDate: "2026-12-07", timeZone: "Europe/London", live: live(), daily };

describe("the rule for using a live rate", () => {
  it("fixes the daily rate at 14:15 Frankfurt time, summer time included", () => {
    expect(ecbFixingInstant("2026-12-07").toISOString()).toBe("2026-12-07T13:15:00.000Z");
    expect(ecbFixingInstant("2026-07-07").toISOString()).toBe("2026-07-07T12:15:00.000Z");
  });

  it("converts the valuation date at a live rate that traded that day after the newest daily fixing, within the band", () => {
    expect(decideLiveRate(rateBase)).toEqual({ use: true, rate: D("1.06") });
  });

  it("gives the first rule that fails as the reason", () => {
    expect(decideLiveRate({ ...rateBase, date: "2026-12-06" })).toEqual({ use: false, reason: "NOT_VALUATION_DATE" });
    expect(decideLiveRate({ ...rateBase, live: null })).toEqual({ use: false, reason: "NO_LIVE_RATE" });
    // Friday evening's rate on Saturday keeps Friday's daily rate.
    expect(decideLiveRate({ ...rateBase, date: "2026-12-05", valuationDate: "2026-12-05", live: live({ quotedAt: new Date("2026-12-04T21:55:00Z") }), daily: { date: "2026-12-04", rate: D("1.05") } })).toEqual({
      use: false,
      reason: "NOT_TODAY"
    });
    expect(decideLiveRate({ ...rateBase, daily: null })).toEqual({ use: false, reason: "NO_DAILY_RATE" });
    // Today's daily rate, fixed after the live rate traded, is the newer of the two.
    expect(decideLiveRate({ ...rateBase, live: live({ quotedAt: new Date("2026-12-07T13:15:00Z") }) })).toEqual({ use: false, reason: "OLDER_THAN_DAILY" });
    expect(decideLiveRate({ ...rateBase, live: live({ quotedAt: new Date("2026-12-07T13:15:01Z") }) })).toMatchObject({ use: true });
    expect(decideLiveRate({ ...rateBase, live: live({ rate: D("0.945") }) })).toEqual({ use: false, reason: "OUT_OF_BAND" });
    expect(decideLiveRate({ ...rateBase, live: live({ rate: D("1.05").div(0.9) }) })).toEqual({ use: false, reason: "OUT_OF_BAND" });
  });

  it("tells the trading day in the user's valuation time zone", () => {
    // 23:30 London on the 6th is the 7th in Tokyo.
    const lateSunday = live({ quotedAt: new Date("2026-12-06T23:30:00Z") });
    const sundayDaily = { date: "2026-12-04", rate: D("1.05") };
    expect(decideLiveRate({ date: "2026-12-07", valuationDate: "2026-12-07", timeZone: "Asia/Tokyo", live: lateSunday, daily: sundayDaily })).toMatchObject({ use: true });
    expect(decideLiveRate({ date: "2026-12-07", valuationDate: "2026-12-07", timeZone: "Europe/London", live: lateSunday, daily: sundayDaily })).toEqual({ use: false, reason: "NOT_TODAY" });
  });
});

describe("zone-local times", () => {
  it("reads an instant's wall-clock time in a zone, and finds the instant a wall clock reads", () => {
    expect(toLocalTime(new Date("2026-12-07T15:42:59Z"), "Europe/London")).toBe("15:42");
    expect(toLocalTime(new Date("2026-07-07T15:42:00Z"), "Europe/London")).toBe("16:42");
    expect(toLocalTime(new Date("2026-12-07T15:42:00Z"), "America/New_York")).toBe("10:42");
    expect(zonedInstant("2026-12-07", 14, 15, "Europe/Berlin").toISOString()).toBe("2026-12-07T13:15:00.000Z");
    expect(zonedInstant("2026-06-01", 9, 30, "America/New_York").toISOString()).toBe("2026-06-01T13:30:00.000Z");
    expect(zonedInstant("2026-12-07", 0, 0, "Asia/Tokyo").toISOString()).toBe("2026-12-06T15:00:00.000Z");
  });

  it("takes the earlier instant in a repeated hour, and an hour later in a skipped one", () => {
    // London's clocks go back at 02:00 on 25 Oct 2026 (01:30 happens twice) and forward at 01:00 on 29 Mar 2026.
    expect(zonedInstant("2026-10-25", 1, 30, "Europe/London").toISOString()).toBe("2026-10-25T00:30:00.000Z");
    expect(zonedInstant("2026-03-29", 1, 30, "Europe/London").toISOString()).toBe("2026-03-29T01:30:00.000Z");
    for (const [date, h, m, zone] of [
      ["2026-12-07", 14, 15, "Europe/Berlin"],
      ["2026-07-07", 14, 15, "Europe/Berlin"],
      ["2026-12-07", 23, 59, "Pacific/Auckland"]
    ] as const) {
      const at = zonedInstant(date, h, m, zone);
      expect(toLocalDate(at, zone)).toBe(date);
      expect(toLocalTime(at, zone)).toBe(`${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`);
    }
  });
});

describe("live crosses in the FX resolver", () => {
  const rows = fxRows({ "2026-12-04": { GBP: "0.84", USD: "1.05", CHF: "0.93" } });
  const rates = new Map<string, ValuationLiveRate>([
    ["GBP", live({ quote: "GBP", rate: D("0.85") })],
    ["USD", live({ quote: "USD", rate: D("1.06") })],
    ["CHF", live({ quote: "CHF", rate: D("1.5") })] // out of band
  ]);
  const resolver = () => createFxResolver(rows, "EUR", [], { rates, valuationDate: "2026-12-07", timeZone: "Europe/London" });

  it("crosses at the live legs on the valuation date when every leg that is not EUR passes, and records them", () => {
    const fx = resolver();
    expect(fx.rate("USD", "GBP", "2026-12-07")).toEqual({ rate: D("0.85").div("1.06"), rateDate: "2026-12-07", stale: false, source: "LIVE" });
    expect(fx.rate("EUR", "GBP", "2026-12-07")).toMatchObject({ rate: D("0.85"), source: "LIVE" });
    // Pence: the minor unit is divided first.
    expect(fx.convert(D("100"), "GBX", "USD", "2026-12-07")?.value).toEqual(D("1").times(D("1.06").div("0.85")));
    expect([...fx.liveUsed().keys()].sort()).toEqual(["GBP", "USD"]);
    expect(fx.liveSetAside().size).toBe(0);
  });

  it("uses both daily legs when any leg is set aside, and every earlier day exactly as without live rates", () => {
    const fx = resolver();
    expect(fx.rate("CHF", "GBP", "2026-12-07")).toMatchObject({ rate: D("0.84").div("0.93"), rateDate: "2026-12-04", source: "ECB" });
    expect([...fx.liveSetAside()]).toEqual([["CHF", "OUT_OF_BAND"]]);
    // GBP passed but no cross used it.
    expect(fx.liveUsed().size).toBe(0);
    const daily = createFxResolver(rows, "EUR");
    for (const date of ["2026-12-04", "2026-12-05", "2026-12-06"]) expect(fx.rate("USD", "GBP", date)).toEqual(daily.rate("USD", "GBP", date));
    expect(fx.liveDecision("USD", "2026-12-06")).toEqual({ use: false, reason: "NOT_VALUATION_DATE" });
    expect(fx.liveDecision("EUR", "2026-12-07")).toBeNull();
  });
});

describe("the price resolver's quote step", () => {
  const usd = new Map([[XYZ.id, { ...link("mkt-XYZ", "USD"), quoteCurrencyFromProvider: true }]]);
  const prices = new Map([["mkt-XYZ", closes({ "2026-12-03": "99", "2026-12-04": "100" })]]);
  const fallback = buildFallbackAnchors({ transactions: [], dates: [], snapshotAnchors: [], splits: new Map(), fx: createFxResolver([], "EUR") });
  const resolver = (q: ValuationQuote | null, valuationDate = "2026-12-07") =>
    createPriceResolver({ links: usd, prices, fallback, quotes: q ? new Map([["mkt-XYZ", q]]) : new Map(), valuationDate });

  it("prices the valuation date from the quote as MARKET_LIVE, dated its session, with its times", () => {
    expect(resolver(quote()).priceOn(XYZ.id, "2026-12-07")).toEqual({
      price: D("103.25"),
      currency: "USD",
      priceDate: "2026-12-07",
      source: "MARKET_LIVE",
      marketAgeDays: 0,
      live: { quotedAt: new Date("2026-12-07T15:42:10Z"), sessionEnd: new Date("2026-12-07T21:00:00Z"), delayed: false }
    });
  });

  it("prices every other day from closes as before, and keeps the close when the quote is set aside", () => {
    const r = resolver(quote());
    expect(r.priceOn(XYZ.id, "2026-12-06")).toMatchObject({ price: D("100"), source: "MARKET", priceDate: "2026-12-04" });
    expect(r.priceOn(XYZ.id, "2026-12-06")).not.toHaveProperty("quoteSetAside");
    const far = resolver(quote({ price: D("200") })).priceOn(XYZ.id, "2026-12-07");
    expect(far).toMatchObject({ price: D("100"), source: "MARKET", quoteSetAside: "OUT_OF_BAND" });
    expect(resolver(null).priceOn(XYZ.id, "2026-12-07")).not.toHaveProperty("quoteSetAside");
    // The next day the quote's own day is valued from its close, or carried: never from the quote.
    expect(resolver(quote(), "2026-12-08").priceOn(XYZ.id, "2026-12-07")).toMatchObject({ source: "MARKET", priceDate: "2026-12-04" });
  });

  it("explains the quote's decision inside the market step", () => {
    expect(resolver(quote({ price: D("200") })).explain(XYZ.id, "2026-12-07").market).toMatchObject({
      used: true,
      closeDate: "2026-12-04",
      quote: { decision: "OUT_OF_BAND", price: null, sessionDate: "2026-12-07" }
    });
    expect(resolver(quote()).explain(XYZ.id, "2026-12-07").market).toMatchObject({ quote: { decision: "USED", price: D("103.25") } });
    expect(resolver(quote()).explain(XYZ.id, "2026-12-07").market).not.toHaveProperty("live");
  });
});
