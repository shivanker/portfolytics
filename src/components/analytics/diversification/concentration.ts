/**
 * Concentration presentation (DESIGN_SPEC "Concentration", BUILD_NOTES ruling 9). Pure.
 *
 * Effective holdings use security values only; the top 1/5/10 shares are of total
 * portfolio value including cash. With fewer than N holdings the row uses all available
 * ("All 3 holdings") and rows that would repeat the same set are dropped. Cash only gives
 * no rows and no flag.
 */
import type { DiversificationData } from "@/lib/analytics/types";
import { formatWeight } from "@/lib/ui/format";

type Concentration = DiversificationData["concentration"];
export type LargestPosition = Concentration["largest"][number];

export type ConcentrationRow = {
  key: "top1" | "top5" | "top10";
  label: string;
  weight: number;
  /** The positions behind the share, largest first (from `largest`, top 10 merged). */
  positions: LargestPosition[];
};

export function concentrationRows(c: Pick<Concentration, "top1" | "top5" | "top10" | "instrumentCount" | "largest">): ConcentrationRow[] {
  const count = c.instrumentCount;
  if (count <= 0) return [];
  const rows: ConcentrationRow[] = [{ key: "top1", label: "Top holding", weight: c.top1, positions: c.largest.slice(0, 1) }];
  if (count >= 5) rows.push({ key: "top5", label: "Top 5 holdings", weight: c.top5, positions: c.largest.slice(0, 5) });
  else if (count > 1) rows.push({ key: "top5", label: `All ${count} holdings`, weight: c.top5, positions: c.largest.slice(0, count) });
  if (count >= 10) rows.push({ key: "top10", label: "Top 10 holdings", weight: c.top10, positions: c.largest.slice(0, 10) });
  else if (count > 5) rows.push({ key: "top10", label: `All ${count} holdings`, weight: c.top10, positions: c.largest.slice(0, count) });
  return rows;
}

/** "10%", "12.5%": the threshold with only the decimals it needs. */
export function formatThreshold(threshold: number): string {
  const pct = Math.round(threshold * 10000) / 100;
  const decimals = Number.isInteger(pct) ? 0 : Number.isInteger(pct * 10) ? 1 : 2;
  return formatWeight(threshold, decimals);
}

/** "Over 10% of portfolio" with the flagged positions' symbols (or names), or null when none. */
export function thresholdFlag(c: Pick<Concentration, "threshold" | "overThreshold" | "instrumentCount">): { label: string; names: string } | null {
  if (c.instrumentCount <= 0 || c.overThreshold.length === 0) return null;
  return { label: `Over ${formatThreshold(c.threshold)} of portfolio`, names: c.overThreshold.map((p) => p.symbol ?? p.name).join(", ") };
}
