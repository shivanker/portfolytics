/**
 * Concentration (TECH_PLAN 6.4 with BUILD_NOTES rulings 9 and 25).
 *
 * - Instruments are merged across accounts before this runs (one economic exposure), and so are
 *   the trading lines of one security (`mergeLinesOfSecurities`): the same fund held on its dollar
 *   line and its sterling line is one exposure, not two.
 * - Effective number of holdings: 1 / Σ w², with weights normalised to positive security
 *   values only (cash excluded). null when there are no securities.
 * - Top 1/5/10, single-stock, fund, and cash weights are shares of total portfolio value
 *   including cash; singleStock + fund + cash = 1. "Fund" is every security that is not a
 *   single stock (ETFs, ETCs, funds, trusts, other, unclassified).
 * - A position is flagged when its weight is strictly greater than the threshold.
 */
import { statRatio } from "@/lib/analytics/math/boundary";
import { Decimal } from "@/lib/decimal";

export type ConcentrationInput = {
  /** `stockValue`: how much of `value` is single stock, for an entry merged from lines classified differently; else all or none by `isStock`. */
  instruments: Array<{ instrumentId: string; value: Decimal; isStock: boolean; stockValue?: Decimal }>;
  cashValue: Decimal;
  threshold: number;
};

export type ConcentrationResult = {
  top1: number;
  top5: number;
  top10: number;
  effectiveN: number | null;
  singleStockWeight: number;
  fundWeight: number;
  cashWeight: number;
  securitiesValue: Decimal;
  portfolioValue: Decimal;
  ranked: Array<{ instrumentId: string; value: Decimal; weight: number; securitiesWeight: number }>;
  overThreshold: Array<{ instrumentId: string; weight: number }>;
};

/**
 * One entry per security: instruments that share an ISIN are trading lines of one security and
 * are added together, under the id of the line with the greatest value (the lower id on a tie),
 * which is the line a page links to. `stockValue` is the part held on lines classified as single
 * stock. An instrument without an ISIN stays on its own.
 */
export function mergeLinesOfSecurities<T extends { instrumentId: string; value: Decimal; isin: string | null; accountIds: Iterable<string>; isStock?: boolean }>(
  lines: T[]
): Array<{ instrumentId: string; value: Decimal; stockValue: Decimal; accountIds: Set<string>; lineIds: string[] }> {
  const groups = new Map<string, T[]>();
  for (const line of lines) {
    const key = line.isin ? `isin:${line.isin.toUpperCase()}` : `id:${line.instrumentId}`;
    groups.set(key, [...(groups.get(key) ?? []), line]);
  }
  return [...groups.values()].map((group) => {
    const lead = [...group].sort((a, b) => b.value.comparedTo(a.value) || a.instrumentId.localeCompare(b.instrumentId))[0];
    return {
      instrumentId: lead.instrumentId,
      value: group.reduce((sum, line) => sum.plus(line.value), new Decimal(0)),
      // Each line keeps its own classification: the lead's is not applied to the whole.
      stockValue: group.reduce((sum, line) => (line.isStock ? sum.plus(line.value) : sum), new Decimal(0)),
      accountIds: new Set(group.flatMap((line) => [...line.accountIds])),
      lineIds: group.map((line) => line.instrumentId).sort()
    };
  });
}

export function effectiveNumberOfHoldings(weights: number[]): number | null {
  const sumSquares = weights.reduce((s, w) => s + w * w, 0);
  return sumSquares > 0 ? 1 / sumSquares : null;
}

export function concentration(input: ConcentrationInput): ConcentrationResult {
  const ranked = [...input.instruments].sort((a, b) => b.value.comparedTo(a.value) || a.instrumentId.localeCompare(b.instrumentId));
  const securitiesValue = ranked.reduce((s, i) => s.plus(i.value), new Decimal(0));
  const portfolioValue = securitiesValue.plus(input.cashValue);
  const weightOf = (v: Decimal) => (portfolioValue.gt(0) ? statRatio(v, portfolioValue) ?? 0 : 0);

  const positiveSecurities = ranked.filter((i) => i.value.gt(0));
  const positiveTotal = positiveSecurities.reduce((s, i) => s.plus(i.value), new Decimal(0));
  const effectiveN = positiveTotal.gt(0)
    ? effectiveNumberOfHoldings(positiveSecurities.map((i) => statRatio(i.value, positiveTotal) ?? 0))
    : null;

  const top = (n: number) => weightOf(ranked.slice(0, n).reduce((s, i) => s.plus(i.value), new Decimal(0)));
  const stockValue = ranked.reduce((s, i) => s.plus(i.stockValue ?? (i.isStock ? i.value : new Decimal(0))), new Decimal(0));
  const rankedOut = ranked.map((i) => ({
    instrumentId: i.instrumentId,
    value: i.value,
    weight: weightOf(i.value),
    securitiesWeight: securitiesValue.gt(0) ? statRatio(i.value, securitiesValue) ?? 0 : 0
  }));
  return {
    top1: top(1),
    top5: top(5),
    top10: top(10),
    effectiveN,
    singleStockWeight: weightOf(stockValue),
    fundWeight: weightOf(securitiesValue.minus(stockValue)),
    cashWeight: weightOf(input.cashValue),
    securitiesValue,
    portfolioValue,
    ranked: rankedOut,
    overThreshold: rankedOut.filter((i) => i.weight > input.threshold).map((i) => ({ instrumentId: i.instrumentId, weight: i.weight }))
  };
}
