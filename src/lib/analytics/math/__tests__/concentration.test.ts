import { describe, expect, it } from "vitest";
import { concentration } from "@/lib/analytics/math/concentration";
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
