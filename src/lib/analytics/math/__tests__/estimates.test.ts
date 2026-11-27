import { describe, expect, it } from "vitest";
import {
  countsAsEstimate,
  holdingEstimated,
  isMaterialEstimateDay,
  MARKET_CARRY_TOLERANCE_DAYS,
  MATERIAL_ESTIMATE_DAY_SHARE,
  MATERIAL_ESTIMATE_SHARE,
  windowEstimatesMaterial
} from "@/lib/analytics/math/estimates";
import { D } from "@/lib/decimal";

describe("estimated-price flag thresholds", () => {
  it("names its thresholds once", () => {
    expect(MARKET_CARRY_TOLERANCE_DAYS).toBe(10);
    expect(MATERIAL_ESTIMATE_SHARE.toString()).toBe("0.01");
    expect(MATERIAL_ESTIMATE_DAY_SHARE).toBe(0.05);
  });

  it("counts a market close carried up to 10 days as market-priced, and older carries and other estimates as estimates", () => {
    expect(countsAsEstimate("MARKET", "2026-01-05", "2026-01-02")).toBe(false);
    // A New Year carry: the last close is 6 to 10 days old.
    expect(countsAsEstimate("MARKET_STALE", "2026-01-02", "2025-12-23")).toBe(false);
    expect(countsAsEstimate("MARKET_STALE", "2026-01-02", "2025-12-27")).toBe(false);
    expect(countsAsEstimate("MARKET_STALE", "2026-01-03", "2025-12-23")).toBe(true);
    expect(countsAsEstimate("MARKET_STALE", "2026-01-03", null)).toBe(true);
    for (const source of ["BROKER_SNAPSHOT", "TRADE_INTERPOLATED", "TRADE_CARRIED", "UNPRICED"] as const) expect(countsAsEstimate(source, "2026-01-03", "2026-01-03")).toBe(true);
  });

  it("makes a day material above 1% of total value, or with any unpriced position", () => {
    expect(isMaterialEstimateDay(D("100"), 0, D("10000"))).toBe(false);
    expect(isMaterialEstimateDay(D("100.01"), 0, D("10000"))).toBe(true);
    expect(isMaterialEstimateDay(D("0"), 1, D("10000"))).toBe(true);
    expect(isMaterialEstimateDay(D("0"), 0, D("0"))).toBe(false);
    expect(isMaterialEstimateDay(D("5"), 0, D("0"))).toBe(true);
  });

  it("flags a window at either end, or on more than 5% of its days", () => {
    expect(windowEstimatesMaterial({ openingMaterial: true, closingMaterial: false, materialDays: 0, days: 365 })).toBe(true);
    expect(windowEstimatesMaterial({ openingMaterial: false, closingMaterial: true, materialDays: 0, days: 365 })).toBe(true);
    expect(windowEstimatesMaterial({ openingMaterial: false, closingMaterial: false, materialDays: 18, days: 365 })).toBe(false);
    expect(windowEstimatesMaterial({ openingMaterial: false, closingMaterial: false, materialDays: 19, days: 365 })).toBe(true);
    expect(windowEstimatesMaterial({ openingMaterial: false, closingMaterial: false, materialDays: 2, days: 30 })).toBe(true);
    expect(windowEstimatesMaterial({ openingMaterial: false, closingMaterial: false, materialDays: 0, days: 0 })).toBe(false);
  });

  it("flags a holding at its start or end, or on more than 5% of the days it was held", () => {
    expect(holdingEstimated({ atStart: true, atEnd: false, estimatedDays: 1, heldDays: 300 })).toBe(true);
    expect(holdingEstimated({ atStart: false, atEnd: true, estimatedDays: 1, heldDays: 300 })).toBe(true);
    expect(holdingEstimated({ atStart: false, atEnd: false, estimatedDays: 15, heldDays: 300 })).toBe(false);
    expect(holdingEstimated({ atStart: false, atEnd: false, estimatedDays: 16, heldDays: 300 })).toBe(true);
    expect(holdingEstimated({ atStart: false, atEnd: false, estimatedDays: 0, heldDays: 0 })).toBe(false);
  });
});
