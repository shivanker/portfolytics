/**
 * Diversification (`/diversification`), TECH_PLAN 6 and 7.3 with BUILD_NOTES section 3
 * "DiversificationData" and rulings 9, 10, 23, 24, 25. Allocation is as of the period end;
 * slice returns cover the period. Allocation over time applies the current classification to
 * every date.
 */
import { instrumentToken } from "@/lib/ledger/instrument-token";
import { classificationOptions } from "@/lib/analytics/classification/taxonomy";
import { statRatio, moneyString } from "@/lib/analytics/math/boundary";
import { concentration, mergeLinesOfSecurities } from "@/lib/analytics/math/concentration";
import { monthEndsAndEnd } from "@/lib/analytics/math/periods";
import {
  ACCOUNT_LIKE,
  bucketLabel,
  buildBreakdown,
  cashBucket,
  IN_TRANSIT_ACCOUNT,
  loadCashRows,
  openPositions,
  securityBucket,
  SliceReturns,
  tradingCurrency,
  type AllocationContext,
  type CashRow
} from "@/lib/analytics/services/allocation";
import { loadInstruments, type InstrumentInfo } from "@/lib/analytics/services/instruments";
import { loadAccountCashAt, loadAccountSeries, loadLedger, loadScopeSeries, loadScopeTransfers, loadSnapshots, transitCashAt, type AccountDaily } from "@/lib/analytics/services/load";
import { loadHoldingPeriodData } from "@/lib/analytics/services/positions";
import { isEmptyContext, type AnalyticsContext } from "@/lib/analytics/services/query";
import { prefetch, section, ZERO_MONEY } from "@/lib/analytics/services/shared";
import {
  DIMENSIONS,
  MULTIPLE_BUCKET,
  type ClassificationEditorRow,
  type Dimension,
  type DiversificationData,
  type ResolvedQuery,
  type SectionError,
  type TreemapNode
} from "@/lib/analytics/types";
import { Decimal } from "@/lib/decimal";

const ZERO = new Decimal(0);
export const DEFAULT_DIMENSION: Dimension = "sector";

export function isDimension(value: unknown): value is Dimension {
  return typeof value === "string" && (DIMENSIONS as readonly string[]).includes(value);
}

function emptyBreakdowns(): DiversificationData["breakdowns"] {
  return Object.fromEntries(DIMENSIONS.map((d) => [d, []])) as unknown as DiversificationData["breakdowns"];
}

export function emptyDiversification(query: ResolvedQuery, dimension: Dimension, overTimeDimension: Dimension, threshold: number): DiversificationData {
  return {
    query,
    asOf: query.period.end,
    total: ZERO_MONEY,
    securitiesValue: ZERO_MONEY,
    cashValue: ZERO_MONEY,
    dimension,
    breakdowns: emptyBreakdowns(),
    unclassifiedWeight: {},
    treemap: [],
    concentration: {
      top1: 0,
      top5: 0,
      top10: 0,
      effectiveN: null,
      singleStockWeight: 0,
      fundWeight: 0,
      cashWeight: 0,
      threshold,
      overThreshold: [],
      instrumentCount: 0,
      investedSecuritiesValue: ZERO_MONEY,
      portfolioValue: ZERO_MONEY,
      largest: []
    },
    overTime: { dimension: overTimeDimension, buckets: [], points: [] },
    lookThrough: { available: false, plannedVersion: "v2" },
    classifications: [],
    classificationOptions: classificationOptions(),
    errors: []
  };
}

async function editorRows(ctx: AnalyticsContext, instruments: Map<string, InstrumentInfo>, openValue: Map<string, Decimal>): Promise<ClassificationEditorRow[]> {
  const rows: ClassificationEditorRow[] = [];
  for (const info of instruments.values()) {
    const value = openValue.get(info.id);
    rows.push({
      instrumentId: info.id,
      instrumentToken: instrumentToken(ctx.vault, info.id),
      name: info.name,
      symbol: info.symbol,
      isOpen: value !== undefined,
      value: moneyString(value ?? ZERO),
      resolved: info.classification,
      supplied: info.supplied,
      override: info.override,
      overrideUpdatedAt: info.overrideUpdatedAt
    });
  }
  return rows.sort((a, b) => Number(b.isOpen) - Number(a.isOpen) || new Decimal(b.value).comparedTo(new Decimal(a.value)) || a.name.localeCompare(b.name));
}

async function overTimeSection(
  ctx: AnalyticsContext,
  a: AllocationContext,
  dimension: Dimension,
  endOrder: string[],
  accountSeries: Map<string, AccountDaily>
): Promise<DiversificationData["overTime"]> {
  const { start, end } = a.period;
  const dates = monthEndsAndEnd(start, end);
  const snapshots = await loadSnapshots(ctx, dates);
  const cashByCurrency = dimension === "currency" || dimension === "holding" ? await loadCashRows(ctx, dates) : null;
  const transfers = cashByCurrency ? [] : await loadScopeTransfers(ctx);
  const points = dates.map((date) => {
    const values = new Map<string, Decimal>();
    const add = (bucket: string, v: Decimal) => values.set(bucket, (values.get(bucket) ?? ZERO).plus(v));
    for (const snap of snapshots.get(date)?.values() ?? []) {
      if (snap.quantity.isZero()) continue;
      add(securityBucket(dimension, a.instruments.get(snap.instrumentId), snap.accountId, ctx, snap), snap.value);
    }
    let unpriced = 0;
    for (const [accountId, daily] of accountSeries) {
      const i = daily.byDate.get(date);
      if (i === undefined) continue;
      unpriced += daily.unpriced[i];
      if (!cashByCurrency && !daily.cash[i].isZero()) add(cashBucket(dimension, accountId, ctx.baseCurrency, ctx), daily.cash[i]);
    }
    // Money moving between two of the scope's accounts, held once (the cash rows carry it otherwise).
    for (const t of transitCashAt(transfers, date, ctx.baseCurrency)) add(cashBucket(dimension, IN_TRANSIT_ACCOUNT, t.currency, ctx), t.value);
    let cashMissing = false;
    for (const c of cashByCurrency?.get(date) ?? []) {
      if (c.value === null) cashMissing = true;
      else add(cashBucket(dimension, c.accountId, c.currency, ctx), c.value);
    }
    const total = [...values.values()].reduce((s, v) => s.plus(v), ZERO);
    const complete = total.gt(0) && unpriced === 0 && !cashMissing;
    return {
      date,
      total: moneyString(total),
      complete,
      weights: Object.fromEntries([...values].map(([k, v]) => [k, total.gt(0) ? statRatio(v, total) ?? 0 : 0])),
      values: Object.fromEntries([...values].map(([k, v]) => [k, moneyString(v)]))
    };
  });
  const seen = new Set(points.flatMap((p) => Object.keys(p.values)));
  const historyOnly = [...seen].filter((b) => !endOrder.includes(b)).map((bucket) => ({ bucket, label: bucketLabel(dimension, bucket, ctx, a.instruments) }));
  historyOnly.sort((x, y) => x.label.localeCompare(y.label));
  return {
    dimension,
    buckets: [...endOrder.map((bucket) => ({ bucket, label: bucketLabel(dimension, bucket, ctx, a.instruments) })), ...historyOnly],
    points
  };
}

async function computeDiversification(ctx: AnalyticsContext, dimension: Dimension, overTimeDimension: Dimension): Promise<DiversificationData> {
  const errors: SectionError[] = [];
  const { start, end } = ctx.query.period;
  const threshold = ctx.settings.concentrationThreshold;
  const data = emptyDiversification(ctx.query, dimension, overTimeDimension, threshold);
  prefetch(() => loadLedger(ctx), () => loadAccountCashAt(ctx, [end]), () => loadSnapshots(ctx, monthEndsAndEnd(start, end)));
  const [holdingData, accountSeries, scopeSeries, ledger] = await Promise.all([
    loadHoldingPeriodData(ctx, start, end),
    loadAccountSeries(ctx),
    loadScopeSeries(ctx),
    loadLedger(ctx)
  ]);
  const txInstruments = ledger.map((t) => t.instrumentId).filter((id): id is string => id !== null);
  const instrumentIds = new Set<string>([...holdingData.tracks.map((t) => t.instrumentId), ...txInstruments]);
  const instruments = await loadInstruments(ctx, instrumentIds);
  const cash: CashRow[] = (await loadCashRows(ctx, [end])).get(end) ?? [];
  const open = openPositions(holdingData);
  const securities = open.reduce((s, p) => s.plus(p.snapshot.value), ZERO);
  const cashValue = cash.reduce((s, c) => s.plus(c.value ?? 0), ZERO);
  const total = securities.plus(cashValue);
  data.total = moneyString(total);
  data.securitiesValue = moneyString(securities);
  data.cashValue = moneyString(cashValue);
  const a: AllocationContext = { ctx, instruments, period: { start, end }, data: holdingData, accountSeries, scopeSeries };
  const returns = new SliceReturns(a);

  data.breakdowns = await section(errors, "breakdowns", emptyBreakdowns, () => {
    const out = emptyBreakdowns();
    for (const d of DIMENSIONS) out[d] = buildBreakdown(a, d, cash, total, returns);
    return out;
  });
  data.unclassifiedWeight = Object.fromEntries(
    DIMENSIONS.map((d) => [d, data.breakdowns[d].find((s) => s.isUnclassified)?.weight ?? 0]).filter(([, w]) => (w as number) > 0)
  );

  // Instruments merged across the scope's accounts (one economic exposure).
  const merged = new Map<string, { value: Decimal; accountIds: Set<string>; snapshot: (typeof open)[number]["snapshot"] }>();
  for (const { track, snapshot } of open) {
    const m = merged.get(track.instrumentId) ?? { value: ZERO, accountIds: new Set<string>(), snapshot };
    m.value = m.value.plus(snapshot.value);
    m.accountIds.add(track.accountId);
    merged.set(track.instrumentId, m);
  }
  const weightOf = (v: Decimal) => (total.gt(0) ? statRatio(v, total) ?? 0 : 0);

  data.treemap = await section(errors, "treemap", () => [], () => {
    const nodes: TreemapNode[] = [];
    for (const [instrumentId, m] of merged) {
      const info = instruments.get(instrumentId);
      const accountIds = [...m.accountIds].sort();
      const buckets = Object.fromEntries(
        DIMENSIONS.map((d) => {
          if (!ACCOUNT_LIKE.has(d)) return [d, securityBucket(d, info, accountIds[0], ctx, m.snapshot)];
          const values = new Set(accountIds.map((id) => securityBucket(d, info, id, ctx)));
          return [d, values.size === 1 ? [...values][0] : MULTIPLE_BUCKET];
        })
      ) as Record<Dimension, string>;
      nodes.push({
        instrumentId,
        name: info?.name ?? instrumentId,
        symbol: info?.symbol ?? null,
        currency: tradingCurrency(info, m.snapshot),
        accountIds,
        value: moneyString(m.value),
        weight: weightOf(m.value),
        periodReturn: returns.forSlice("holding", instrumentId),
        buckets,
        lookThroughAvailable: false
      });
    }
    for (const c of cash) {
      const value = c.value ?? ZERO;
      nodes.push({
        instrumentId: null,
        name: `Cash (${c.currency})`,
        symbol: null,
        currency: c.currency,
        accountIds: [c.accountId],
        value: moneyString(value),
        weight: weightOf(value),
        periodReturn: null,
        buckets: Object.fromEntries(DIMENSIONS.map((d) => [d, cashBucket(d, c.accountId, c.currency, ctx)])) as Record<Dimension, string>,
        lookThroughAvailable: false
      });
    }
    return nodes.sort((x, y) => new Decimal(y.value).comparedTo(new Decimal(x.value)) || x.name.localeCompare(y.name));
  });

  data.concentration = await section(errors, "concentration", () => data.concentration, () => {
    // One entry per security: the trading lines of one ISIN are one exposure.
    const securities = mergeLinesOfSecurities(
      [...merged.entries()].map(([instrumentId, m]) => ({
        instrumentId,
        value: m.value,
        isin: instruments.get(instrumentId)?.isin ?? null,
        accountIds: m.accountIds,
        isStock: instruments.get(instrumentId)?.vehicle === "STOCK"
      }))
    );
    const accountsOf = new Map(securities.map((security) => [security.instrumentId, security.accountIds]));
    const result = concentration({
      instruments: securities.map((security) => ({
        instrumentId: security.instrumentId,
        value: security.value,
        isStock: instruments.get(security.instrumentId)?.vehicle === "STOCK",
        stockValue: security.stockValue
      })),
      cashValue,
      threshold
    });
    const name = (id: string) => instruments.get(id)?.name ?? id;
    const symbol = (id: string) => instruments.get(id)?.symbol ?? null;
    return {
      top1: result.top1,
      top5: result.top5,
      top10: result.top10,
      effectiveN: result.effectiveN,
      singleStockWeight: result.singleStockWeight,
      fundWeight: result.fundWeight,
      cashWeight: result.cashWeight,
      threshold,
      overThreshold: result.overThreshold.map((o) => ({ instrumentId: o.instrumentId, instrumentToken: instrumentToken(ctx.vault, o.instrumentId), name: name(o.instrumentId), symbol: symbol(o.instrumentId), weight: o.weight })),
      instrumentCount: securities.length,
      investedSecuritiesValue: moneyString(result.securitiesValue),
      portfolioValue: moneyString(result.portfolioValue),
      largest: result.ranked.slice(0, 10).map((r) => ({
        instrumentId: r.instrumentId,
        instrumentToken: instrumentToken(ctx.vault, r.instrumentId),
        name: name(r.instrumentId),
        symbol: symbol(r.instrumentId),
        accountIds: [...(accountsOf.get(r.instrumentId) ?? [])].sort(),
        value: moneyString(r.value),
        weight: r.weight,
        securitiesWeight: r.securitiesWeight
      }))
    };
  });

  data.overTime = await section(errors, "overTime", () => data.overTime, () =>
    overTimeSection(ctx, a, overTimeDimension, data.breakdowns[overTimeDimension].map((s) => s.bucket), accountSeries)
  );

  data.classifications = await section(errors, "classifications", () => [], () =>
    editorRows(ctx, instruments, new Map([...merged].map(([id, m]) => [id, m.value])))
  );

  data.errors = errors;
  return data;
}

export async function buildDiversification(ctx: AnalyticsContext, opts: { dimension?: Dimension; overTimeDimension?: Dimension }): Promise<DiversificationData> {
  const dimension = isDimension(opts.dimension) ? opts.dimension : DEFAULT_DIMENSION;
  const overTimeDimension = isDimension(opts.overTimeDimension) ? opts.overTimeDimension : dimension;
  if (isEmptyContext(ctx)) return emptyDiversification(ctx.query, dimension, overTimeDimension, ctx.settings.concentrationThreshold);
  const data = await computeDiversification(ctx, dimension, overTimeDimension);
  return { ...data, query: ctx.query };
}

