/**
 * Drawdown on the TWR wealth index (TECH_PLAN 5.10), never on value, because value includes
 * deposits. dd_D = level_D / max_{s≤D} level_s − 1. The recovery date is the first date after
 * the trough where the level regains the peak level; null when not yet recovered.
 */
import { daysBetween } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";

export type DrawdownPoint = { date: LocalDate; drawdown: number; level: number; peakDate: LocalDate };
export type MaxDrawdown = { depth: number; peak: LocalDate; trough: LocalDate; recovered: LocalDate | null; daysToRecover: number | null };

export function drawdown(index: Array<{ date: LocalDate; level: number }>): {
  series: DrawdownPoint[];
  max: MaxDrawdown | null;
  current: number | null;
} {
  const series: DrawdownPoint[] = [];
  if (index.length === 0) return { series, max: null, current: null };
  let peak = index[0].level;
  let peakDate = index[0].date;
  let max: { depth: number; peak: LocalDate; trough: LocalDate; peakLevel: number } | null = null;
  for (const point of index) {
    if (point.level >= peak) {
      peak = point.level;
      peakDate = point.date;
    }
    const dd = peak > 0 ? point.level / peak - 1 : 0;
    series.push({ date: point.date, drawdown: dd, level: point.level, peakDate });
    if (dd < 0 && (max === null || dd < max.depth)) max = { depth: dd, peak: peakDate, trough: point.date, peakLevel: peak };
  }
  if (max === null) return { series, max: null, current: series[series.length - 1].drawdown };
  const found = max;
  const recovery = index.find((p) => p.date > found.trough && p.level >= found.peakLevel);
  return {
    series,
    max: {
      depth: found.depth,
      peak: found.peak,
      trough: found.trough,
      recovered: recovery?.date ?? null,
      daysToRecover: recovery ? daysBetween(found.peak, recovery.date) : null
    },
    current: series[series.length - 1].drawdown
  };
}
