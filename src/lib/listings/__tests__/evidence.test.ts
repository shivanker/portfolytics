import { describe, expect, it } from "vitest";
import { evidenceOf } from "@/lib/listings/evidence";
import type { PriceCheck } from "@/lib/market-data/cross-check";

const check = (anchors: number, withinBand: number, passed: boolean | null, medianRatio: string | null = "1.001"): PriceCheck => ({
  anchors,
  withinBand,
  medianRatio: anchors > 0 ? medianRatio : null,
  medianDeviation: anchors > 0 ? "0.01" : null,
  medianCloseDeviation: anchors > 0 ? "0.01" : null,
  maxDeviation: anchors > 0 ? "0.02" : null,
  currencyPath: "GBP→GBP",
  passed,
  skipped: { noClose: 0, noFx: 0 }
});

describe("listing evidence", () => {
  it("says how many trade prices fall within a passing listing's prices, singular and plural", () => {
    expect(evidenceOf({ check: check(15, 14, true), pricedTrades: 15 })).toEqual({
      outcome: "PASSED",
      anchors: 15,
      withinBand: 14,
      medianRatio: "1.001",
      sentence: "14 of your 15 trade prices fall within this listing's prices on their days."
    });
    expect(evidenceOf({ check: check(1, 1, true), pricedTrades: 3 }).sentence).toBe("Your one trade price falls within this listing's prices on its day.");
  });

  it("says how few fall within a failing listing's prices, and hints at pence and pounds near 100 or a hundredth", () => {
    expect(evidenceOf({ check: check(15, 3, false), pricedTrades: 15 })).toMatchObject({ outcome: "FAILED", anchors: 15, withinBand: 3, sentence: "Only 3 of your 15 trade prices fall within this listing's prices on their days." });
    expect(evidenceOf({ check: check(15, 1, false), pricedTrades: 15 }).sentence).toBe("Only 1 of your 15 trade prices falls within this listing's prices on their days.");
    expect(evidenceOf({ check: check(1, 0, false), pricedTrades: 1 }).sentence).toBe("Your one trade price does not fall within this listing's prices on its day.");
    expect(evidenceOf({ check: check(6, 0, false), pricedTrades: 6 }).sentence).toBe("None of your 6 trade prices fall within this listing's prices on their days.");
    expect(evidenceOf({ check: check(4, 4, false), pricedTrades: 4 }).sentence).toBe("Your 4 trade prices sit further from this listing's prices than the check allows.");
    expect(evidenceOf({ check: check(1, 1, false), pricedTrades: 1 }).sentence).toBe("Your one trade price sits further from this listing's prices than the check allows.");
    const pence = "Your trade prices are about 100 times this listing's (or a hundredth): one of them is probably in pence and the other in pounds.";
    for (const ratio of ["100", "95.2", "104.9", "0.01", "0.0096", "0.0104"]) {
      expect(evidenceOf({ check: check(5, 0, false, ratio), pricedTrades: 5 }), ratio).toMatchObject({ outcome: "FAILED", medianRatio: ratio, sentence: pence });
    }
    for (const ratio of ["94", "106", "0.009", "0.011", "2"]) {
      expect(evidenceOf({ check: check(5, 0, false, ratio), pricedTrades: 5 }).sentence, ratio).not.toBe(pence);
    }
  });

  it("tells nothing to compare apart from no day to compare on", () => {
    expect(evidenceOf({ check: check(0, 0, null), pricedTrades: 4 })).toEqual({ outcome: "NOT_CHECKED", anchors: 0, withinBand: 0, medianRatio: null, sentence: "None of your trades falls on a day this listing has a price." });
    expect(evidenceOf({ check: check(0, 0, null), pricedTrades: 0 }).sentence).toBe("Your ledger has no trade price to compare with.");
    expect(evidenceOf({ check: null, pricedTrades: 0 }).sentence).toBe("Your ledger has no trade price to compare with.");
  });

  it("names each failure, and a failure wins over a check", () => {
    const cases = [
      ["not_found", "NO_DATA", "The price provider has no data for this listing."],
      ["no_bars_in_range", "NO_DATA", "This listing has no prices for the dates you held it."],
      ["no_currency", "NO_CURRENCY", "The price provider does not say which currency this listing is quoted in."],
      ["error", "ERROR", "The price provider could not be reached. Try again later."],
      ["not_fetched", "NOT_FETCHED", "Not checked yet."]
    ] as const;
    for (const [failure, outcome, sentence] of cases) {
      expect(evidenceOf({ check: check(3, 3, true), failure, pricedTrades: 3 })).toEqual({ outcome, anchors: 0, withinBand: 0, medianRatio: null, sentence });
    }
  });
});
