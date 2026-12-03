/**
 * Holding-level figures for a period: loads the boundary snapshots and estimate flags for the
 * scope, then summarises one position or a group of positions with the pure
 * `summarizeHoldingPeriod` (TECH_PLAN 5.8).
 */
import { addDays } from "@/lib/analytics/dates";
import { firstAcquisitionDate, lifetimeTotals, summarizeHoldingPeriod, type HoldingPeriodSummary, type PositionHistory } from "@/lib/analytics/math/holding-returns";
import { loadPositionTracks, loadSnapshots, loadWindowEstimates, type PositionTrack, type PricedActivityRow, type SnapshotRow } from "@/lib/analytics/services/load";
import { memo } from "@/lib/analytics/services/memo";
import type { AnalyticsContext } from "@/lib/analytics/services/query";
import type { LocalDate, PriceSource } from "@/lib/analytics/types";
import { Decimal } from "@/lib/decimal";

export type HoldingPeriodData = {
  start: LocalDate;
  end: LocalDate;
  tracks: PositionTrack[]; // positions with a first row on or before `end`
  opening: Map<string, SnapshotRow>;
  closing: Map<string, SnapshotRow>;
  estimates: Map<string, { estimated: boolean; fx: Decimal; fees: Decimal }>;
  /** `summarizeTracks` results by track keys, kept on this request's loaded data. */
  figures?: Map<string, HoldingFigures>;
};

export function loadHoldingPeriodData(ctx: AnalyticsContext, start: LocalDate, end: LocalDate): Promise<HoldingPeriodData> {
  return memo(ctx, ["holding-period", ctx.run?.id ?? "none", ctx.userId, ctx.query.accountIds.join(","), start, end].join("|"), () => loadHoldingPeriodDataUncached(ctx, start, end));
}

async function loadHoldingPeriodDataUncached(ctx: AnalyticsContext, start: LocalDate, end: LocalDate): Promise<HoldingPeriodData> {
  const openingDate = addDays(start, -1);
  const [tracks, snapshots, estimates] = await Promise.all([
    loadPositionTracks(ctx),
    loadSnapshots(ctx, [openingDate, end]),
    loadWindowEstimates(ctx, start, end)
  ]);
  return {
    start,
    end,
    tracks: [...tracks.values()].filter((t) => t.firstDate <= end),
    opening: snapshots.get(openingDate) ?? new Map(),
    closing: snapshots.get(end) ?? new Map(),
    estimates
  };
}

export function historyOf(track: PositionTrack, data: HoldingPeriodData): PositionHistory {
  return { activity: track.activity, opening: data.opening.get(track.key), closing: data.closing.get(track.key) };
}

export type HoldingFigures = HoldingPeriodSummary & {
  estimated: boolean;
  priceSource: PriceSource;
  realisedLifetime: Decimal;
  incomeLifetime: Decimal;
  firstAcquired: LocalDate;
  /** The latest priced row on or before the end (closing snapshot, else last activity). */
  lastPriced: { price: Decimal; priceCurrency: string | null; priceDate: LocalDate | null; priceSource: PriceSource; fxRate: Decimal | null } | null;
};

function lastPricedRow(track: PositionTrack, end: LocalDate): PricedActivityRow | null {
  for (let i = track.activity.length - 1; i >= 0; i--) {
    const row = track.activity[i];
    if (row.date <= end && row.price !== null) return row;
  }
  return null;
}

/**
 * Figures for a set of positions over the data's period, memoised on the loaded data (which is
 * per request: `loadHoldingPeriodData` memoises on the request's context), never in the module.
 */
export function summarizeTracks(tracks: PositionTrack[], data: HoldingPeriodData): HoldingFigures {
  const key = tracks.map((t) => t.key).sort().join("|");
  const cache = (data.figures ??= new Map());
  const hit = cache.get(key);
  if (hit) return hit;
  const figures = computeFigures(tracks, data);
  cache.set(key, figures);
  return figures;
}

function computeFigures(tracks: PositionTrack[], data: HoldingPeriodData): HoldingFigures {
  const histories = tracks.map((t) => historyOf(t, data));
  const estimated = tracks.some((t) => data.estimates.get(t.key)?.estimated ?? false);
  const summary = summarizeHoldingPeriod(histories, { start: data.start, end: data.end }, { estimated });
  const lifetime = lifetimeTotals(histories, data.end);

  // Price of the largest open position at the end, else the latest priced activity.
  const openSnaps = tracks
    .map((t) => data.closing.get(t.key))
    .filter((s): s is SnapshotRow => s !== undefined && !s.quantity.isZero())
    .sort((a, b) => b.value.comparedTo(a.value));
  let lastPriced: HoldingFigures["lastPriced"] = null;
  let priceSource: PriceSource = "MARKET";
  if (openSnaps.length > 0) {
    const s = openSnaps[0];
    priceSource = openSnaps.find((x) => x.priceSource === "UNPRICED")?.priceSource ?? s.priceSource;
    lastPriced = s.price ? { price: s.price, priceCurrency: s.priceCurrency, priceDate: s.priceDate, priceSource: s.priceSource, fxRate: s.fxRate } : null;
  } else {
    const rows = tracks.map((t) => lastPricedRow(t, data.end)).filter((r): r is PricedActivityRow => r !== null);
    rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    const r = rows[0];
    if (r) {
      priceSource = r.priceSource;
      lastPriced = { price: r.price as Decimal, priceCurrency: r.priceCurrency, priceDate: r.priceDate, priceSource: r.priceSource, fxRate: r.fxRate };
    } else {
      const anyRow = tracks.flatMap((t) => t.activity.filter((a) => a.date <= data.end)).pop();
      if (anyRow) priceSource = anyRow.priceSource;
    }
  }
  const firstAcquired = tracks.map((t) => firstAcquisitionDate(t.activity) ?? t.firstDate).sort()[0];
  return { ...summary, estimated, priceSource, realisedLifetime: lifetime.realised, incomeLifetime: lifetime.income, firstAcquired, lastPriced };
}

export function groupByInstrument(tracks: PositionTrack[]): Map<string, PositionTrack[]> {
  const out = new Map<string, PositionTrack[]>();
  for (const t of tracks) out.set(t.instrumentId, [...(out.get(t.instrumentId) ?? []), t]);
  return out;
}

/** Instrument-level figures (merged across the scope's accounts) for every instrument held. */
export function instrumentFigures(data: HoldingPeriodData): Map<string, { tracks: PositionTrack[]; figures: HoldingFigures }> {
  const out = new Map<string, { tracks: PositionTrack[]; figures: HoldingFigures }>();
  for (const [instrumentId, tracks] of groupByInstrument(data.tracks)) out.set(instrumentId, { tracks, figures: summarizeTracks(tracks, data) });
  return out;
}
