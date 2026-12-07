/**
 * Benchmark comparison for a window: the shadow portfolio (TECH_PLAN 5.7, BUILD_NOTES ruling
 * 19) and the proxy's own price return. Closes come from the valuation seam's
 * `loadBaseCurrencySeries` (base currency, calendar-filled) and are cached per run and code.
 */
import { addDays, daysBetween, fromDbDate } from "@/lib/analytics/dates";
import { statRatio, toStatFloat } from "@/lib/analytics/math/boundary";
import { annualise, unavailableReturn, windowMwr } from "@/lib/analytics/math/returns";
import { shadowCashFlows, shadowPortfolio, type ShadowResult } from "@/lib/analytics/math/shadow";
import { quoteMark, rateMark } from "@/lib/analytics/services/live";
import { memo } from "@/lib/analytics/services/memo";
import { loadSnapshotView, valueAt, windowSum, type ScopeSeries } from "@/lib/analytics/services/load";
import type { AnalyticsContext } from "@/lib/analytics/services/query";
import { scopeMwr } from "@/lib/analytics/services/series-returns";
import { pennies } from "@/lib/analytics/services/shared";
import type { BenchmarkCoverage, LiveMark, LocalDate, ReturnFigure } from "@/lib/analytics/types";
import { D, Decimal } from "@/lib/decimal";
import type { BaseCurrencyLiveUse } from "@/lib/valuation/reference-series";

export type BenchmarkCloses = {
  closes: Array<{ date: LocalDate; close: Decimal }>;
  reason: null | "NO_HISTORY" | "MISSING_FX";
  firstQuoteDate: LocalDate | null;
  closeOn: (date: LocalDate) => Decimal | null;
  /** The live inputs behind the valuation-date point (WP31), as a page shows them; null when it used none. */
  live: { date: LocalDate; mark: LiveMark } | null;
};

/**
 * The benchmark point's live inputs as a `LiveMark`, by the builders the portfolio's marks use: the
 * quote's times in the valuation time zone, `sessionOpen` by the request clock, and the rate it was
 * converted at as base currency per unit of the benchmark's currency. null when it used none.
 */
export function benchmarkLiveMark(used: BaseCurrencyLiveUse | undefined, quoteCurrency: string | null, base: string, timeZone: string, now: Date): LiveMark | null {
  if (!used) return null;
  const quote = used.quote
    ? quoteMark({ quotedAt: used.quote.quotedAt.toISOString(), sessionEnd: used.quote.sessionEnd?.toISOString() ?? null, delayed: used.quote.delayed }, timeZone, now)
    : null;
  const rate = quoteCurrency && used.rates.length > 0 ? rateMark(quoteCurrency, base, used.rates, timeZone) : null;
  if (!quote && !rate) return null;
  return { quote, rates: rate ? [rate] : [] };
}

function lookup(closes: Array<{ date: LocalDate; close: Decimal }>): (date: LocalDate) => Decimal | null {
  return (date) => {
    let lo = 0;
    let hi = closes.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (closes[mid].date <= date) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found >= 0 ? closes[found].close : null;
  };
}

/** The selected benchmark's base-currency closes from 10 days before the user's inception. */
export function loadBenchmarkCloses(ctx: AnalyticsContext): Promise<BenchmarkCloses | null> {
  const benchmark = ctx.benchmark;
  if (!benchmark) return Promise.resolve(null);
  const userInception = ctx.accounts.map((a) => a.firstActivity).filter((d): d is LocalDate => d !== null).sort()[0] ?? ctx.valuationDate;
  const from = addDays(userInception, -10);
  return memo(ctx, ["benchmark", ctx.run?.id ?? "none", benchmark.code, ctx.baseCurrency, from, ctx.valuationDate].join("|"), async () => {
    // On the stored build's valuation date the benchmark takes its own live quote (one traded no
    // later than the build was stored) and converts at the live rates the build converted at, by the
    // holdings' rules (WP31), so "ahead" or "behind" compares the two at the same rates and time.
    const live = ctx.run ? { live: { valuationDate: ctx.valuationDate, timeZone: ctx.timeZone, rates: (await loadSnapshotView(ctx)).liveFx(), builtAt: ctx.run.builtAt } } : {};
    const raw = await ctx.deps.loadBaseCurrencySeries(ctx.prisma, benchmark.marketSymbolId, ctx.baseCurrency, from, ctx.valuationDate, live);
    const used = raw.find((r) => r.date === ctx.valuationDate)?.live;
    const quoteCurrency = used?.rates.length
      ? ((await ctx.prisma.marketSymbol.findUnique({ where: { id: benchmark.marketSymbolId }, select: { quoteCurrency: true } }))?.quoteCurrency ?? null)
      : null;
    const mark = benchmarkLiveMark(used, quoteCurrency, ctx.baseCurrency, ctx.timeZone, ctx.deps.now());
    const closes = raw
      .map((r) => ({ date: r.date, close: D(r.close.toString()) }))
      .filter((r) => r.close.gt(0))
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    let reason: BenchmarkCloses["reason"] = null;
    let firstQuoteDate: LocalDate | null = closes[0]?.date ?? null;
    if (closes.length === 0) {
      const anyPrice = await ctx.prisma.marketPrice.findFirst({ where: { marketSymbolId: benchmark.marketSymbolId }, orderBy: { date: "asc" }, select: { date: true } });
      reason = anyPrice ? "MISSING_FX" : "NO_HISTORY";
      firstQuoteDate = anyPrice ? fromDbDate(anyPrice.date) : null;
    }
    return {
      closes,
      reason,
      firstQuoteDate: benchmark.historyFrom && firstQuoteDate && benchmark.historyFrom < firstQuoteDate ? benchmark.historyFrom : firstQuoteDate,
      closeOn: lookup(closes),
      live: mark ? { date: ctx.valuationDate, mark } : null
    };
  });
}

export type BenchmarkComparison = {
  coverage: BenchmarkCoverage;
  shadow: ShadowResult | null;
  shadowIrr: ReturnFigure;
  /** The portfolio's IRR on the shadow's window (equals the period IRR at full coverage). */
  matchedIrr: ReturnFigure | null;
  /** Net external flows on the shadow's window, from penny-rounded gross legs (so it equals
   *  the headline's `netFlows` at full coverage). null when unavailable. */
  matchedNetFlows: Decimal | null;
  /** matchedIrr − shadowIrr, when both are defined on the same basis. */
  irrGap: number | null;
  openingSeed: Decimal;
};

export function compareWithBenchmark(series: ScopeSeries, bench: BenchmarkCloses, start: LocalDate, end: LocalDate, portfolioIrr: ReturnFigure): BenchmarkComparison {
  const opening = valueAt(series, addDays(start, -1));
  const unavailable = (reason: BenchmarkCoverage["reason"]): BenchmarkComparison => ({
    coverage: { status: "UNAVAILABLE", reason, firstQuoteDate: bench.firstQuoteDate, coverageStart: null, clampedWithdrawals: 0, live: null },
    shadow: null,
    shadowIrr: unavailableReturn("MWR", "NO_BENCHMARK", { start, end, days: daysBetween(start, end) + 1 }),
    matchedIrr: null,
    matchedNetFlows: null,
    irrGap: null,
    openingSeed: opening
  });
  if (bench.closes.length === 0) return unavailable(bench.reason ?? "NO_HISTORY");
  const flows: Array<{ date: LocalDate; amount: Decimal }> = [];
  for (const i of series.flowDays) {
    const date = series.dates[i];
    if (date >= start && date <= end) flows.push({ date, amount: series.flow[i] });
  }
  const shadow = shadowPortfolio({ flows, benchmark: bench.closes, openingValue: opening, start, end, valueAt: (d) => valueAt(series, d) });
  if (!shadow) return unavailable("STARTS_AFTER_PERIOD_START");
  const full = shadow.coverageStart === start;
  const window = { start: shadow.coverageStart, end, days: daysBetween(shadow.coverageStart, end) + 1 };
  const shadowIrr = windowMwr(shadowCashFlows(shadow, end), window);
  const matchedIrr = full ? portfolioIrr : scopeMwr(series, shadow.coverageStart, end);
  const matchedNetFlows = pennies(windowSum(series, "grossIn", shadow.coverageStart, end)).minus(pennies(windowSum(series, "grossOut", shadow.coverageStart, end)));
  const irrGap = matchedIrr.value !== null && shadowIrr.value !== null && matchedIrr.annualised === shadowIrr.annualised ? matchedIrr.value - shadowIrr.value : null;
  return {
    coverage: {
      status: full ? "FULL" : "PARTIAL",
      reason: full ? null : "STARTS_AFTER_PERIOD_START",
      firstQuoteDate: bench.firstQuoteDate,
      coverageStart: shadow.coverageStart,
      clampedWithdrawals: shadow.clampedWithdrawals,
      // Only a window that ends on the point the live inputs moved.
      live: bench.live && bench.live.date === end ? bench.live.mark : null
    },
    shadow,
    shadowIrr,
    matchedIrr,
    matchedNetFlows,
    irrGap,
    openingSeed: shadow.openingSeed
  };
}

/** The proxy's own price return over [start, end] (TWR basis), or NO_BENCHMARK. */
export function benchmarkPriceReturn(bench: BenchmarkCloses | null, start: LocalDate, end: LocalDate): ReturnFigure | null {
  if (!bench) return null;
  const window = { start, end, days: daysBetween(start, end) + 1 };
  const open = bench.closeOn(addDays(start, -1));
  const close = bench.closeOn(end);
  if (!open || !close) return unavailableReturn("TWR", "NO_BENCHMARK", window);
  const cumulative = (statRatio(close, open) ?? 1) - 1;
  return { value: annualise(cumulative, window.days), annualised: window.days >= 365, basis: "TWR", status: "OK", window, estimated: false };
}

/** Benchmark level relative to the opening close (1.0 at start − 1), or null outside coverage. */
export function benchmarkIndexAt(bench: BenchmarkCloses | null, base: Decimal | null, date: LocalDate): number | null {
  if (!bench || !base || base.isZero()) return null;
  const close = bench.closeOn(date);
  return close ? toStatFloat(close.div(base)) : null;
}
