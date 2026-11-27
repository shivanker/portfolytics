/**
 * Money- and time-weighted returns of a scope series over a window, using the pure maths in
 * `math/returns.ts` and `math/twr.ts`. A window that starts before the series (a later-starting
 * account) is measured from the series' first day.
 */
import { addDays, daysBetween } from "@/lib/analytics/dates";
import { chartMoney } from "@/lib/analytics/math/boundary";
import { periodMoneyWeightedReturn, periodTimeWeightedReturn, twrSlice, unavailableReturn, type DailyPoint } from "@/lib/analytics/math/returns";
import { chainLinkedTwr, type TwrIndexPoint } from "@/lib/analytics/math/twr";
import { seriesIndex, windowEstimated, type FlowEntry, type ScopeSeries } from "@/lib/analytics/services/load";
import type { FlowMarker, LocalDate, ReturnFigure } from "@/lib/analytics/types";
import { moneyString } from "@/lib/analytics/math/boundary";

export type MeasuredWindow = { start: LocalDate; end: LocalDate; days: number } | null;

/** Clips [start, end] to the series; null when the series has no day in it. */
export function measuredWindow(s: ScopeSeries, start: LocalDate, end: LocalDate): MeasuredWindow {
  if (!s.start || !s.end || end < s.start || start > end) return null;
  const effectiveStart = start < s.start ? s.start : start;
  const effectiveEnd = end > s.end ? s.end : end;
  if (effectiveStart > effectiveEnd) return null;
  return { start: effectiveStart, end: effectiveEnd, days: daysBetween(effectiveStart, effectiveEnd) + 1 };
}

function point(s: ScopeSeries, i: number): DailyPoint {
  return { date: s.dates[i], value: s.total[i], flow: s.flow[i] };
}

/** Opening day, flow days inside the window, and the closing day: all XIRR needs. */
export function sparsePoints(s: ScopeSeries, start: LocalDate, end: LocalDate): DailyPoint[] {
  const out: DailyPoint[] = [];
  const opening = seriesIndex(s, addDays(start, -1));
  if (opening >= 0 && s.dates[opening] === addDays(start, -1)) out.push(point(s, opening));
  const a = seriesIndex(s, start);
  const b = seriesIndex(s, end);
  for (const i of s.flowDays) {
    if (s.dates[i] < start) continue;
    if (s.dates[i] > end) break;
    if (i !== b) out.push(point(s, i));
  }
  if (b >= 0 && b >= a) out.push(point(s, b));
  return out;
}

export function scopeMwr(s: ScopeSeries, start: LocalDate, end: LocalDate): ReturnFigure {
  const window = measuredWindow(s, start, end);
  if (!window) return unavailableReturn("MWR", "INSUFFICIENT_DATA");
  const estimated = windowEstimated(s, window.start, window.end);
  return periodMoneyWeightedReturn(sparsePoints(s, window.start, window.end), window, { estimated });
}

/** Dense daily points from start − 1 to end for TWR (the opening day is padded when absent). */
export function densePoints(s: ScopeSeries, start: LocalDate, end: LocalDate): DailyPoint[] {
  const a = Math.max(seriesIndex(s, addDays(start, -1)), 0);
  const b = seriesIndex(s, end);
  const out: DailyPoint[] = [];
  for (let i = a; i <= b; i++) out.push(point(s, i));
  return twrSlice(out, start, end);
}

export function scopeTwr(s: ScopeSeries, start: LocalDate, end: LocalDate): ReturnFigure {
  const window = measuredWindow(s, start, end);
  if (!window) return unavailableReturn("TWR", "INSUFFICIENT_DATA");
  const estimated = windowEstimated(s, window.start, window.end);
  return periodTimeWeightedReturn(densePoints(s, window.start, window.end), window, { estimated });
}

/** The TWR wealth index, 1.0 at the opening date (start − 1). */
export function scopeTwrIndex(s: ScopeSeries, start: LocalDate, end: LocalDate): TwrIndexPoint[] {
  return chainLinkedTwr(densePoints(s, start, end)).index;
}

/** One marker per account, day, and direction inside the window. */
export function flowMarkers(entries: FlowEntry[], start: LocalDate, end: LocalDate): FlowMarker[] {
  return entries
    .filter((e) => e.date >= start && e.date <= end)
    .map((e) => ({ date: e.date, accountId: e.accountId, kind: e.kind, amount: chartMoney(e.amount), amountBase: moneyString(e.amount), count: e.count }));
}

/** Number of external-flow ledger rows in the window. */
export function flowCount(entries: FlowEntry[], start: LocalDate, end: LocalDate): number {
  let n = 0;
  for (const e of entries) if (e.date >= start && e.date <= end) n += e.count;
  return n;
}
