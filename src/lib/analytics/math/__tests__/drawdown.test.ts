import { describe, expect, it } from "vitest";
import { addDays } from "@/lib/analytics/dates";
import { drawdown } from "@/lib/analytics/math/drawdown";

const index = (levels: number[]) => levels.map((level, i) => ({ date: addDays("2024-01-01", i), level }));

describe("drawdown", () => {
  it("finds depth, peak, trough, and recovery", () => {
    const result = drawdown(index([1, 1.2, 0.9, 1.0, 1.25]));
    expect(result.max).toEqual({ depth: expect.closeTo(-0.25, 12), peak: "2024-01-02", trough: "2024-01-03", recovered: "2024-01-05", daysToRecover: 3 });
    expect(result.series.map((p) => p.drawdown)).toEqual([0, 0, expect.closeTo(-0.25, 12), expect.closeTo(1 / 1.2 - 1, 12), 0]);
    expect(result.series[3].peakDate).toBe("2024-01-02");
    expect(result.current).toBe(0);
  });

  it("reports an ongoing drawdown with no recovery", () => {
    const result = drawdown(index([1, 1.1, 0.88, 0.99]));
    expect(result.max).toMatchObject({ depth: expect.closeTo(-0.2, 12), peak: "2024-01-02", trough: "2024-01-03", recovered: null, daysToRecover: null });
    expect(result.current).toBeCloseTo(0.99 / 1.1 - 1, 12);
  });

  it("a flat or rising series has no drawdown", () => {
    expect(drawdown(index([1, 1, 1.05])).max).toBeNull();
    expect(drawdown([]).current).toBeNull();
  });
});
