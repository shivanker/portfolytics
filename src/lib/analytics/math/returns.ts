/**
 * Period returns from a daily value-and-flow series (TECH_PLAN 5.2–5.5): the money-weighted
 * return, the chain-linked time-weighted return, and the timing effect, each as a
 * `ReturnFigure`.
 */
import { addDays, daysBetween } from "@/lib/analytics/dates";
import { toStatFloat } from "@/lib/analytics/math/boundary";
import { chainLinkedTwr } from "@/lib/analytics/math/twr";
import { xirr, type CashFlow, type XirrResult } from "@/lib/analytics/math/xirr";
import type { LocalDate, ResolvedPeriod, ReturnFigure, ReturnStatus } from "@/lib/analytics/types";
import { Decimal } from "@/lib/decimal";

/** One calendar day of a scope: closing value and external flow (+ in), both in base. */
export type DailyPoint = { date: LocalDate; value: Decimal; flow: Decimal };

export type ReturnWindow = { start: LocalDate; end: LocalDate; days: number };

/**
 * The basis XIRR solves on. Windows of at least 365 days give an annual rate. Shorter windows
 * give the money-weighted return over the measured span (first flow to last flow), which is
 * (1+r)^(span/365) − 1 for the annual root r: the opening pseudo-flow sits on start − 1, so a
 * seeded window's span is its inclusive day count, and a spell that starts with a purchase is
 * measured from that purchase.
 */
export function basisDaysFor(days: number, span: number = days): number {
  return days >= 365 ? 365 : Math.max(span, 1);
}

export function unavailableReturn(basis: "MWR" | "TWR", status: ReturnStatus, window: ReturnWindow | null = null, estimated = false): ReturnFigure {
  return { value: null, annualised: window ? window.days >= 365 : false, basis, status, window, estimated };
}

/** Wraps an XIRR result for a window as a ReturnFigure. */
export function mwrFigure(result: XirrResult, window: ReturnWindow, estimated = false): ReturnFigure {
  const figure: ReturnFigure = {
    value: result.status === "OK" || result.status === "TOTAL_LOSS" ? result.rate : null,
    annualised: window.days >= 365,
    basis: "MWR",
    status: result.status,
    window,
    estimated
  };
  if (result.multipleRoots) figure.multipleRoots = true;
  return figure;
}

/** Solves XIRR for flows measured over `window` (opening flow on start − 1 if any). */
export function windowMwr(flows: CashFlow[], window: ReturnWindow, estimated = false): ReturnFigure {
  const nonZero = flows.filter((f) => f.amount !== 0);
  // No money at risk in the window: nothing to measure.
  if (nonZero.length === 0) return unavailableReturn("MWR", "INSUFFICIENT_DATA", window, estimated);
  const dates = new Set(nonZero.map((f) => f.date));
  const zeroTerminal = !dates.has(window.end) && flows.some((f) => f.amount === 0 && f.date === window.end);
  // Every flow on one date (a one-day window at inception) cannot establish a rate.
  if (dates.size + (zeroTerminal ? 1 : 0) < 2) return unavailableReturn("MWR", "INSUFFICIENT_DATA", window, estimated);
  const allDates = [...dates, ...(zeroTerminal ? [window.end] : [])].sort();
  const span = daysBetween(allDates[0], allDates[allDates.length - 1]);
  return mwrFigure(xirr(flows, { basisDays: basisDaysFor(window.days, span) }), window, estimated);
}

/** Looks up a day's point; null before the series starts or after it ends. */
type PointLookup = (date: LocalDate) => DailyPoint | undefined;

function lookupFor(points: DailyPoint[]): PointLookup {
  const byDate = new Map(points.map((p) => [p.date, p]));
  return (date) => byDate.get(date);
}

/**
 * The cash flows behind a period's money-weighted return: the opening value paid in on
 * start − 1, each day's external flow (deposits negative), and the closing value on end.
 */
export function periodCashFlows(points: DailyPoint[], period: Pick<ResolvedPeriod, "start" | "end">): CashFlow[] {
  const at = lookupFor(points);
  const openingDate = addDays(period.start, -1);
  const opening = at(openingDate)?.value;
  const flows: CashFlow[] = [];
  if (opening && !opening.isZero()) flows.push({ date: openingDate, amount: -toStatFloat(opening) });
  for (const p of points) {
    if (p.date < period.start || p.date > period.end || p.flow.isZero()) continue;
    flows.push({ date: p.date, amount: -toStatFloat(p.flow) });
  }
  const closing = at(period.end)?.value;
  if (closing) flows.push({ date: period.end, amount: toStatFloat(closing) });
  return flows;
}

/** The period's money-weighted return (annual for ≥ 365 days, else the period return). */
export function periodMoneyWeightedReturn(points: DailyPoint[], period: Pick<ResolvedPeriod, "start" | "end" | "days">, opts: { estimated?: boolean } = {}): ReturnFigure {
  const window = { start: period.start, end: period.end, days: period.days };
  const estimated = opts.estimated ?? false;
  if (period.days <= 0) return unavailableReturn("MWR", "INSUFFICIENT_DATA", null, estimated);
  return windowMwr(periodCashFlows(points, period), window, estimated);
}

/** Annualises a cumulative return for windows of at least 365 days. */
export function annualise(cumulative: number, days: number): number {
  return days >= 365 ? Math.pow(1 + cumulative, 365 / days) - 1 : cumulative;
}

/** The period's chain-linked time-weighted return, flows at the start of the day. */
export function periodTimeWeightedReturn(points: DailyPoint[], period: Pick<ResolvedPeriod, "start" | "end" | "days">, opts: { estimated?: boolean } = {}): ReturnFigure {
  const window = { start: period.start, end: period.end, days: period.days };
  const estimated = opts.estimated ?? false;
  const slice = twrSlice(points, period.start, period.end);
  const { cumulative } = chainLinkedTwr(slice);
  if (cumulative === null) return unavailableReturn("TWR", "INSUFFICIENT_DATA", window, estimated);
  const value = annualise(cumulative, period.days);
  if (!Number.isFinite(value)) return unavailableReturn("TWR", "INSUFFICIENT_DATA", window, estimated);
  return { value, annualised: period.days >= 365, basis: "TWR", status: "OK", window, estimated };
}

/**
 * The points chainLinkedTwr expects: the opening day (start − 1, value 0 when before the
 * series) followed by every day from start to end.
 */
export function twrSlice(points: DailyPoint[], start: LocalDate, end: LocalDate): DailyPoint[] {
  const openingDate = addDays(start, -1);
  const inRange = points.filter((p) => p.date >= openingDate && p.date <= end);
  if (inRange.length > 0 && inRange[0].date !== openingDate) {
    inRange.unshift({ date: openingDate, value: new Decimal(0), flow: new Decimal(0) });
  }
  return inRange;
}

/** Money-weighted minus time-weighted return, on the same dates and basis (TECH_PLAN 5.5). */
export function timingEffect(irr: ReturnFigure, twr: ReturnFigure): { effect: number | null; comparable: "ANNUALISED" | "PERIOD" } {
  const comparable = irr.annualised ? "ANNUALISED" : "PERIOD";
  if (irr.value === null || twr.value === null || irr.annualised !== twr.annualised) return { effect: null, comparable };
  return { effect: irr.value - twr.value, comparable };
}

/** Inclusive day count of a window. */
export function inclusiveDays(start: LocalDate, end: LocalDate): number {
  return daysBetween(start, end) + 1;
}
