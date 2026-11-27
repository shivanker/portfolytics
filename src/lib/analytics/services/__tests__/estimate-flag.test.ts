import { describe, expect, it } from "vitest";
import { addDays } from "@/lib/analytics/dates";
import { buildScopeSeries, windowEstimated, windowFlagQuality } from "@/lib/analytics/services/load";
import { scopeMwr, scopeTwr } from "@/lib/analytics/services/series-returns";
import { D, type Decimal } from "@/lib/decimal";

/** A synthetic daily series: £10,000 of securities growing slowly, one deposit at the start. */
function series(days: number, opts: { estimates?: Record<number, string>; unpriced?: Record<number, number>; stale?: Record<number, boolean> } = {}) {
  const start = "2025-01-01";
  const rows = [];
  const flags = new Map<string, Decimal>();
  for (let i = 0; i < days; i++) {
    const date = addDays(start, i);
    const holdings = (10000 + i).toFixed(2);
    const estimated = opts.estimates?.[i];
    if (estimated) flags.set(date, D(estimated));
    rows.push({
      date,
      holdings,
      cash: "0",
      total: holdings,
      flow: i === 0 ? "10000" : "0",
      gross_in: i === 0 ? "10000" : "0",
      gross_out: "0",
      dividends: "0",
      interest: "0",
      fees: "0",
      fx: "0",
      // Chart quality stays exact: a short market carry is still "not MARKET" on the point.
      market_priced: opts.stale?.[i] || estimated ? "0" : holdings,
      unpriced: opts.unpriced?.[i] ?? 0
    });
  }
  return buildScopeSeries(rows, flags);
}

describe("estimated-price flag on portfolio windows", () => {
  it("ignores short carried closes: per-point quality stays exact, the figure is not flagged", () => {
    // Six days over New Year priced from a carried close within the 10-day tolerance: no flag
    // estimate, but the chart points still show the stale source.
    const stale = { 360: true, 361: true, 362: true, 363: true, 364: true, 365: true };
    const s = series(400, { stale });
    expect(s.quality[361]).toBe(1);
    expect(windowEstimated(s, "2025-01-02", addDays("2025-01-01", 399))).toBe(false);
    expect(scopeMwr(s, "2025-01-02", addDays("2025-01-01", 399)).estimated).toBe(false);
    expect(scopeTwr(s, "2025-01-02", addDays("2025-01-01", 399)).estimated).toBe(false);
  });

  it("ignores estimates at or below 1% of value, and flags those above 1% on more than 5% of days", () => {
    const end = addDays("2025-01-01", 199);
    const small: Record<number, string> = {};
    for (let i = 10; i < 190; i++) small[i] = "100"; // 1% or less of ≥ £10,010 every day
    expect(windowEstimated(series(200, { estimates: small }), "2025-01-02", end)).toBe(false);
    const someDays: Record<number, string> = {};
    for (let i = 50; i < 59; i++) someDays[i] = "500"; // 9 of 199 days: 4.5%
    expect(windowEstimated(series(200, { estimates: someDays }), "2025-01-02", end)).toBe(false);
    someDays[59] = "500"; // 10 of 199: 5.03%
    expect(windowEstimated(series(200, { estimates: someDays }), "2025-01-02", end)).toBe(true);
  });

  it("flags a window when estimates are material at its opening or closing valuation", () => {
    const end = addDays("2025-01-01", 199);
    expect(windowEstimated(series(200, { estimates: { 199: "500" } }), "2025-01-02", end)).toBe(true);
    // The opening valuation is start − 1 (day 99 is 10 Apr).
    expect(windowEstimated(series(200, { estimates: { 99: "500" } }), "2025-04-11", end)).toBe(true);
    expect(windowEstimated(series(200, { estimates: { 99: "500" } }), "2025-04-12", end)).toBe(false);
    // Period rows use the same rule: a month cell without material estimates is unflagged.
    expect(windowEstimated(series(200, { estimates: { 199: "500" } }), "2025-02-01", "2025-02-28")).toBe(false);
  });

  it("makes the waterfall incomplete only when unpriced positions are themselves material", () => {
    const end = addDays("2025-01-01", 199);
    expect(windowFlagQuality(series(200), "2025-01-02", end)).toBe(0);
    expect(windowFlagQuality(series(200, { estimates: { 199: "500" } }), "2025-01-02", end)).toBe(1);
    expect(windowFlagQuality(series(200, { unpriced: { 199: 1 } }), "2025-01-02", end)).toBe(2);
    expect(windowFlagQuality(series(200, { unpriced: { 40: 1 }, estimates: { 199: "500" } }), "2025-01-02", end)).toBe(1);
  });
});
