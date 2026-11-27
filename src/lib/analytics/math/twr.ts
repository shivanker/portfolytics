/**
 * Chain-linked time-weighted return (TECH_PLAN 5.4, BUILD_NOTES ruling 3).
 *
 * External flows happen at the start of the day: r_D = V_D / (V_{D−1} + F_D) − 1, so a deposit
 * takes part in that day's return and the first funded day needs no special case. When
 * V_{D−1} + F_D ≤ 0 (no capital, or a full liquidation) the day's return is undefined and the
 * chain treats it as 0: the portfolio is idle that day.
 */
import { toStatFloat } from "@/lib/analytics/math/boundary";
import type { DailyPoint } from "@/lib/analytics/math/returns";
import type { LocalDate } from "@/lib/analytics/types";

export type TwrIndexPoint = { date: LocalDate; level: number };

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
    const base = previous + toStatFloat(points[i].flow);
    if (base > 0) {
      level *= value / base;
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
    const base = toStatFloat(points[i - 1].value) + toStatFloat(points[i].flow);
    out.push({ date: points[i].date, r: base > 0 ? toStatFloat(points[i].value) / base - 1 : null });
  }
  return out;
}
