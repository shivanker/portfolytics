/**
 * Category colour assignment (DESIGN_SPEC "Visual language"): up to eight visible
 * categories take cat-1…cat-8 in descending end value. With more than eight, the seven
 * largest keep their colours and the rest fold into Other (the `other` token). Cash is a
 * named category like any other; Unclassified is a real bucket. Use one assignment per
 * scope and dimension for every chart on the page (treemap, stacked history, legend), so a
 * category keeps its colour everywhere. Pure.
 */
import { D } from "@/lib/decimal";
import type { DecimalString, InstrumentTypeBucket } from "@/lib/analytics/types";
import { CATEGORY_TOKENS, INSTRUMENT_TYPE_TOKENS, type ColorToken } from "@/lib/ui/tokens";

export const OTHER_BUCKET = "__OTHER__";
export const MAX_CATEGORIES = 8;

export type CategoryInput = { bucket: string; label: string; value: DecimalString; weight: number };

export type CategoryAssignment<T extends CategoryInput> = {
  /** Categories drawn with their own colour, in order, then Other (if any) last. */
  visible: Array<{ bucket: string; label: string; value: DecimalString; weight: number; color: ColorToken; members: T[] }>;
  /** bucket → colour for every input bucket (folded buckets map to `other`). */
  colorOf: Map<string, ColorToken>;
  /** Buckets folded into Other. */
  folded: T[];
};

/**
 * Assigns colours to slices already sorted by descending end value (the DTO order).
 * Other's value is an exact Decimal sum and its weight the sum of member weights.
 */
export function assignCategories<T extends CategoryInput>(slices: readonly T[], max = MAX_CATEGORIES): CategoryAssignment<T> {
  const fold = slices.length > max;
  const keep = fold ? slices.slice(0, max - 1) : slices.slice();
  const folded = fold ? slices.slice(max - 1) : [];
  const colorOf = new Map<string, ColorToken>();
  const visible: CategoryAssignment<T>["visible"] = keep.map((slice, i) => {
    const color = CATEGORY_TOKENS[i];
    colorOf.set(slice.bucket, color);
    return { bucket: slice.bucket, label: slice.label, value: slice.value, weight: slice.weight, color, members: [slice] };
  });
  if (folded.length) {
    for (const slice of folded) colorOf.set(slice.bucket, "other");
    visible.push({
      bucket: OTHER_BUCKET,
      label: "Other",
      value: folded.reduce((sum, s) => sum.plus(D(s.value)), D(0)).toFixed(2),
      weight: folded.reduce((sum, s) => sum + s.weight, 0),
      color: "other",
      members: folded.slice()
    });
  }
  return { visible, colorOf, folded: folded.slice() };
}

/** Stable semantic fill for an instrument-type bucket (STOCK, FUND, ETC, CASH, OTHER). */
export function instrumentTypeColor(bucket: string): ColorToken {
  return INSTRUMENT_TYPE_TOKENS[bucket as InstrumentTypeBucket] ?? "other";
}

/** Plain-language instrument-type labels used by the glance bar. */
export const INSTRUMENT_TYPE_LABELS: Record<InstrumentTypeBucket, string> = {
  STOCK: "Single stocks",
  FUND: "Funds and ETFs",
  ETC: "Exchange-traded commodities",
  CASH: "Cash",
  OTHER: "Other"
};
