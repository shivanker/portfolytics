/**
 * Allocation presentation logic for the Diversification page. Pure and client-safe.
 *
 * - One colour assignment per scope and dimension (`categoryMap`), shared by the treemap,
 *   the breakdown, the stacked history and every legend (DESIGN_SPEC "Visual language").
 * - The stacked history keeps the same ordered keys and colours through time; buckets that
 *   are folded or exist only in history go to Other, which stays a distinct band even when
 *   it ends at zero (`historySeries`).
 * - Selections reveal a bucket's constituents with the denominator fixed to the portfolio:
 *   member weights come straight from the DTO and are never renormalised (`resolveSelection`).
 * - Negative values (negative cash, liabilities) make areas misleading, so the page swaps
 *   the map and the stack for signed rows (`hasNegativeValue`).
 *
 * Money stays in decimal strings; Other's value is an exact Decimal sum. Weights and chart
 * coordinates are display numbers.
 */
import { D } from "@/lib/decimal";
import type { AllocationSlice, DecimalString, DiversificationData, LocalDate } from "@/lib/analytics/types";
import type { ColorToken } from "@/lib/ui/tokens";
import { assignCategories, OTHER_BUCKET, type CategoryAssignment } from "@/components/analytics/shared/categories";

export { OTHER_BUCKET };

export type CategoryMap = CategoryAssignment<AllocationSlice>;

/** The page's colour assignment: every non-zero slice, in the DTO's descending order. */
export function categoryMap(slices: readonly AllocationSlice[]): CategoryMap {
  return assignCategories(slices.filter((s) => !D(s.value).isZero()));
}

/** The colour a breakdown row or member carries (folded buckets share Other's colour). */
export function colourOf(map: CategoryMap, bucket: string): ColorToken | null {
  return map.colorOf.get(bucket) ?? null;
}

/** True when any slice is negative: areas would mislead, so show signed rows instead. */
export function hasNegativeValue(slices: readonly Pick<AllocationSlice, "value">[]): boolean {
  return slices.some((s) => D(s.value).isNegative() && !D(s.value).isZero());
}

/** Visible categories that can take area (positive value), for the treemap. */
export function treemapCategories(map: CategoryMap): CategoryMap["visible"] {
  return map.visible.filter((c) => D(c.value).gt(0));
}

// ---------------------------------------------------------------------------
// Selection (constituents with a fixed denominator)
// ---------------------------------------------------------------------------

export type Selection =
  | { kind: "bucket"; key: string; slice: AllocationSlice; color: ColorToken | null; inOther: boolean }
  | { kind: "other"; key: typeof OTHER_BUCKET; folded: AllocationSlice[]; value: DecimalString; weight: number };

/** Resolves the `slice` parameter against the current breakdown; unknown keys select nothing. */
export function resolveSelection(key: string | null | undefined, slices: readonly AllocationSlice[], map: CategoryMap): Selection | null {
  if (!key) return null;
  if (key === OTHER_BUCKET) {
    const other = map.visible.find((c) => c.bucket === OTHER_BUCKET);
    if (!other) return null;
    return { kind: "other", key: OTHER_BUCKET, folded: map.folded.slice(), value: other.value, weight: other.weight };
  }
  const slice = slices.find((s) => s.bucket === key);
  if (!slice) return null;
  return { kind: "bucket", key, slice, color: colourOf(map, key), inOther: map.folded.some((f) => f.bucket === key) };
}

/** The treemap tile that represents a selection (a folded bucket highlights Other). */
export function tileKeyForSelection(selection: Selection | null): string | null {
  if (!selection) return null;
  if (selection.kind === "other" || selection.inOther) return OTHER_BUCKET;
  return selection.key;
}

/** Valid values of the `slice` parameter for a breakdown. */
export function selectionKeys(slices: readonly AllocationSlice[], map: CategoryMap): string[] {
  return [...slices.map((s) => s.bucket), ...(map.folded.length ? [OTHER_BUCKET] : [])];
}

// ---------------------------------------------------------------------------
// Allocation over time
// ---------------------------------------------------------------------------

export type HistoryKey = { key: string; label: string; color: ColorToken };

export type HistoryPoint = {
  date: LocalDate;
  total: DecimalString;
  /** A positive, completely valued denominator with no negative bucket: draw the stack. */
  stackable: boolean;
  /** Display weights per history key (Other = the sum of every bucket outside the visible keys). */
  weights: Record<string, number>;
  /** Exact values per history key (Other is an exact Decimal sum). */
  values: Record<string, DecimalString>;
};

export type HistorySeries = { keys: HistoryKey[]; points: HistoryPoint[]; skipped: number };

/**
 * The stacked history in the map's colours. Visible categories keep their order; any bucket
 * that is folded at the end date or appears only in history goes to Other, which is
 * registered whenever such a bucket exists, even if it ends at zero.
 */
export function historySeries(overTime: DiversificationData["overTime"], map: CategoryMap): HistorySeries {
  const named = map.visible.filter((c) => c.bucket !== OTHER_BUCKET);
  const namedKeys = new Set(named.map((c) => c.bucket));
  const historicalOnly = overTime.buckets.some((b) => !namedKeys.has(b.bucket));
  const keys: HistoryKey[] = named.map((c) => ({ key: c.bucket, label: c.label, color: c.color }));
  if (map.folded.length || historicalOnly) keys.push({ key: OTHER_BUCKET, label: "Other", color: "other" });
  const hasOther = keys.some((k) => k.key === OTHER_BUCKET);

  let skipped = 0;
  const points = overTime.points.map((p) => {
    const weights: Record<string, number> = {};
    const values: Record<string, DecimalString> = {};
    let otherWeight = 0;
    let otherValue = D(0);
    let negative = false;
    for (const value of Object.values(p.values)) if (D(value).isNegative() && !D(value).isZero()) negative = true;
    for (const k of named) {
      weights[k.bucket] = p.weights[k.bucket] ?? 0;
      values[k.bucket] = p.values[k.bucket] ?? "0.00";
    }
    for (const [bucket, w] of Object.entries(p.weights)) if (!namedKeys.has(bucket)) otherWeight += w;
    for (const [bucket, v] of Object.entries(p.values)) if (!namedKeys.has(bucket)) otherValue = otherValue.plus(D(v));
    if (hasOther) {
      weights[OTHER_BUCKET] = otherWeight;
      values[OTHER_BUCKET] = otherValue.toFixed(2);
    }
    const stackable = p.complete && D(p.total).gt(0) && !negative;
    if (!stackable) skipped += 1;
    return { date: p.date, total: p.total, stackable, weights, values };
  });
  return { keys, points, skipped };
}

/** Cumulative stack bounds for one point, in key order: [lower, upper] per key (0–1). */
export function stackBounds(point: Pick<HistoryPoint, "weights">, keys: readonly Pick<HistoryKey, "key">[]): Array<[number, number]> {
  let low = 0;
  const total = keys.reduce((s, k) => s + Math.max(0, point.weights[k.key] ?? 0), 0);
  // Normalise display rounding so the stack closes at exactly 100%.
  const scale = total > 0 ? 1 / total : 0;
  return keys.map((k) => {
    const high = low + Math.max(0, point.weights[k.key] ?? 0) * scale;
    const bounds: [number, number] = [low, high];
    low = high;
    return bounds;
  });
}
