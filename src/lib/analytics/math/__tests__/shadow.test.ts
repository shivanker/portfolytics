import { describe, expect, it } from "vitest";
import { shadowCashFlows, shadowPortfolio } from "@/lib/analytics/math/shadow";
import { xirr } from "@/lib/analytics/math/xirr";
import { D } from "@/lib/decimal";

// GBP closes of the proxy; 2024-01-03 is a holiday with no close (carried from 01-02).
const benchmark = [
  { date: "2024-01-01", close: D(100) },
  { date: "2024-01-02", close: D(110) },
  { date: "2024-01-04", close: D(99) },
  { date: "2024-01-05", close: D(120) }
];

describe("shadowPortfolio", () => {
  it("one deposit tracks the benchmark return", () => {
    const result = shadowPortfolio({ flows: [{ date: "2024-01-02", amount: D(1000) }], benchmark, openingValue: D(0), start: "2024-01-02", end: "2024-01-05" });
    expect(result?.final.toFixed(6)).toBe(D(1000).mul(120).div(110).toFixed(6));
    expect(result?.coverageStart).toBe("2024-01-02");
  });

  it("flows replayed at flow-date closes (hand-computed units)", () => {
    // Opening £1,000 buys 10 units at 100; +£550 buys 5 at 110; −£495 sells 5 at 99.
    const result = shadowPortfolio({
      flows: [
        { date: "2024-01-02", amount: D(550) },
        { date: "2024-01-04", amount: D(-495) }
      ],
      benchmark,
      openingValue: D(1000),
      start: "2024-01-02",
      end: "2024-01-05"
    });
    expect(result).not.toBeNull();
    expect(result!.units.toString()).toBe("10");
    expect(result!.final.toString()).toBe("1200");
    expect(result!.points.map((p) => [p.date, p.value.toString()])).toEqual([
      ["2024-01-01", "1000"],
      ["2024-01-02", "1650"],
      ["2024-01-03", "1650"],
      ["2024-01-04", "990"],
      ["2024-01-05", "1200"]
    ]);
    expect(result!.clampedWithdrawals).toBe(0);
    // Shadow IRR on the same flows: −1000 (01-01), −550, +495, +1200 over a 4-day window.
    const irr = xirr(shadowCashFlows(result!, "2024-01-05"), { basisDays: 4 });
    expect(Math.abs((irr.rate ?? 0) - 0.1125682702070673)).toBeLessThan(1e-10);
  });

  it("an oversized withdrawal clamps and counts", () => {
    const result = shadowPortfolio({ flows: [{ date: "2024-01-04", amount: D(-2000) }], benchmark, openingValue: D(1000), start: "2024-01-02", end: "2024-01-05" });
    expect(result!.clampedWithdrawals).toBe(1);
    expect(result!.final.toString()).toBe("0");
    expect(result!.appliedFlows).toEqual([{ date: "2024-01-04", amount: D(-990) }]);
  });

  it("benchmark history starting late sets coverageStart and seeds with the actual value", () => {
    const late = benchmark.filter((b) => b.date >= "2024-01-02");
    const result = shadowPortfolio({
      flows: [
        { date: "2024-01-02", amount: D(500) },
        { date: "2024-01-05", amount: D(240) }
      ],
      benchmark: late,
      openingValue: D(1000),
      start: "2024-01-02",
      end: "2024-01-05",
      valueAt: (d) => (d === "2024-01-02" ? D(1540) : D(0))
    });
    expect(result!.coverageStart).toBe("2024-01-03");
    expect(result!.firstQuoteDate).toBe("2024-01-02");
    expect(result!.openingSeed.toString()).toBe("1540");
    // 1540 / 110 = 14 units; +240 at 120 buys 2 → 16 × 120 = 1920. The 01-02 flow is in the seed.
    expect(result!.final.toString()).toBe("1920");
  });

  it("no usable history → null", () => {
    expect(shadowPortfolio({ flows: [], benchmark: [], openingValue: D(1), start: "2024-01-02", end: "2024-01-05" })).toBeNull();
    expect(shadowPortfolio({ flows: [], benchmark: [{ date: "2024-02-01", close: D(1) }], openingValue: D(1), start: "2024-01-02", end: "2024-01-05" })).toBeNull();
  });
});
