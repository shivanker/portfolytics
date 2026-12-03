/**
 * Overview (`/`), TECH_PLAN 7.3 with BUILD_NOTES section 3 "OverviewData".
 */
import { instrumentToken } from "@/lib/ledger/instrument-token";
import { addDays } from "@/lib/analytics/dates";
import { chartLevel, chartMoney, moneyString, statRatio } from "@/lib/analytics/math/boundary";
import { sampleDates } from "@/lib/analytics/math/downsample";
import { timingEffect } from "@/lib/analytics/math/returns";
import { computeWaterfall } from "@/lib/analytics/math/waterfall";
import { buildBreakdown, loadCashRows, openPositions, SliceReturns, type AllocationContext, type CashRow } from "@/lib/analytics/services/allocation";
import { benchmarkIndexAt, compareWithBenchmark, loadBenchmarkCloses, type BenchmarkComparison } from "@/lib/analytics/services/benchmark";
import { loadInstruments } from "@/lib/analytics/services/instruments";
import { loadAccountCashAt, loadFlowEntries, loadLedger, loadScopeSeries, loadScopeTransfers, seriesIndex, valueAt, windowFlagQuality, windowOwnTransfers, windowSum, type ScopeSeries } from "@/lib/analytics/services/load";
import { instrumentFigures, loadHoldingPeriodData, type HoldingFigures } from "@/lib/analytics/services/positions";
import { isEmptyContext, type AnalyticsContext } from "@/lib/analytics/services/query";
import { flowMarkers, scopeMwr, scopeTwr, scopeTwrIndex } from "@/lib/analytics/services/series-returns";
import { contributionStrings, noReturn, pennies, prefetch, section, ZERO_MONEY } from "@/lib/analytics/services/shared";
import { buildTrust } from "@/lib/analytics/services/trust";
import type { BenchmarkHeadline, MoverRow, OverviewData, PointQuality, ResolvedQuery, ReturnFigure, SectionError } from "@/lib/analytics/types";
import { Decimal } from "@/lib/decimal";

const QUALITY: PointQuality[] = ["MARKET", "ESTIMATED", "INCOMPLETE"];

export function emptyOverview(query: ResolvedQuery): Omit<OverviewData, "trust"> {
  return {
    query,
    headline: {
      value: ZERO_MONEY,
      opening: ZERO_MONEY,
      securitiesValue: ZERO_MONEY,
      cashValue: ZERO_MONEY,
      netInvested: ZERO_MONEY,
      lifetimeDeposits: ZERO_MONEY,
      lifetimeWithdrawals: ZERO_MONEY,
      gainAllTime: ZERO_MONEY,
      gainAllTimePct: null,
      grossDeposits: ZERO_MONEY,
      grossWithdrawals: ZERO_MONEY,
      netFlows: ZERO_MONEY,
      periodGain: ZERO_MONEY,
      gainOnCapital: null,
      irr: noReturn("MWR"),
      twr: noReturn("TWR"),
      timing: { effect: null, comparable: query.period.annualised ? "ANNUALISED" : "PERIOD" },
      openInstruments: 0,
      benchmark: null
    },
    growth: { sampling: "DAILY", points: [], flows: [] },
    waterfall: { opening: ZERO_MONEY, netDeposits: ZERO_MONEY, marketGain: ZERO_MONEY, fxEffect: ZERO_MONEY, income: ZERO_MONEY, fees: ZERO_MONEY, closing: ZERO_MONEY, quality: "MARKET" },
    movers: { top: [], bottom: [] },
    allocation: [],
    instrumentTypes: [],
    errors: []
  };
}

export function benchmarkHeadline(ctx: AnalyticsContext, comparison: BenchmarkComparison, closing: Decimal): BenchmarkHeadline {
  const b = ctx.benchmark!;
  const shadowValue = comparison.shadow ? comparison.shadow.final : null;
  return {
    code: b.code,
    name: b.name,
    symbol: b.symbol,
    coverage: comparison.coverage,
    openingSeed: moneyString(comparison.openingSeed),
    shadowValue: shadowValue ? moneyString(shadowValue) : null,
    aheadBy: shadowValue ? moneyString(pennies(closing).minus(pennies(shadowValue))) : null,
    irr: comparison.shadowIrr,
    irrGap: comparison.irrGap,
    matchedIrr: comparison.matchedIrr,
    matchedNetFlows: comparison.matchedNetFlows ? moneyString(comparison.matchedNetFlows) : null
  };
}

function moverRow(instrumentId: string, token: string, f: HoldingFigures, accountIds: string[], name: string, symbol: string | null): MoverRow {
  const parts = contributionStrings(f);
  return {
    instrumentId,
    instrumentToken: token,
    name,
    symbol,
    accountIds,
    contribution: parts.contribution,
    realised: parts.realised,
    unrealisedChange: parts.unrealisedChange,
    income: parts.income,
    returnPct: f.irr.value,
    isOpen: f.isOpen,
    estimated: f.estimated
  };
}

/** Growth points: value, lifetime net invested, period reference, gains, shadow, indices. */
function growthSection(ctx: AnalyticsContext, series: ScopeSeries, comparison: BenchmarkComparison | null, bench: Awaited<ReturnType<typeof loadBenchmarkCloses>>): OverviewData["growth"] {
  const { start, end, openingDate } = ctx.query.period;
  const opening = valueAt(series, openingDate);
  const includeOpening = series.start !== null && openingDate >= series.start;
  const first = includeOpening ? openingDate : start < (series.start ?? start) ? (series.start as string) : start;
  const a = seriesIndex(series, first);
  const b = seriesIndex(series, end);
  const dates = series.dates.slice(Math.max(a, 0), b + 1);
  const flowDays = new Set(series.flowDays.map((i) => series.dates[i]));
  let maxI = Math.max(a, 0);
  let minI = Math.max(a, 0);
  for (let i = Math.max(a, 0); i <= b; i++) {
    if (series.total[i].gt(series.total[maxI])) maxI = i;
    if (series.total[i].lt(series.total[minI])) minI = i;
  }
  const { sampling, dates: sampled } = sampleDates(dates, [...flowDays, series.dates[maxI], series.dates[minI]]);
  const twr = new Map(scopeTwrIndex(series, start, end).map((p) => [p.date, p.level]));
  const shadow = new Map((comparison?.shadow?.points ?? []).map((p) => [p.date, p.value]));
  const benchBase = bench ? bench.closeOn(comparison?.shadow ? addDays(comparison.shadow.coverageStart, -1) : openingDate) : null;
  const points = sampled.map((date) => {
    const i = seriesIndex(series, date);
    const value = series.total[i];
    const netInvested = series.prefix.flow[i + 1];
    const reference = date < start ? opening : opening.plus(windowSum(series, "flow", start, date));
    const shadowValue = shadow.get(date);
    const point: OverviewData["growth"]["points"][number] = {
      date,
      value: chartMoney(value),
      netInvested: chartMoney(netInvested),
      reference: chartMoney(reference),
      gain: chartMoney(value.minus(netInvested)),
      periodGain: chartMoney(value.minus(reference)),
      shadow: shadowValue ? chartMoney(shadowValue) : null,
      twrIndex: chartLevel(twr.get(date) ?? (date < start ? 1 : null)),
      benchmarkIndex: chartLevel(benchmarkIndexAt(bench, benchBase, date))
    };
    if (series.quality[i] > 0) point.quality = QUALITY[series.quality[i]];
    return point;
  });
  return { sampling, points, flows: [] };
}

async function computeOverview(ctx: AnalyticsContext): Promise<{ data: Omit<OverviewData, "trust">; missingCashFx: string[] }> {
  const errors: SectionError[] = [];
  const { start, end, openingDate } = ctx.query.period;
  prefetch(
    () => loadHoldingPeriodData(ctx, start, end),
    () => loadFlowEntries(ctx),
    () => loadBenchmarkCloses(ctx),
    () => loadLedger(ctx),
    () => loadAccountCashAt(ctx, [end])
  );
  const series = await loadScopeSeries(ctx);
  const data = emptyOverview(ctx.query);
  const iEnd = seriesIndex(series, end);
  const closing = iEnd >= 0 ? series.total[iEnd] : new Decimal(0);
  const opening = valueAt(series, openingDate);
  let irr: ReturnFigure = noReturn("MWR");

  await section(errors, "headline", () => null, async () => {
    const lifetimeFrom = series.start ?? start;
    const exactNetFlows = windowSum(series, "flow", start, end);
    const exactGain = closing.minus(opening).minus(exactNetFlows);
    irr = scopeMwr(series, start, end);
    const twr = scopeTwr(series, start, end);
    // Rounded parts first; derived strings come from them (see shared.pennies).
    const valueR = pennies(closing);
    const openingR = pennies(opening);
    const securitiesR = pennies(iEnd >= 0 ? series.holdings[iEnd] : new Decimal(0));
    const lifetimeIn = pennies(windowSum(series, "grossIn", lifetimeFrom, end));
    const lifetimeOut = pennies(windowSum(series, "grossOut", lifetimeFrom, end));
    const netInvestedR = lifetimeIn.minus(lifetimeOut);
    const grossDepositsR = pennies(windowSum(series, "grossIn", start, end));
    const grossWithdrawalsR = pennies(windowSum(series, "grossOut", start, end));
    const netFlowsR = grossDepositsR.minus(grossWithdrawalsR);
    const periodGainR = valueR.minus(openingR).minus(netFlowsR);
    const exactNetInvested = windowSum(series, "flow", lifetimeFrom, end);
    const capital = opening.plus(windowSum(series, "grossIn", start, end));
    // Money moved between two accounts of the scope, named where net invested and gain are explained.
    const transfers = await loadScopeTransfers(ctx);
    const ownTransfersR = pennies(windowOwnTransfers(transfers, start, end));
    const lifetimeOwnTransfersR = pennies(windowOwnTransfers(transfers, lifetimeFrom, end));
    data.headline = {
      ...data.headline,
      value: moneyString(valueR),
      opening: moneyString(openingR),
      securitiesValue: moneyString(securitiesR),
      cashValue: moneyString(valueR.minus(securitiesR)),
      netInvested: moneyString(netInvestedR),
      lifetimeDeposits: moneyString(lifetimeIn),
      lifetimeWithdrawals: moneyString(lifetimeOut),
      gainAllTime: moneyString(valueR.minus(netInvestedR)),
      gainAllTimePct: exactNetInvested.gt(0) ? statRatio(closing.minus(exactNetInvested), exactNetInvested) : null,
      grossDeposits: moneyString(grossDepositsR),
      grossWithdrawals: moneyString(grossWithdrawalsR),
      netFlows: moneyString(netFlowsR),
      ...(ownTransfersR.gt(0) ? { ownTransfers: moneyString(ownTransfersR) } : {}),
      ...(lifetimeOwnTransfersR.gt(0) ? { lifetimeOwnTransfers: moneyString(lifetimeOwnTransfersR) } : {}),
      periodGain: moneyString(periodGainR),
      gainOnCapital: capital.gt(0) ? statRatio(exactGain, capital) : null,
      irr,
      twr,
      timing: timingEffect(irr, twr)
    };
    return null;
  });

  const bench = ctx.benchmark ? await section(errors, "benchmark", () => null, () => loadBenchmarkCloses(ctx)) : null;
  const comparison = bench ? await section(errors, "benchmark", () => null, () => compareWithBenchmark(series, bench, start, end, irr)) : null;
  if (ctx.benchmark && comparison) data.headline.benchmark = benchmarkHeadline(ctx, comparison, closing);

  data.growth = await section(errors, "growth", () => data.growth, async () => {
    const growth = growthSection(ctx, series, comparison, bench);
    growth.flows = flowMarkers(await loadFlowEntries(ctx), start, end);
    return growth;
  });

  data.waterfall = await section(errors, "waterfall", () => data.waterfall, () => {
    const w = computeWaterfall({
      opening: pennies(opening),
      closing: pennies(closing),
      netDeposits: pennies(windowSum(series, "grossIn", start, end)).minus(pennies(windowSum(series, "grossOut", start, end))),
      income: pennies(windowSum(series, "dividends", start, end).plus(windowSum(series, "interest", start, end))),
      fees: pennies(windowSum(series, "fees", start, end)),
      fxEffect: pennies(windowSum(series, "fx", start, end))
    });
    return {
      opening: moneyString(w.opening),
      netDeposits: moneyString(w.netDeposits),
      marketGain: moneyString(w.marketGain),
      fxEffect: moneyString(w.fxEffect),
      income: moneyString(w.income),
      fees: moneyString(w.fees),
      closing: moneyString(w.closing),
      quality: QUALITY[windowFlagQuality(series, start, end)]
    };
  });

  let missingCashFx: string[] = [];
  await section(errors, "movers", () => null, async () => {
    const holdingData = await loadHoldingPeriodData(ctx, start, end);
    const figures = instrumentFigures(holdingData);
    const instruments = await loadInstruments(ctx, figures.keys());
    data.headline.openInstruments = new Set(openPositions(holdingData).map((p) => p.track.instrumentId)).size;
    const ranked = [...figures.entries()]
      .filter(([, f]) => f.figures.hasExposure)
      .map(([id, f]) => {
        const info = instruments.get(id);
        return moverRow(id, instrumentToken(ctx.vault, id), f.figures, [...new Set(f.tracks.map((t) => t.accountId))].sort(), info?.name ?? id, info?.symbol ?? null);
      });
    data.movers = {
      top: ranked.filter((m) => new Decimal(m.contribution).gt(0)).sort((x, y) => new Decimal(y.contribution).comparedTo(new Decimal(x.contribution))).slice(0, 5),
      bottom: ranked.filter((m) => new Decimal(m.contribution).lt(0)).sort((x, y) => new Decimal(x.contribution).comparedTo(new Decimal(y.contribution))).slice(0, 5)
    };

    const cash: CashRow[] = (await loadCashRows(ctx, [end])).get(end) ?? [];
    missingCashFx = cash.filter((c) => c.fxMissing).map((c) => c.currency);
    const total = openPositions(holdingData).reduce((s, p) => s.plus(p.snapshot.value), new Decimal(0)).plus(cash.reduce((s, c) => s.plus(c.value ?? 0), new Decimal(0)));
    // The Overview breakdowns (asset class, instrument type) never need account-scope returns.
    const a: AllocationContext = { ctx, instruments, period: { start, end }, data: holdingData, accountSeries: new Map() };
    const returns = new SliceReturns(a);
    data.allocation = await section(errors, "allocation", () => [], () => buildBreakdown(a, "assetClass", cash, total, returns));
    data.instrumentTypes = await section(errors, "instrumentTypes", () => [], () => buildBreakdown(a, "instrumentType", cash, total, returns));
    return null;
  });

  data.errors = errors;
  return { data, missingCashFx };
}

export async function buildOverview(ctx: AnalyticsContext): Promise<OverviewData> {
  if (isEmptyContext(ctx)) {
    const asOf = ctx.run && !ctx.query.period.beforeInception && ctx.query.accountIds.length > 0 ? ctx.query.period.end : null;
    return { ...emptyOverview(ctx.query), trust: await buildTrust(ctx, asOf, []) };
  }
  const { data, missingCashFx } = await computeOverview(ctx);
  return { ...data, query: ctx.query, trust: await buildTrust(ctx, ctx.query.period.end, missingCashFx) };
}
