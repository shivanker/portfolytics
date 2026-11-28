/**
 * Helpers shared by the page services: per-section error isolation and empty values for the
 * not-built and empty-scope states (BUILD_NOTES ruling 13).
 */
import { moneyString, toStatFloat } from "@/lib/analytics/math/boundary";
import { unavailableReturn } from "@/lib/analytics/math/returns";
import { Decimal } from "@/lib/decimal";
import type { ReturnFigure, SectionError } from "@/lib/analytics/types";
import { log, safeError } from "@/lib/log";

const SECTION_LABELS = {
  headline: "the headline figures",
  benchmark: "the benchmark comparison",
  growth: "portfolio growth",
  waterfall: "what changed",
  movers: "top movers",
  allocation: "allocation",
  instrumentTypes: "instrument types",
  calendarYears: "calendar-year returns",
  rollingIrr: "return history",
  benchmarkDuel: "the benchmark duel",
  monthly: "monthly returns",
  periodTable: "period detail",
  contributions: "contributions",
  drawdown: "drawdown",
  holdings: "holdings",
  attribution: "where returns came from",
  byAccount: "returns by account",
  breakdowns: "breakdowns",
  treemap: "the allocation map",
  concentration: "concentration",
  overTime: "allocation over time",
  classifications: "classifications",
  rows: "positions",
  summary: "the summary",
  priceSeries: "price history",
  positionSeries: "position history",
  transactions: "transactions"
} satisfies Record<string, string>;

/** A page section's name: one of the labelled sections above. */
export type SectionName = keyof typeof SECTION_LABELS;

/** Runs one section; on failure records a SectionError and returns the fallback. */
export async function section<T>(errors: SectionError[], name: SectionName, fallback: () => T, fn: () => Promise<T> | T): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    // The class and location only: an error message can carry values (rule 5).
    log.error("analytics.section_failed", { section: name, error: safeError(error) });
    errors.push({ section: name, message: `Couldn't load ${SECTION_LABELS[name]}.`, lastSuccessfulAt: null });
    return fallback();
  }
}

export const ZERO_MONEY = "0.00";

export function noReturn(basis: "MWR" | "TWR"): ReturnFigure {
  return unavailableReturn(basis, "INSUFFICIENT_DATA");
}

export function noBenchmark(basis: "MWR" | "TWR"): ReturnFigure {
  return unavailableReturn(basis, "NO_BENCHMARK");
}

/**
 * Starts loads a page will need so their database round trips overlap. The loaders are
 * memoised, so each section later awaits the same promise; a failure surfaces (and is retried)
 * in the section that needs it, never here.
 */
export function prefetch(...loads: Array<() => Promise<unknown>>): void {
  for (const load of loads) {
    try {
      load().catch(() => undefined);
    } catch {
      /* the section that needs it reports the error */
    }
  }
}

/**
 * DTO money is rounded to pennies. Derived fields are computed from the already-rounded parts,
 * so every documented identity (waterfall, period gain, month rows summing to their year,
 * attribution, holding contribution) holds exactly on the strings the UI shows.
 */
export function pennies(d: Decimal): Decimal {
  return d.toDecimalPlaces(2);
}

/** A holding's period figures as display strings: realised + unrealisedChange + income = contribution. */
export function contributionStrings(f: { contribution: Decimal; realised: Decimal; income: Decimal; unrealised: Decimal; unrealisedStart: Decimal }) {
  const contribution = pennies(f.contribution);
  const realised = pennies(f.realised);
  const income = pennies(f.income);
  return {
    contribution: moneyString(contribution),
    realised: moneyString(realised),
    income: moneyString(income),
    unrealised: moneyString(f.unrealised),
    unrealisedStart: moneyString(f.unrealisedStart),
    unrealisedChange: moneyString(contribution.minus(realised).minus(income)),
    contributionPennies: contribution
  };
}

/**
 * Rounds values to pennies so they sum exactly to `target` (default: their exact total, rounded),
 * moving single pennies by largest remainder. Used where a table must tie to a total.
 */
export function allocatePennies(values: Decimal[], target?: Decimal): Decimal[] {
  const rounded = values.map((v) => pennies(v));
  const goal = target ?? pennies(values.reduce((s, v) => s.plus(v), new Decimal(0)));
  // A whole number of pennies, so the float conversion is exact.
  let diff = Math.round(toStatFloat(goal.minus(rounded.reduce((s, v) => s.plus(v), new Decimal(0))).mul(100)));
  if (diff === 0 || values.length === 0) return rounded;
  const step = new Decimal(diff > 0 ? "0.01" : "-0.01");
  const order = values
    .map((v, i) => ({ i, remainder: v.minus(rounded[i]) }))
    .sort((a, b) => (diff > 0 ? b.remainder.comparedTo(a.remainder) : a.remainder.comparedTo(b.remainder)) || a.i - b.i);
  for (let k = 0; diff !== 0; k = (k + 1) % order.length) {
    rounded[order[k].i] = rounded[order[k].i].plus(step);
    diff += diff > 0 ? -1 : 1;
  }
  return rounded;
}
