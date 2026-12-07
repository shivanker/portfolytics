/**
 * When a figure carries the "includes estimated prices" flag (`ReturnFigure.estimated`, the
 * `estimated` booleans on period rows, month cells, holding rows and slices, and the
 * waterfall's quality). Documented in docs/analytics/WP3_NOTES.md "Estimated-price flag".
 *
 * The flag answers "would a reader be misled by treating this figure as market-priced?", so
 * it ignores short carries of a real close and estimates too small to matter. Chart point
 * quality and the evidence strip's coverage figures do not use these rules: they stay exact.
 *
 * Every threshold is here.
 */
import { MARKET_PRICE_SOURCES, type LocalDate, type PriceSource } from "@/lib/analytics/types";
import { daysBetween } from "@/lib/analytics/dates";
import { Decimal } from "@/lib/decimal";

/** A carried market close at most this many calendar days old counts as market-priced for the flag. */
export const MARKET_CARRY_TOLERANCE_DAYS = 10;
/** Estimates are material when estimate-priced securities exceed this share of the day's total value. */
export const MATERIAL_ESTIMATE_SHARE = new Decimal("0.01");
/** ...on the opening or closing valuation, or on more than this share of the window's days. */
export const MATERIAL_ESTIMATE_DAY_SHARE = 0.05;
/** A holding is flagged when estimate-priced on more than this share of the days it was held. */
export const HOLDING_ESTIMATE_DAY_SHARE = 0.05;

const MARKET_PRICED = new Set<string>(MARKET_PRICE_SOURCES);

/**
 * Whether a price source counts as market-priced: a fresh close (`MARKET`) or a live quote
 * (`MARKET_LIVE`, WP31). Every test of a price source against "MARKET" goes through this
 * (`is-market-priced.test.ts`).
 */
export function isMarketPriced(source: string): boolean {
  return MARKET_PRICED.has(source);
}

/** Estimated sources other than a carried market close (always estimates for the flag). */
export const ALWAYS_ESTIMATED_SOURCES = ["BROKER_SNAPSHOT", "TRADE_INTERPOLATED", "TRADE_CARRIED"] as const satisfies readonly PriceSource[];

/**
 * Whether a position-day's price counts as an estimate for the flag: a broker snapshot, a
 * trade-derived price, no price at all, or a market close carried more than
 * `MARKET_CARRY_TOLERANCE_DAYS` (a `MARKET_STALE` close within it counts as market-priced).
 */
export function countsAsEstimate(source: PriceSource, date: LocalDate, priceDate: LocalDate | null): boolean {
  if (isMarketPriced(source)) return false;
  if (source === "MARKET_STALE") return priceDate === null || daysBetween(priceDate, date) > MARKET_CARRY_TOLERANCE_DAYS;
  return true;
}

/**
 * A day on which estimates are material for a portfolio or account: estimate-priced securities
 * above `MATERIAL_ESTIMATE_SHARE` of the day's total value, or any open position with no usable
 * price (its weight is unknown, so it cannot be shown to be immaterial).
 */
export function isMaterialEstimateDay(estimatedValue: Decimal, unpricedPositions: number, totalValue: Decimal): boolean {
  if (unpricedPositions > 0) return true;
  if (!estimatedValue.gt(0)) return false;
  if (!totalValue.gt(0)) return true;
  return estimatedValue.gt(totalValue.times(MATERIAL_ESTIMATE_SHARE));
}

/**
 * A portfolio or account figure for a window is flagged when estimates are material at its
 * opening valuation or at its closing valuation, or on more than
 * `MATERIAL_ESTIMATE_DAY_SHARE` of its days.
 */
export function windowEstimatesMaterial(w: { openingMaterial: boolean; closingMaterial: boolean; materialDays: number; days: number }): boolean {
  if (w.openingMaterial || w.closingMaterial) return true;
  return w.days > 0 && w.materialDays > w.days * MATERIAL_ESTIMATE_DAY_SHARE;
}

/**
 * A per-holding figure is flagged when the holding is estimate-priced at the window's start
 * (its opening snapshot) or end, or on more than `HOLDING_ESTIMATE_DAY_SHARE` of the days it
 * was held in the window.
 */
export function holdingEstimated(h: { atStart: boolean; atEnd: boolean; estimatedDays: number; heldDays: number }): boolean {
  if (h.atStart || h.atEnd) return true;
  return h.heldDays > 0 && h.estimatedDays > h.heldDays * HOLDING_ESTIMATE_DAY_SHARE;
}
