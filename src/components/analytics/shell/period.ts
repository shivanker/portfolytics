/** Period presets, labels and custom-range validation (DESIGN_SPEC "Period control"). Pure. */
import { isLocalDate } from "@/lib/analytics/dates";
import type { LocalDate, PeriodKey, ResolvedPeriod } from "@/lib/analytics/types";
import { formatLocalDate } from "@/lib/ui/format";

export type PresetKey = Exclude<PeriodKey, "CUSTOM">;

export const PERIOD_PRESETS: ReadonlyArray<{ key: PresetKey; short: string; long: string }> = [
  { key: "1M", short: "1M", long: "1 month" },
  { key: "3M", short: "3M", long: "3 months" },
  { key: "6M", short: "6M", long: "6 months" },
  { key: "YTD", short: "YTD", long: "Year to date" },
  { key: "1Y", short: "1Y", long: "1 year" },
  { key: "3Y", short: "3Y", long: "3 years" },
  { key: "5Y", short: "5Y", long: "5 years" },
  { key: "ALL", short: "All", long: "All time" }
];

/** Subtitle wording after the date range: "Since inception", "1 year", "Custom dates". */
export function periodLabel(period: Pick<ResolvedPeriod, "key" | "clampedToInception">): string {
  if (period.key === "ALL") return "Since inception";
  if (period.key === "CUSTOM") return period.clampedToInception ? "Custom dates · from first activity" : "Custom dates";
  const preset = PERIOD_PRESETS.find((p) => p.key === period.key);
  const label = preset?.long ?? period.key;
  return period.clampedToInception ? `${label} · from first activity` : label;
}

/** The phone period button: "All time", "1Y", "Custom". */
export function periodButtonLabel(key: PeriodKey): string {
  if (key === "ALL") return "All time";
  if (key === "CUSTOM") return "Custom";
  return key;
}

/**
 * A custom range needs two valid dates, start ≤ end, and end ≤ the latest valuation date.
 * Returns the message to show, or null when the range can be applied. A range wholly
 * before inception is allowed: the page shows the dated empty view.
 */
export function validateCustomRange(from: string, to: string, latest: LocalDate | null): string | null {
  if (!from || !to) return "Enter both a start date and an end date.";
  if (!isLocalDate(from) || !isLocalDate(to)) return "Enter real calendar dates.";
  if (from > to) return "The start date must be on or before the end date.";
  if (latest && to > latest) return `The end date can’t be after ${formatLocalDate(latest)}, the latest valuation.`;
  return null;
}
