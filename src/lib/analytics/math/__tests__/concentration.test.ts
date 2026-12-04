import { describe, expect, it } from "vitest";
import { concentration, mergeLinesOfSecurities } from "@/lib/analytics/math/concentration";
import { D } from "@/lib/decimal";

describe("concentration", () => {
  const instruments = [
    { instrumentId: "a", value: D(500), isStock: true },
    { instrumentId: "b", value: D(250), isStock: false },
    { instrumentId: "c", value: D(250), isStock: false }
  ];

  it("weights [0.5, 0.25, 0.25] → effective N 2.667; top 1/5/10", () => {
    const result = concentration({ instruments, cashValue: D(0), threshold: 0.1 });
    expect(result.effectiveN).toBeCloseTo(8 / 3, 10);
    expect(result.top1).toBe(0.5);
    expect(result.top5).toBe(1);
    expect(result.top10).toBe(1);
    expect(result.singleStockWeight + result.fundWeight + result.cashWeight).toBeCloseTo(1, 12);
  });

  it("top weights include cash in the denominator; effective N excludes it", () => {
    const result = concentration({ instruments, cashValue: D(1000), threshold: 0.2 });
    expect(result.top1).toBe(0.25);
    expect(result.top5).toBe(0.5);
    expect(result.effectiveN).toBeCloseTo(8 / 3, 10);
    expect(result.cashWeight).toBe(0.5);
    expect(result.singleStockWeight).toBe(0.25);
    expect(result.fundWeight).toBe(0.25);
    expect(result.overThreshold).toEqual([{ instrumentId: "a", weight: 0.25 }]);
    expect(result.ranked[0]).toMatchObject({ instrumentId: "a", securitiesWeight: 0.5 });
  });

  it("flags strictly greater than the threshold only", () => {
    expect(concentration({ instruments, cashValue: D(1000), threshold: 0.25 }).overThreshold).toEqual([]);
  });

  it("one holding gives effective count 1 even with cash; cash only gives null", () => {
    expect(concentration({ instruments: [instruments[0]], cashValue: D(100), threshold: 0.1 }).effectiveN).toBe(1);
    expect(concentration({ instruments: [], cashValue: D(100), threshold: 0.1 }).effectiveN).toBeNull();
  });
});

describe("mergeLinesOfSecurities", () => {
  it("adds the trading lines of one ISIN together under the larger line, and leaves the rest alone", () => {
    const merged = mergeLinesOfSecurities([
      { instrumentId: "dollar", value: D(300), isin: "IE0000WPLN05", accountIds: ["x"] },
      { instrumentId: "sterling", value: D(700), isin: "ie0000wpln05", accountIds: ["y", "x"] },
      { instrumentId: "other", value: D(500), isin: "US0000WPXA04", accountIds: ["x"] },
      { instrumentId: "ticker-only-1", value: D(50), isin: null, accountIds: ["x"] },
      { instrumentId: "ticker-only-2", value: D(50), isin: null, accountIds: ["y"] }
    ]);
    expect(merged.map((m) => [m.instrumentId, m.value.toFixed(), [...m.accountIds].sort(), m.lineIds])).toEqual([
      ["sterling", "1000", ["x", "y"], ["dollar", "sterling"]],
      ["other", "500", ["x"], ["other"]],
      ["ticker-only-1", "50", ["x"], ["ticker-only-1"]],
      ["ticker-only-2", "50", ["y"], ["ticker-only-2"]]
    ]);
    // Two lines of 30% and 70% of a security are one holding of the whole, so one security is the top holding.
    const result = concentration({ instruments: merged.map((m) => ({ instrumentId: m.instrumentId, value: m.value, isStock: false })), cashValue: D(0), threshold: 0.6 });
    expect(result.top1).toBe(0.625);
    expect(result.overThreshold).toEqual([{ instrumentId: "sterling", weight: 0.625 }]);
  });

  it("keeps each line's own classification when the lines of a security are classified differently", () => {
    const merged = mergeLinesOfSecurities([
      { instrumentId: "larger", value: D(600), isin: "IE0000WPLN05", accountIds: ["x"], isStock: false },
      { instrumentId: "smaller", value: D(400), isin: "IE0000WPLN05", accountIds: ["x"], isStock: true }
    ]);
    expect(merged.map((m) => [m.instrumentId, m.value.toFixed(), m.stockValue.toFixed()])).toEqual([["larger", "1000", "400"]]);
    const result = concentration({ instruments: merged.map((m) => ({ instrumentId: m.instrumentId, value: m.value, isStock: false, stockValue: m.stockValue })), cashValue: D(0), threshold: 0.5 });
    expect(result.singleStockWeight).toBe(0.4);
    expect(result.fundWeight).toBe(0.6);
  });
});
