import { describe, expect, it } from "vitest";
import { addDays, daysBetween } from "@/lib/analytics/dates";
import { windowMwr } from "@/lib/analytics/math/returns";
import { benchmarkLiveMark, compareWithBenchmark, type BenchmarkCloses } from "@/lib/analytics/services/benchmark";
import { buildScopeSeries, valueAt } from "@/lib/analytics/services/load";
import { scopeMwr } from "@/lib/analytics/services/series-returns";
import { D, type Decimal } from "@/lib/decimal";

/**
 * A synthetic 400-day portfolio from 2025-01-01: £10,000 in on day 0, £5,000 in on day 200,
 * £2,000 out on day 300, securities drifting up 0.05% a day plus the flows. Synthetic only.
 */
const START = "2025-01-01";
const DAYS = 400;
const END = addDays(START, DAYS - 1);
const FLOWS: Record<number, number> = { 0: 10000, 200: 5000, 300: -2000 };

function portfolio() {
  const rows = [];
  let value = 0;
  for (let i = 0; i < DAYS; i++) {
    value = value * 1.0005 + (FLOWS[i] ?? 0);
    const flow = FLOWS[i] ?? 0;
    const total = value.toFixed(2);
    rows.push({
      date: addDays(START, i),
      holdings: total,
      cash: "0",
      total,
      flow: String(flow),
      gross_in: String(Math.max(flow, 0)),
      gross_out: String(Math.max(-flow, 0)),
      dividends: "0",
      interest: "0",
      fees: "0",
      fx: "0",
      market_priced: total,
      unpriced: 0
    });
  }
  return buildScopeSeries(rows);
}

/** Daily proxy closes from `first` to END, rising 0.02% a day from 100. */
function proxy(first: string): BenchmarkCloses {
  const closes: Array<{ date: string; close: Decimal }> = [];
  for (let d = first, i = 0; d <= END; d = addDays(d, 1), i++) closes.push({ date: d, close: D(100).mul(D(1.0002).pow(i)) });
  return {
    closes,
    reason: null,
    firstQuoteDate: first,
    closeOn: (date) => [...closes].reverse().find((c) => c.date <= date)?.close ?? null,
    live: null
  };
}

describe("compareWithBenchmark with a proxy whose history starts inside the window", () => {
  const series = portfolio();
  const fullIrr = scopeMwr(series, START, END);
  const firstQuote = addDays(START, 120); // after the first deposit, before the second
  const c = compareWithBenchmark(series, proxy(firstQuote), START, END, fullIrr);
  const coverageStart = addDays(firstQuote, 1);

  it("starts the comparison the day after the proxy's first close, seeded with the portfolio's value at that close", () => {
    expect(c.coverage).toMatchObject({ status: "PARTIAL", reason: "STARTS_AFTER_PERIOD_START", firstQuoteDate: firstQuote, coverageStart });
    expect(c.openingSeed.toFixed(2)).toBe(valueAt(series, firstQuote).toFixed(2));
  });

  it("measures the portfolio IRR on the same window as the shadow, not the full period", () => {
    const window = { start: coverageStart, end: END, days: daysBetween(coverageStart, END) + 1 };
    expect(c.matchedIrr?.window).toEqual(window);
    expect(c.shadowIrr.window).toEqual(window);
    // Independent reference: the seed paid in at the first close, the in-window flows, the closing value out.
    const reference = windowMwr(
      [
        { date: firstQuote, amount: -Number(valueAt(series, firstQuote).toFixed(2)) },
        { date: addDays(START, 200), amount: -5000 },
        { date: addDays(START, 300), amount: 2000 },
        { date: END, amount: Number(valueAt(series, END).toFixed(2)) }
      ],
      window
    );
    expect(c.matchedIrr?.value).toBeCloseTo(reference.value!, 9);
    expect(c.matchedIrr?.annualised).toBe(c.shadowIrr.annualised);
    expect(Math.abs((c.matchedIrr?.value ?? 0) - (fullIrr.value ?? 0))).toBeGreaterThan(1e-4);
  });

  it("reports a gap that is exactly the matched IRR minus the shadow IRR, and the in-window flows", () => {
    expect(c.irrGap).toBe(c.matchedIrr!.value! - c.shadowIrr.value!);
    expect(c.matchedNetFlows?.toFixed(2)).toBe("3000.00");
  });

  it("at full coverage the matched IRR is the period IRR and the flows are the period's", () => {
    const full = compareWithBenchmark(series, proxy(addDays(START, -30)), START, END, fullIrr);
    expect(full.coverage.status).toBe("FULL");
    expect(full.matchedIrr).toBe(fullIrr);
    expect(full.irrGap).toBe(fullIrr.value! - full.shadowIrr.value!);
    expect(full.matchedNetFlows?.toFixed(2)).toBe("13000.00");
  });

  it("is unavailable, with no matched figures, when the proxy starts after the window ends", () => {
    const none = compareWithBenchmark(series, { ...proxy(END), closes: [] }, START, END, fullIrr);
    expect(none.coverage.status).toBe("UNAVAILABLE");
    expect(none.matchedIrr).toBeNull();
    expect(none.matchedNetFlows).toBeNull();
    expect(none.irrGap).toBeNull();
  });
});

describe("the benchmark's own live mark (WP31)", () => {
  const usd = { currency: "USD", perEuro: "1.0625", quotedAt: "2026-12-07T15:41:59.000Z", sessionEnd: "2026-12-07T23:59:00.000Z" };
  const gbp = { currency: "GBP", perEuro: "0.85", quotedAt: "2026-12-07T15:40:00.000Z", sessionEnd: "2026-12-07T23:59:00.000Z" };
  const quote = { quotedAt: new Date("2026-12-07T15:42:10Z"), sessionEnd: new Date("2026-12-07T21:00:00Z"), delayed: false };
  const now = new Date("2026-12-07T16:00:00Z");

  it("turns the point's quote and legs into a mark in the valuation time zone, its session decided by the request clock", () => {
    expect(benchmarkLiveMark({ quote, rates: [gbp, usd], currency: "USD" }, "GBP", "Europe/London", now)).toEqual({
      quote: { quotedAt: "2026-12-07T15:42:10.000Z", localDate: "2026-12-07", localTime: "15:42", sessionOpen: true, delayed: false },
      // Base currency per dollar, at the older leg's time.
      rates: [{ currency: "USD", rate: "0.8", quotedAt: "2026-12-07T15:40:00.000Z", localTime: "15:40" }]
    });
    const afterClose = benchmarkLiveMark({ quote, rates: [], currency: "USD" }, "GBP", "America/New_York", new Date("2026-12-07T21:30:00Z"));
    expect(afterClose).toEqual({ quote: { quotedAt: "2026-12-07T15:42:10.000Z", localDate: "2026-12-07", localTime: "10:42", sessionOpen: false, delayed: false }, rates: [] });
  });

  it("is null when the point used nothing live", () => {
    expect(benchmarkLiveMark(undefined, "GBP", "Europe/London", now)).toBeNull();
    expect(benchmarkLiveMark({ quote: null, rates: [], currency: "USD" }, "GBP", "Europe/London", now)).toBeNull();
  });

  it("puts the mark on the coverage only for a window that ends on its point, and never on an unavailable comparison", () => {
    const series = portfolio();
    const irr = scopeMwr(series, START, END);
    const mark = { quote: { quotedAt: "2026-02-04T15:42:10.000Z", localDate: END, localTime: "15:42", sessionOpen: true, delayed: false }, rates: [] };
    const bench = { ...proxy(START), live: { date: END, mark } };
    expect(compareWithBenchmark(series, bench, START, END, irr).coverage.live).toEqual(mark);
    expect(compareWithBenchmark(series, bench, START, addDays(END, -1), scopeMwr(series, START, addDays(END, -1))).coverage.live).toBeNull();
    const late = { ...proxy(addDays(END, 10)), live: { date: END, mark } };
    expect(compareWithBenchmark(series, late, START, END, irr).coverage).toMatchObject({ status: "UNAVAILABLE", live: null });
  });
});
