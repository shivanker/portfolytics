/**
 * Chain-linked time-weighted return (TECH_PLAN 5.4, BUILD_NOTES ruling 3 as amended by the
 * owner in WP12).
 *
 * A day's net external flow F_D is timed by its sign. Money in is there from the start of the
 * day: r_D = V_D / (V_{D−1} + F_D) − 1, so a deposit takes part in that day's return and the
 * first funded day needs no special case. Money out leaves at the end of the day:
 * r_D = (V_D − F_D) / V_{D−1} − 1, so what was withdrawn was at risk for the day it left.
 * Taking a withdrawal out at the start of the day instead leaves almost nothing as the day's
 * base when an account is emptied, and selling everything a fraction below the previous close
 * then reads as −100%, which zeroes every chain that includes the day.
 *
 * When the day's base (V_{D−1} + F_D for money in, V_{D−1} for money out) is not positive, no
 * capital was at risk: the day's return is undefined and the chain treats it as 0.
 *
 * `dayFactor` is the one place a daily return is formed; every chain (scope TWR, its wealth
 * index, drawdown, and the demo fixtures) goes through it.
 */
import { toStatFloat } from "@/lib/analytics/math/boundary";
import type { DailyPoint } from "@/lib/analytics/math/returns";
import type { LocalDate } from "@/lib/analytics/types";

export type TwrIndexPoint = { date: LocalDate; level: number };

/**
 * 1 + r_D for one day, or null when no capital was at risk. `flow` is the day's net external
 * flow (+ in): money in counts from the start of the day, money out at its end.
 */
export function dayFactor(previous: number, value: number, flow: number): number | null {
  if (flow >= 0) {
    const base = previous + flow;
    return base > 0 ? value / base : null;
  }
  return previous > 0 ? (value - flow) / previous : null;
}

/**
 * `points[0]` is the opening day (its flow is ignored) and carries level 1.0; each later point
 * is the next calendar day. `cumulative` is Π(1 + r_D) − 1 over the later points, or null when
 * no day had capital at risk.
 */
export function chainLinkedTwr(points: DailyPoint[]): { cumulative: number | null; index: TwrIndexPoint[] } {
  if (points.length === 0) return { cumulative: null, index: [] };
  const index: TwrIndexPoint[] = [{ date: points[0].date, level: 1 }];
  let level = 1;
  let funded = false;
  let previous = toStatFloat(points[0].value);
  for (let i = 1; i < points.length; i++) {
    const value = toStatFloat(points[i].value);
    const factor = dayFactor(previous, value, toStatFloat(points[i].flow));
    if (factor !== null) {
      level *= factor;
      funded = true;
    }
    index.push({ date: points[i].date, level });
    previous = value;
  }
  return { cumulative: funded ? level - 1 : null, index };
}

/** Daily returns r_D for each day after the opening point (null where undefined). */
export function dailyReturns(points: DailyPoint[]): Array<{ date: LocalDate; r: number | null }> {
  const out: Array<{ date: LocalDate; r: number | null }> = [];
  for (let i = 1; i < points.length; i++) {
    const factor = dayFactor(toStatFloat(points[i - 1].value), toStatFloat(points[i].value), toStatFloat(points[i].flow));
    out.push({ date: points[i].date, r: factor === null ? null : factor - 1 });
  }
  return out;
}
