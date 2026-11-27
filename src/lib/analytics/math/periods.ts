/**
 * Period slicing (TECH_PLAN 5.6, DESIGN_SPEC "Period control"). Civil dates, inclusive.
 *
 * - `end` is the valuation date unless CUSTOM.
 * - nM / nY: start = addMonths(end, −n) + 1 day; addMonths clamps the day of month, so
 *   31 Mar − 1M is 28/29 Feb and the window starts on 1 Mar.
 * - YTD starts on 1 January of end's year; ALL starts at inception.
 * - A start before inception is clamped to inception (`clampedToInception`). A window that
 *   ends before inception keeps its dates and sets `beforeInception` (the dated empty view).
 */
import { addDays, addMonths, daysBetween, endOfMonth, startOfMonth, startOfYear } from "@/lib/analytics/dates";
import type { LocalDate, PeriodKey, ResolvedPeriod } from "@/lib/analytics/types";

export type { PeriodKey } from "@/lib/analytics/types";

export class InvalidPeriodError extends RangeError {
  constructor(message: string) {
    super(message);
    this.name = "InvalidPeriodError";
  }
}

const TRAILING_MONTHS: Partial<Record<PeriodKey, number>> = { "1M": 1, "3M": 3, "6M": 6, "1Y": 12, "3Y": 36, "5Y": 60 };

export function resolvePeriod(
  key: PeriodKey,
  opts: { today: LocalDate; inception: LocalDate | null; from?: LocalDate; to?: LocalDate }
): ResolvedPeriod {
  const { today, inception } = opts;
  let end = today;
  let requestedStart: LocalDate;

  if (key === "CUSTOM") {
    if (!opts.from || !opts.to) throw new InvalidPeriodError("A custom period needs both from and to");
    if (opts.from > opts.to) throw new InvalidPeriodError("A custom period's from must not be after to");
    if (opts.to > today) throw new InvalidPeriodError("A custom period cannot end after the latest valuation date");
    requestedStart = opts.from;
    end = opts.to;
  } else if (key === "YTD") {
    requestedStart = startOfYear(end);
  } else if (key === "ALL") {
    requestedStart = inception ?? end;
  } else {
    const months = TRAILING_MONTHS[key];
    if (months === undefined) throw new InvalidPeriodError(`Unknown period ${String(key)}`);
    requestedStart = addDays(addMonths(end, -months), 1);
  }

  const beforeInception = inception !== null && end < inception;
  const clampedToInception = !beforeInception && inception !== null && requestedStart < inception;
  const start = clampedToInception ? (inception as LocalDate) : requestedStart;
  const days = daysBetween(start, end) + 1;
  return {
    key,
    start,
    end,
    days,
    clampedToInception,
    requestedStart,
    openingDate: addDays(start, -1),
    annualised: days >= 365,
    beforeInception
  };
}

export type CalendarWindow = { start: LocalDate; end: LocalDate; partial: boolean };
export type YearWindow = CalendarWindow & { year: number };
export type MonthWindow = CalendarWindow & { year: number; month: number };

/** Calendar years overlapping [start, end], clipped to it; clipped years are partial. */
export function calendarYears(start: LocalDate, end: LocalDate): YearWindow[] {
  const out: YearWindow[] = [];
  if (start > end) return out;
  for (let year = Number(start.slice(0, 4)); year <= Number(end.slice(0, 4)); year++) {
    const first = `${year}-01-01`;
    const last = `${year}-12-31`;
    const s = first < start ? start : first;
    const e = last > end ? end : last;
    out.push({ year, start: s, end: e, partial: s !== first || e !== last });
  }
  return out;
}

/** Calendar months overlapping [start, end], clipped to it; clipped months are partial. */
export function calendarMonths(start: LocalDate, end: LocalDate): MonthWindow[] {
  const out: MonthWindow[] = [];
  if (start > end) return out;
  for (let m = startOfMonth(start); m <= end; m = addMonths(m, 1)) {
    const last = endOfMonth(m);
    const s = m < start ? start : m;
    const e = last > end ? end : last;
    out.push({ year: Number(m.slice(0, 4)), month: Number(m.slice(5, 7)), start: s, end: e, partial: s !== m || e !== last });
  }
  return out;
}

/** Month ends inside [start, end], plus `end` itself when it is not a month end. */
export function monthEndsAndEnd(start: LocalDate, end: LocalDate): LocalDate[] {
  const out: LocalDate[] = [];
  if (start > end) return out;
  for (let m = endOfMonth(start); m <= end; m = endOfMonth(addDays(m, 1))) out.push(m);
  if (out[out.length - 1] !== end) out.push(end);
  return out;
}
