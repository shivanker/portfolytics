/**
 * Un-adjustment at fetch time (TECH_PLAN 2.5). Yahoo's `close` is split-adjusted for every
 * split after the bar up to the fetch time; every such split has an ex-date after the bar and
 * is therefore inside any window that ends today. Multiplying back by those splits' ratios
 * gives the raw tape, which matches ledger quantities (pre-split until a ledger SPLIT row).
 */
import { D, type Decimal } from "@/lib/decimal";
import type { LocalDate } from "@/lib/analytics/types";

/** The column scale of `MarketPrice.close`. */
export const CLOSE_SCALE = 10;

function splitRatios(splits: Array<{ exDate: LocalDate; numerator: string; denominator: string }>) {
  return splits
    .map((split) => ({ exDate: split.exDate, ratio: D(split.numerator).div(D(split.denominator)) }))
    .filter((split) => split.ratio.isFinite() && split.ratio.gt(0));
}

function factorFor(date: LocalDate, ratios: Array<{ exDate: LocalDate; ratio: Decimal }>): Decimal {
  let factor = D(1);
  for (const split of ratios) if (split.exDate > date) factor = factor.mul(split.ratio);
  return factor;
}

/**
 * raw(d) = adjustedClose(d) × Π { numerator / denominator : split with exDate > d },
 * rounded to 10 decimal places. A split on its ex-date applies to that day's close already,
 * so bars on or after the ex-date are unchanged.
 */
export function unadjustCloses(
  bars: Array<{ date: LocalDate; adjustedClose: string }>,
  splits: Array<{ exDate: LocalDate; numerator: string; denominator: string }>
): Array<{ date: LocalDate; close: Decimal }> {
  const ratios = splitRatios(splits);
  return bars.map((bar) => ({ date: bar.date, close: D(bar.adjustedClose).mul(factorFor(bar.date, ratios)).toDecimalPlaces(CLOSE_SCALE) }));
}

/** The same un-adjustment for each session's low and high, for bars that report them. */
export function unadjustRanges(
  bars: Array<{ date: LocalDate; adjustedLow?: string; adjustedHigh?: string }>,
  splits: Array<{ exDate: LocalDate; numerator: string; denominator: string }>
): Array<{ date: LocalDate; low: Decimal; high: Decimal }> {
  const ratios = splitRatios(splits);
  return bars
    .filter((bar) => bar.adjustedLow !== undefined && bar.adjustedHigh !== undefined)
    .map((bar) => {
      const factor = factorFor(bar.date, ratios);
      return { date: bar.date, low: D(bar.adjustedLow!).mul(factor), high: D(bar.adjustedHigh!).mul(factor) };
    });
}
