/**
 * Performance (`/performance`), TECH_PLAN 7.3 with BUILD_NOTES section 3 "PerformanceData".
 */
import { instrumentToken } from "@/lib/ledger/instrument-token";
import { addDays, addMonths, daysBetween } from "@/lib/analytics/dates";
import { chartLevel, chartMoney, moneyString } from "@/lib/analytics/math/boundary";
import { sampleDates } from "@/lib/analytics/math/downsample";
import { drawdown } from "@/lib/analytics/math/drawdown";
import { calendarMonths, calendarYears, monthEndsAndEnd, type CalendarWindow } from "@/lib/analytics/math/periods";
import { timingEffect } from "@/lib/analytics/math/returns";
import { benchmarkPriceReturn, compareWithBenchmark, loadBenchmarkCloses } from "@/lib/analytics/services/benchmark";
import { loadInstruments } from "@/lib/analytics/services/instruments";
import {
  combineAccountSeries,
  loadAccountSeries,
  loadFlowEntries,
  loadScopeSeries,
  loadScopeTransfers,
  seriesIndex,
  valueAt,
  windowEstimated,
  windowOwnTransfers,
  windowSum,
  type FlowEntry,
  type ScopeSeries
} from "@/lib/analytics/services/load";
import { instrumentFigures, loadHoldingPeriodData } from "@/lib/analytics/services/positions";
import { isEmptyContext, type AnalyticsContext } from "@/lib/analytics/services/query";
import { flowCount, flowMarkers, scopeMwr, scopeTwr, scopeTwrIndex } from "@/lib/analytics/services/series-returns";
import { contributionStrings, noBenchmark, noReturn, pennies, prefetch, section, ZERO_MONEY } from "@/lib/analytics/services/shared";
import type { ContributionBucket, HoldingPerformanceRow, PerformanceData, PeriodRow, PointQuality, ResolvedQuery, ReturnFigure, SectionError } from "@/lib/analytics/types";
import { Decimal } from "@/lib/decimal";

const QUALITY: PointQuality[] = ["MARKET", "ESTIMATED", "INCOMPLETE"];
type DuelPoint = NonNullable<PerformanceData["benchmarkDuel"]>["points"][number];
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function emptyPerformance(query: ResolvedQuery): PerformanceData {
  return {
    query,
    calendarYears: [],
    rollingIrr: [],
    rollingIrrMeta: { inception: null, basisTransitionDate: null },
    benchmarkDuel: null,
    flows: [],
    timing: { irr: noReturn("MWR"), twr: noReturn("TWR"), effect: null, comparable: query.period.annualised ? "ANNUALISED" : "PERIOD" },
    monthly: [],
    periodTable: [],
    contributions: { monthly: [], yearly: [], defaultGranularity: query.period.days <= 366 ? "MONTH" : "YEAR" },
    drawdown: { series: [], max: null, current: null },
    holdings: [],
    attribution: { holdings: ZERO_MONEY, cashInterest: ZERO_MONEY, cashFx: ZERO_MONEY, accountFees: ZERO_MONEY, other: ZERO_MONEY, total: ZERO_MONEY },
    byAccount: [],
    errors: []
  };
}

/** A month (or any window) row; derived money comes from its rounded parts. */
export function periodRow(series: ScopeSeries, flows: FlowEntry[], label: string, w: CalendarWindow, children?: PeriodRow[]): PeriodRow {
  const opening = pennies(valueAt(series, addDays(w.start, -1)));
  const closing = pennies(valueAt(series, w.end));
  // A year row sums its months' rounded amounts, so the table adds up exactly.
  const sum = (key: "deposits" | "withdrawals" | "income" | "fees") => children!.reduce((s, c) => s.plus(c[key]), new Decimal(0));
  const deposits = children ? sum("deposits") : pennies(windowSum(series, "grossIn", w.start, w.end));
  const withdrawals = children ? sum("withdrawals") : pennies(windowSum(series, "grossOut", w.start, w.end));
  const income = children ? sum("income") : pennies(windowSum(series, "dividends", w.start, w.end).plus(windowSum(series, "interest", w.start, w.end)));
  const fees = children ? sum("fees") : pennies(windowSum(series, "fees", w.start, w.end));
  const row: PeriodRow = {
    label,
    start: w.start,
    end: w.end,
    partial: w.partial,
    opening: moneyString(opening),
    deposits: moneyString(deposits),
    withdrawals: moneyString(withdrawals),
    flowCount: children ? children.reduce((n, c) => n + c.flowCount, 0) : flowCount(flows, w.start, w.end),
    gain: moneyString(closing.minus(opening).minus(deposits).plus(withdrawals)),
    income: moneyString(income),
    fees: moneyString(fees),
    closing: moneyString(closing),
    irr: scopeMwr(series, w.start, w.end),
    twr: scopeTwr(series, w.start, w.end),
    estimated: windowEstimated(series, w.start, w.end)
  };
  if (children) row.children = children;
  return row;
}

function contributionBucket(series: ScopeSeries, flows: FlowEntry[], period: string, w: CalendarWindow, months?: ContributionBucket[]): ContributionBucket {
  const inYear = months?.filter((m) => m.start >= w.start && m.end <= w.end);
  const deposits = inYear ? inYear.reduce((s, m) => s.plus(m.deposits), new Decimal(0)) : pennies(windowSum(series, "grossIn", w.start, w.end));
  const withdrawals = inYear ? inYear.reduce((s, m) => s.plus(m.withdrawals), new Decimal(0)) : pennies(windowSum(series, "grossOut", w.start, w.end));
  return {
    period,
    start: w.start,
    end: w.end,
    partial: w.partial,
    deposits: moneyString(deposits),
    withdrawals: moneyString(withdrawals),
    net: moneyString(deposits.minus(withdrawals)),
    flowCount: inYear ? inYear.reduce((n, m) => n + m.flowCount, 0) : flowCount(flows, w.start, w.end)
  };
}

function samplePeriodDates(series: ScopeSeries, from: string, end: string, keep: string[]): { sampling: "DAILY" | "WEEKLY"; dates: string[] } {
  const a = seriesIndex(series, from);
  const b = seriesIndex(series, end);
  const dates = series.dates.slice(Math.max(a, 0), b + 1);
  return sampleDates(dates, [...series.flowDays.map((i) => series.dates[i]), ...keep]);
}

async function computePerformance(ctx: AnalyticsContext): Promise<PerformanceData> {
  const errors: SectionError[] = [];
  const period = ctx.query.period;
  const { start, end, openingDate } = period;
  const data = emptyPerformance(ctx.query);
  prefetch(() => loadHoldingPeriodData(ctx, start, end), () => loadAccountSeries(ctx), () => loadBenchmarkCloses(ctx));
  const [series, flows] = await Promise.all([loadScopeSeries(ctx), loadFlowEntries(ctx)]);
  const inception = series.start ?? ctx.inception;
  const irr = scopeMwr(series, start, end);
  const twr = scopeTwr(series, start, end);
  data.timing = { irr, twr, ...timingEffect(irr, twr) };
  data.flows = flowMarkers(flows, start, end);
  const bench = ctx.benchmark ? await section(errors, "benchmarkDuel", () => null, () => loadBenchmarkCloses(ctx)) : null;
  const years = calendarYears(start, end);
  const months = calendarMonths(start, end);

  data.calendarYears = await section(errors, "calendarYears", () => [], () =>
    years.map((y) => {
      const yIrr = scopeMwr(series, y.start, y.end);
      return {
        year: y.year,
        start: y.start,
        end: y.end,
        partial: y.partial,
        irr: yIrr,
        twr: scopeTwr(series, y.start, y.end),
        benchmarkReturn: ctx.benchmark ? benchmarkPriceReturn(bench, y.start, y.end) ?? noReturn("TWR") : null,
        benchmarkShadowIrr: ctx.benchmark && bench ? compareWithBenchmark(series, bench, y.start, y.end, yIrr).shadowIrr : ctx.benchmark ? noBenchmark("MWR") : null
      };
    })
  );

  await section(errors, "rollingIrr", () => null, () => {
    data.rollingIrrMeta = { inception, basisTransitionDate: inception ? addDays(inception, 364) : null };
    if (!inception) return null;
    data.rollingIrr = monthEndsAndEnd(start, end).map((date) => {
      const windowStart = addDays(addMonths(date, -12), 1);
      const hasYear = windowStart >= inception;
      const sinceDays = daysBetween(inception, date) + 1;
      return {
        date,
        irr12m: hasYear ? scopeMwr(series, windowStart, date).value : null,
        windowStart: hasYear ? windowStart : null,
        sinceInception: sinceDays > 1 ? scopeMwr(series, inception, date).value : null,
        sinceInceptionAnnualised: sinceDays >= 365
      };
    });
    return null;
  });

  data.benchmarkDuel = await section(errors, "benchmarkDuel", () => null, () => {
    if (!ctx.benchmark) return null;
    const b = ctx.benchmark;
    const closing = valueAt(series, end);
    const unavailable = { status: "UNAVAILABLE" as const, reason: "NO_HISTORY" as const, firstQuoteDate: null, coverageStart: null, clampedWithdrawals: 0, live: null };
    const comparison = bench ? compareWithBenchmark(series, bench, start, end, irr) : null;
    const shadow = new Map((comparison?.shadow?.points ?? []).map((p) => [p.date, p.value]));
    const from = series.start !== null && openingDate >= series.start ? openingDate : start;
    const { dates } = samplePeriodDates(series, from, end, []);
    return {
      code: b.code,
      name: b.name,
      symbol: b.symbol,
      coverage: comparison?.coverage ?? unavailable,
      openingSeed: moneyString(comparison?.openingSeed ?? valueAt(series, openingDate)),
      points: dates.map((date) => {
        const i = seriesIndex(series, date);
        const s = shadow.get(date);
        const point: DuelPoint = {
          date,
          actual: chartMoney(series.total[i]),
          shadow: s ? chartMoney(s) : null
        };
        if (series.quality[i] > 0) point.quality = QUALITY[series.quality[i]];
        return point;
      }),
      actualFinal: moneyString(closing),
      shadowFinal: comparison?.shadow ? moneyString(comparison.shadow.final) : null,
      aheadBy: comparison?.shadow ? moneyString(pennies(closing).minus(pennies(comparison.shadow.final))) : null,
      actualIrr: irr,
      shadowIrr: comparison?.shadowIrr ?? noBenchmark("MWR"),
      irrGap: comparison?.irrGap ?? null,
      matchedIrr: comparison?.matchedIrr ?? null,
      matchedNetFlows: comparison?.matchedNetFlows ? moneyString(comparison.matchedNetFlows) : null
    };
  });

  data.monthly = await section(errors, "monthly", () => [], () =>
    months.map((m) => ({
      year: m.year,
      month: m.month,
      start: m.start,
      end: m.end,
      partial: m.partial,
      mwr: scopeMwr(series, m.start, m.end).value,
      twr: scopeTwr(series, m.start, m.end).value,
      opening: moneyString(valueAt(series, addDays(m.start, -1))),
      closing: moneyString(valueAt(series, m.end)),
      netFlows: moneyString(pennies(windowSum(series, "grossIn", m.start, m.end)).minus(pennies(windowSum(series, "grossOut", m.start, m.end)))),
      estimated: windowEstimated(series, m.start, m.end)
    }))
  );

  data.periodTable = await section(errors, "periodTable", () => [], () =>
    [...years].reverse().map((y) => {
      const children = months
        .filter((m) => m.year === y.year)
        .reverse()
        .map((m) => periodRow(series, flows, `${MONTH_NAMES[m.month - 1]} ${m.year}`, m));
      const label = y.partial && y.end === ctx.valuationDate ? `${y.year} to date` : String(y.year);
      return periodRow(series, flows, label, y, children);
    })
  );

  data.contributions = await section(errors, "contributions", () => data.contributions, async () => {
    const monthly = months.map((m) => contributionBucket(series, flows, `${m.year}-${String(m.month).padStart(2, "0")}`, m));
    const ownTransfers = pennies(windowOwnTransfers(await loadScopeTransfers(ctx), start, end));
    return {
      monthly,
      yearly: years.map((y) => contributionBucket(series, flows, String(y.year), y, monthly)),
      defaultGranularity: period.days <= 366 ? "MONTH" : "YEAR",
      ...(ownTransfers.gt(0) ? { ownTransfers: moneyString(ownTransfers) } : {})
    };
  });

  data.drawdown = await section(errors, "drawdown", () => data.drawdown, () => {
    const index = scopeTwrIndex(series, start, end);
    const result = drawdown(index);
    const byDate = new Map(result.series.map((p) => [p.date, p]));
    const keep = result.max ? [result.max.peak, result.max.trough, ...(result.max.recovered ? [result.max.recovered] : [])] : [];
    const from = index[0]?.date ?? start;
    const sampled = samplePeriodDates(series, from < (series.start ?? from) ? (series.start as string) : from, end, keep).dates;
    if (index[0] && !sampled.includes(index[0].date)) sampled.unshift(index[0].date);
    return {
      series: sampled
        .filter((d) => byDate.has(d))
        .map((date) => {
          const p = byDate.get(date)!;
          const i = seriesIndex(series, date);
          const point: PerformanceData["drawdown"]["series"][number] = { date, drawdown: chartLevel(p.drawdown), wealthIndex: chartLevel(p.level), peakDate: p.peakDate };
          if (i >= 0 && series.dates[i] === date && series.quality[i] > 0) point.quality = QUALITY[series.quality[i]];
          return point;
        }),
      max: result.max,
      current: result.current
    };
  });

  await section(errors, "holdings", () => null, async () => {
    const holdingData = await loadHoldingPeriodData(ctx, start, end);
    const figures = instrumentFigures(holdingData);
    const instruments = await loadInstruments(ctx, figures.keys());
    const rows: HoldingPerformanceRow[] = [];
    let holdingsTotal = new Decimal(0);
    for (const [instrumentId, { tracks, figures: f }] of figures) {
      const parts = contributionStrings(f);
      holdingsTotal = holdingsTotal.plus(parts.contributionPennies);
      if (!f.hasExposure) continue;
      const info = instruments.get(instrumentId);
      rows.push({
        instrumentId,
        instrumentToken: instrumentToken(ctx.vault, instrumentId),
        accountIds: [...new Set(tracks.map((t) => t.accountId))].sort(),
        name: info?.name ?? instrumentId,
        symbol: info?.symbol ?? null,
        vehicle: info?.vehicle ?? "UNCLASSIFIED",
        instrumentType: info?.instrumentType ?? "OTHER",
        isOpen: f.isOpen,
        firstDate: f.firstDate ?? start,
        lastDate: f.lastDate ?? end,
        holdingDays: f.holdingDays,
        openingValue: moneyString(f.openingValue),
        purchaseOutlay: moneyString(f.purchaseOutlay),
        capitalDeployed: moneyString(pennies(f.openingValue).plus(pennies(f.purchaseOutlay))),
        realised: parts.realised,
        unrealisedStart: parts.unrealisedStart,
        unrealised: parts.unrealised,
        unrealisedChange: parts.unrealisedChange,
        income: parts.income,
        total: parts.contribution,
        contribution: parts.contribution,
        irr: f.irr,
        priceSource: f.priceSource,
        estimated: f.estimated
      });
    }
    data.holdings = rows.sort((x, y) => new Decimal(y.contribution).abs().comparedTo(new Decimal(x.contribution).abs()) || x.name.localeCompare(y.name));

    data.attribution = await section(errors, "attribution", () => data.attribution, () => {
      let positionFx = new Decimal(0);
      let positionFees = new Decimal(0);
      for (const e of holdingData.estimates.values()) {
        positionFx = positionFx.plus(e.fx);
        positionFees = positionFees.plus(e.fees);
      }
      // The same period gain as the headline, from rounded parts.
      const netFlows = pennies(windowSum(series, "grossIn", start, end)).minus(pennies(windowSum(series, "grossOut", start, end)));
      const total = pennies(valueAt(series, end)).minus(pennies(valueAt(series, openingDate))).minus(netFlows);
      const cashInterest = pennies(windowSum(series, "interest", start, end));
      const cashFx = pennies(windowSum(series, "fx", start, end).minus(positionFx));
      const accountFees = pennies(windowSum(series, "fees", start, end).minus(positionFees));
      const other = total.minus(holdingsTotal).minus(cashInterest).minus(cashFx).plus(accountFees);
      return {
        holdings: moneyString(holdingsTotal),
        cashInterest: moneyString(cashInterest),
        cashFx: moneyString(cashFx),
        accountFees: moneyString(accountFees),
        other: moneyString(other),
        total: moneyString(total)
      };
    });
    return null;
  });

  data.byAccount = await section(errors, "byAccount", () => [], async () => {
    const accountSeries = await loadAccountSeries(ctx);
    return ctx.scopeAccounts
      .filter((a) => a.firstActivity !== null && a.firstActivity <= end && accountSeries.has(a.id))
      .map((a) => {
        const s = combineAccountSeries([accountSeries.get(a.id)!]);
        const closing = valueAt(s, end);
        const lifetimeFrom = s.start ?? start;
        const accountIrr: ReturnFigure = scopeMwr(s, start, end);
        return {
          accountId: a.id,
          name: a.name,
          wrapper: a.wrapper,
          broker: a.broker.name,
          archived: a.archived,
          firstActivity: a.firstActivity,
          value: moneyString(closing),
          netInvested: moneyString(windowSum(s, "flow", lifetimeFrom, end)),
          gain: moneyString(pennies(closing).minus(pennies(valueAt(s, openingDate))).minus(pennies(windowSum(s, "flow", start, end)))),
          irr: accountIrr,
          twr: scopeTwr(s, start, end)
        };
      })
      .sort((x, y) => new Decimal(y.value).comparedTo(new Decimal(x.value)) || x.name.localeCompare(y.name));
  });

  data.errors = errors;
  return data;
}

export async function buildPerformance(ctx: AnalyticsContext): Promise<PerformanceData> {
  if (isEmptyContext(ctx)) return emptyPerformance(ctx.query);
  const data = await computePerformance(ctx);
  return { ...data, query: ctx.query };
}
