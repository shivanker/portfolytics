/**
 * The one Decimal-to-float boundary for analytics (TECH_PLAN 5.1).
 *
 * Money, quantities, prices, and FX rates stay Decimal end to end and cross the API as decimal
 * strings. Only statistics (return rates, weights, wealth-index levels, drawdown fractions)
 * and display-only chart coordinates are floats, and every such conversion goes through this
 * file so it can be found with grep. `src/lib/analytics/math/__tests__/boundary.test.ts`
 * fails the build if `.toNumber()` appears anywhere else under `src/lib/analytics` or
 * `src/lib/valuation`.
 */
import { Decimal } from "@/lib/decimal";

/** A Decimal as a float, for statistics only. Never feed the result back into money maths. */
export function toStatFloat(d: Decimal): number {
  return d.toNumber();
}

/** `a / b` as a float fraction, or null when `b` is zero. */
export function statRatio(a: Decimal, b: Decimal): number | null {
  if (b.isZero()) return null;
  return toStatFloat(a.div(b));
}

/** Money as a chart coordinate: rounded to 2 dp, display only (BUILD_NOTES ruling 14). */
export function chartMoney(d: Decimal): number {
  return normaliseZero(toStatFloat(d.toDecimalPlaces(2)));
}

/** A rate or index level as a chart coordinate: rounded to 6 dp, display only. */
export function chartLevel(x: number | null): number | null {
  if (x === null || !Number.isFinite(x)) return null;
  return normaliseZero(Math.round(x * 1e6) / 1e6);
}

/** A native price as a chart coordinate: up to 6 dp, display only. */
export function chartPrice(d: Decimal): number {
  return normaliseZero(toStatFloat(d.toDecimalPlaces(6)));
}

/** A float statistic converted to a Decimal, for scaling money by a weight (exposure). */
export function weightToDecimal(weight: number): Decimal {
  return new Decimal(String(weight));
}

/** Money for DTO fields: a fixed 2 dp decimal string with no negative zero. */
export function moneyString(d: Decimal): string {
  const rounded = d.toDecimalPlaces(2);
  return rounded.isZero() ? "0.00" : rounded.toFixed(2);
}

/** Quantities and prices for DTO fields: full precision, trailing zeros trimmed. */
export function exactString(d: Decimal, places = 10): string {
  const rounded = d.toDecimalPlaces(places);
  // toFixed() with no argument never switches to exponent notation.
  return rounded.isZero() ? "0" : rounded.toFixed();
}

function normaliseZero(x: number): number {
  return Object.is(x, -0) ? 0 : x;
}
