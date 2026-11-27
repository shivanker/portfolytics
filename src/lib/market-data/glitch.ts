/**
 * Glitch filter (TECH_PLAN 2.5): drops a bar whose close is about 100 times (80× to 120×),
 * or about a hundredth, of the median of its neighbours. That is Yahoo's occasional
 * pence/pound slip on London listings; no real equity moves 100× in a day. Run it on the
 * split-adjusted series, before un-adjustment, so a large split never looks like a glitch.
 */
import { D, type Decimal } from "@/lib/decimal";
import type { LocalDate } from "@/lib/analytics/types";

export const GLITCH_NEIGHBOURS_EACH_SIDE = 5;
const MIN_NEIGHBOURS = 4;
const LOW = D(80);
const HIGH = D(120);

export type DroppedBar = { date: LocalDate; close: string; neighbourMedian: string; ratio: string };

function median(values: Decimal[]): Decimal {
  const sorted = [...values].sort((a, b) => a.comparedTo(b));
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : sorted[mid - 1].add(sorted[mid]).div(2);
}

function isHundredfold(ratio: Decimal): boolean {
  if (ratio.gte(LOW) && ratio.lte(HIGH)) return true;
  const inverse = D(1).div(ratio);
  return inverse.gte(LOW) && inverse.lte(HIGH);
}

export function filterGlitches<T extends { date: LocalDate; adjustedClose: string }>(
  bars: T[]
): { kept: T[]; dropped: DroppedBar[] } {
  const values = bars.map((bar) => D(bar.adjustedClose));
  const kept: T[] = [];
  const dropped: DroppedBar[] = [];
  bars.forEach((bar, index) => {
    const neighbours = [
      ...values.slice(Math.max(0, index - GLITCH_NEIGHBOURS_EACH_SIDE), index),
      ...values.slice(index + 1, index + 1 + GLITCH_NEIGHBOURS_EACH_SIDE)
    ].filter((value) => value.gt(0));
    const value = values[index];
    if (neighbours.length >= MIN_NEIGHBOURS && value.gt(0)) {
      const reference = median(neighbours);
      const ratio = value.div(reference);
      if (isHundredfold(ratio)) {
        dropped.push({
          date: bar.date,
          close: bar.adjustedClose,
          neighbourMedian: reference.toString(),
          ratio: ratio.toDecimalPlaces(4).toString()
        });
        return;
      }
    }
    kept.push(bar);
  });
  return { kept, dropped };
}
