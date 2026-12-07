import { describe, expect, it } from "vitest";
import { D } from "@/lib/decimal";
import { createFxResolver } from "@/lib/valuation/fx-resolver";
import { buildBaseCurrencySeries } from "@/lib/valuation/reference-series";
import { closes, fxRows } from "./builders";

const fx = createFxResolver(fxRows({ "2024-01-01": { GBP: "0.8", USD: "1.0" }, "2024-01-04": { GBP: "0.8", USD: "1.2" } }), "EUR");

function series(points: ReturnType<typeof buildBaseCurrencySeries>) {
  return points.map((p) => [p.date, p.close.toFixed(), p.stale]);
}

describe("buildBaseCurrencySeries", () => {
  it("calendar-fills pence closes in pounds, starting at the first close", () => {
    const points = buildBaseCurrencySeries({
      closes: closes({ "2024-01-02": "250", "2024-01-05": "260" }),
      splits: [],
      quoteCurrency: "GBp",
      base: "GBP",
      fx,
      from: "2024-01-01",
      to: "2024-01-06"
    });
    expect(series(points)).toEqual([
      ["2024-01-02", "2.5", false],
      ["2024-01-03", "2.5", false],
      ["2024-01-04", "2.5", false],
      ["2024-01-05", "2.6", false],
      ["2024-01-06", "2.6", false]
    ]);
  });

  it("converts each day at that day's rate and marks closes older than 5 days stale", () => {
    const points = buildBaseCurrencySeries({
      closes: closes({ "2024-01-02": "100" }),
      splits: [],
      quoteCurrency: "USD",
      base: "GBP",
      fx,
      from: "2024-01-03",
      to: "2024-01-08"
    });
    expect(series(points)).toEqual([
      ["2024-01-03", "80", false],
      ["2024-01-04", D(100).times(D("0.8").div("1.2")).toDecimalPlaces(10).toFixed(), false],
      ["2024-01-05", D(100).times(D("0.8").div("1.2")).toDecimalPlaces(10).toFixed(), false],
      ["2024-01-06", D(100).times(D("0.8").div("1.2")).toDecimalPlaces(10).toFixed(), false],
      ["2024-01-07", D(100).times(D("0.8").div("1.2")).toDecimalPlaces(10).toFixed(), false],
      ["2024-01-08", D(100).times(D("0.8").div("1.2")).toDecimalPlaces(10).toFixed(), true]
    ]);
  });

  it("expresses closes before a split in the window's final units", () => {
    const points = buildBaseCurrencySeries({
      closes: closes({ "2024-01-02": "100", "2024-01-03": "51" }),
      splits: [{ exDate: "2024-01-03", ratio: D(2) }, { exDate: "2024-02-01", ratio: D(3) }],
      quoteCurrency: "GBP",
      base: "GBP",
      fx,
      from: "2024-01-02",
      to: "2024-01-03"
    });
    expect(series(points)).toEqual([
      ["2024-01-02", "50", false],
      ["2024-01-03", "51", false]
    ]);
  });

  it("omits days without FX", () => {
    const points = buildBaseCurrencySeries({
      closes: closes({ "2024-01-02": "100" }),
      splits: [],
      quoteCurrency: "JPY",
      base: "GBP",
      fx,
      from: "2024-01-02",
      to: "2024-01-03"
    });
    expect(points).toEqual([]);
  });
});

describe("buildBaseCurrencySeries with a valuation-date live point (WP31)", () => {
  const MONDAY = "2026-12-07";
  const rows = fxRows({ "2026-12-04": { GBP: "0.84", USD: "1.12" }, "2026-12-07": { GBP: "0.845", USD: "1.1" } });
  const uses = [
    { currency: "GBP", perEuro: "0.85", quotedAt: "2026-12-07T09:00:00.000Z", sessionEnd: "2026-12-07T23:59:00.000Z" },
    { currency: "USD", perEuro: "1.0625", quotedAt: "2026-12-07T09:00:00.000Z", sessionEnd: "2026-12-07T23:59:00.000Z" }
  ];
  const sealed = (list = uses) =>
    createFxResolver(rows, "EUR", [], {
      rates: new Map(list.map((u) => [u.currency, { quote: u.currency, rate: D(u.perEuro), quotedAt: new Date(u.quotedAt), sessionEnd: new Date(u.sessionEnd) }])),
      valuationDate: MONDAY,
      timeZone: "Europe/London",
      sealed: true
    });
  const quote = { marketSymbolId: "mkt-syn", price: D("103.25"), currencyRaw: "USD", quotedAt: new Date("2026-12-07T15:42:10Z"), sessionDate: MONDAY, sessionEnd: new Date("2026-12-07T21:00:00Z"), delayed: true };
  const build = (fx: ReturnType<typeof sealed>, q: typeof quote | null, quoteCurrency = "USD", rates = uses) =>
    buildBaseCurrencySeries({
      closes: closes({ "2026-12-04": "100" }),
      splits: [],
      quoteCurrency,
      base: "GBP",
      fx,
      from: "2026-12-04",
      to: MONDAY,
      live: { valuationDate: MONDAY, quote: q, providerCurrency: true, rates }
    });

  it("converts at the build's sealed rates although a newer daily fixing is stored, and reports the quote and both legs", () => {
    const points = build(sealed(), quote);
    const monday = points.at(-1)!;
    expect(monday.close.toFixed()).toBe("82.6"); // 103.25 × 0.85 / 1.0625
    expect(monday.live).toEqual({ quote: { quotedAt: quote.quotedAt, sessionEnd: quote.sessionEnd, delayed: true }, rates: uses, currency: "USD" });
    // Earlier days carry no live report.
    expect(points.slice(0, -1).every((p) => p.live === undefined)).toBe(true);
  });

  it("reports only what the point used: the quote alone at daily rates, the rates alone over the last close, nothing over both daily", () => {
    const quoteOnly = build(sealed([]), quote, "USD", []).at(-1)!;
    expect(quoteOnly.live).toEqual({ quote: { quotedAt: quote.quotedAt, sessionEnd: quote.sessionEnd, delayed: true }, rates: [], currency: "USD" });
    const ratesOnly = build(sealed(), null).at(-1)!;
    expect(ratesOnly.close.toFixed()).toBe("80");
    expect(ratesOnly.live).toEqual({ quote: null, rates: uses, currency: "USD" });
    expect(build(sealed([]), null, "USD", []).at(-1)!.live).toBeUndefined();
    // A pound listing needs no rate: a quote's point names no leg.
    const pounds = build(sealed(), { ...quote, currencyRaw: "GBP" }, "GBP").at(-1)!;
    expect(pounds.live).toEqual({ quote: { quotedAt: quote.quotedAt, sessionEnd: quote.sessionEnd, delayed: true }, rates: [], currency: "GBP" });
  });
});
