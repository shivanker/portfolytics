/**
 * Chart sampling (TECH_PLAN 7.3 growth points): every day for windows of at most 1,000 days;
 * otherwise weekly (counted back from the end) plus every date the caller must keep (flow
 * days, trades, extrema), the first date, and the end.
 */
import { daysBetween } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";

export const DAILY_SAMPLING_MAX_DAYS = 1000;

export function sampleDates(
  dates: LocalDate[],
  keep: Iterable<LocalDate> = [],
  maxDaily = DAILY_SAMPLING_MAX_DAYS
): { sampling: "DAILY" | "WEEKLY"; dates: LocalDate[] } {
  if (dates.length <= maxDaily) return { sampling: "DAILY", dates: [...dates] };
  const end = dates[dates.length - 1];
  const keepSet = new Set(keep);
  const out = dates.filter((d, i) => i === 0 || d === end || keepSet.has(d) || daysBetween(d, end) % 7 === 0);
  return { sampling: "WEEKLY", dates: out };
}
