import { describe, expect, it } from "vitest";
import { addDays } from "@/lib/analytics/dates";
import { annualise, periodMoneyWeightedReturn, periodTimeWeightedReturn, timingEffect, type DailyPoint } from "@/lib/analytics/math/returns";
import { chainLinkedTwr, dailyReturns, dayFactor } from "@/lib/analytics/math/twr";
import { D } from "@/lib/decimal";

function series(start: string, rows: Array<[value: number | string, flow?: number | string]>): DailyPoint[] {
  return rows.map(([value, flow], i) => ({ date: addDays(start, i), value: D(value), flow: D(flow ?? 0) }));
}

describe("chainLinkedTwr", () => {
  it("no flows equals simple return", () => {
    const { cumulative, index } = chainLinkedTwr(series("2024-01-01", [[1000], [1050], [1029], [1100]]));
    expect(cumulative).toBeCloseTo(0.1, 12);
    expect(index.map((p) => p.level)).toEqual([1, 1.05, expect.closeTo(1.029, 12), expect.closeTo(1.1, 12)]);
  });

  it("a deposit is there from the start of the day and takes part in that day's return", () => {
    // Opening day 0 (nothing), day 1 deposit 1000 → 1000, day 2 → 1100, day 3 deposit 1100 → 2310.
    const { cumulative, index } = chainLinkedTwr(series("2024-01-01", [[0], [1000, 1000], [1100], [2310, 1100]]));
    expect(cumulative).toBeCloseTo(1.1 * 1.05 - 1, 12);
    expect(cumulative).toBeCloseTo(0.155, 12);
    expect(index[0]).toEqual({ date: "2024-01-01", level: 1 });
  });

  it("a deposit does not change TWR when prices are flat", () => {
    const { cumulative } = chainLinkedTwr(series("2024-01-01", [[1000], [1000], [6000, 5000], [6000], [6000]]));
    expect(cumulative).toBe(0);
  });

  it("a withdrawal leaves at the end of the day, so the day's move is measured on what was held", () => {
    // 1000 held; the day ends at 1010 before 400 is taken out, leaving 610: +1%.
    const { cumulative } = chainLinkedTwr(series("2024-01-01", [[1000], [610, -400]]));
    expect(cumulative).toBeCloseTo(0.01, 12);
  });

  it("selling everything a little below the previous close is that small loss, not −100%", () => {
    // Invented: worth 5000 at the previous close, everything sold and withdrawn for 4950 (−1%),
    // a day with nothing held, then a fresh deposit of 2000 that closes at 1990 and then 2089.5.
    const points = series("2023-05-08", [[4800], [5000], [0, -4950], [0], [1990, 2000], [2089.5]]);
    const { cumulative, index } = chainLinkedTwr(points);
    // Start-of-day timing would have read the sale day as 0 / (5000 − 4950) − 1 = −100%.
    expect(index[2].level / index[1].level - 1).toBeCloseTo(-0.01, 12);
    expect(dailyReturns(points).map((d) => d.r)).toEqual([
      expect.closeTo(5000 / 4800 - 1, 12),
      expect.closeTo(4950 / 5000 - 1, 12),
      null,
      expect.closeTo(1990 / 2000 - 1, 12),
      expect.closeTo(2089.5 / 1990 - 1, 12)
    ]);
    expect(cumulative).toBeCloseTo((5000 / 4800) * 0.99 * 0.995 * 1.05 - 1, 12);
    expect(index.every((p) => Number.isFinite(p.level))).toBe(true);
  });

  it("dayFactor times a day's net flow by its sign and returns null with no capital at risk", () => {
    expect(dayFactor(1000, 1650, 500)).toBeCloseTo(1.1, 12); // 1650 / (1000 + 500)
    expect(dayFactor(1000, 660, -440)).toBeCloseTo(1.1, 12); // (660 + 440) / 1000
    expect(dayFactor(0, 0, 0)).toBeNull();
    expect(dayFactor(0, 0, -10)).toBeNull(); // nothing held the night before
    expect(dayFactor(100, 0, -100)).toBe(1); // emptied at the close it was worth
    expect(dayFactor(-50, 0, 40)).toBeNull(); // a deposit that leaves no positive base
  });

  it("full liquidation breaks the chain without NaN", () => {
    // Day 2 withdraws everything at the previous close (a 0% day), day 3 holds nothing (no
    // return), day 4 a fresh deposit then +10%.
    const { cumulative, index } = chainLinkedTwr(series("2024-01-01", [[1000], [1100], [0, -1100], [0], [550, 500]]));
    expect(index.every((p) => Number.isFinite(p.level))).toBe(true);
    expect(cumulative).toBeCloseTo(1.1 * 1.1 - 1, 12);
  });

  it("returns null when no day had capital at risk", () => {
    expect(chainLinkedTwr(series("2024-01-01", [[0], [0], [0]])).cumulative).toBeNull();
  });
});

describe("period returns", () => {
  it("annualisation only for periods of a year or more", () => {
    expect(annualise(0.21, 730)).toBeCloseTo(Math.pow(1.21, 365 / 730) - 1, 12);
    expect(annualise(0.05, 364)).toBe(0.05);
    // 400 days of +10% overall.
    const rows: Array<[number]> = Array.from({ length: 401 }, (_, i) => [1000 * Math.pow(1.1, i / 400)]);
    const points = series("2023-01-01", rows);
    const twr = periodTimeWeightedReturn(points, { start: "2023-01-02", end: addDays("2023-01-01", 400), days: 400 });
    expect(twr.annualised).toBe(true);
    expect(twr.value).toBeCloseTo(Math.pow(1.1, 365 / 400) - 1, 8);
    const short = periodTimeWeightedReturn(points, { start: "2023-01-02", end: "2023-03-01", days: 59 });
    expect(short.annualised).toBe(false);
    expect(short.value).toBeCloseTo(Math.pow(1.1, 59 / 400) - 1, 8);
  });

  it("period MWR seeds the opening value on start − 1 and solves on the window's own basis", () => {
    // Opening 1000 on 2024-03-31, deposit 500 on 2024-04-11, closing 1545 on 2024-04-30.
    const rows: Array<[number, number?]> = [[1000]];
    for (let i = 1; i <= 30; i++) rows.push(i === 11 ? [1520, 500] : i === 30 ? [1545] : [1000 + i]);
    const points = series("2024-03-31", rows);
    const figure = periodMoneyWeightedReturn(points, { start: "2024-04-01", end: "2024-04-30", days: 30 });
    expect(figure.annualised).toBe(false);
    expect(figure.window).toEqual({ start: "2024-04-01", end: "2024-04-30", days: 30 });
    // Check the root directly: −1000 at t=0, −500 at t=11/30, +1545 at t=1.
    const r = figure.value ?? NaN;
    expect(-1000 - 500 / Math.pow(1 + r, 11 / 30) + 1545 / (1 + r)).toBeCloseTo(0, 6);
  });

  it("a one-day window at inception cannot establish a rate", () => {
    const points = series("2024-01-01", [[0], [1000, 1000]]);
    const figure = periodMoneyWeightedReturn(points, { start: "2024-01-02", end: "2024-01-02", days: 1 });
    expect(figure).toMatchObject({ status: "INSUFFICIENT_DATA", value: null });
  });

  it("timing effect is IRR − TWR on the same basis, null when either side is undefined", () => {
    const window = { start: "2024-01-01", end: "2024-12-31", days: 366 };
    const irr = { value: 0.12, annualised: true, basis: "MWR" as const, status: "OK" as const, window, estimated: false };
    const twr = { value: 0.1, annualised: true, basis: "TWR" as const, status: "OK" as const, window, estimated: false };
    expect(timingEffect(irr, twr).effect).toBeCloseTo(0.02, 12);
    expect(timingEffect(irr, twr).comparable).toBe("ANNUALISED");
    expect(timingEffect({ ...irr, value: null, status: "NO_ROOT" }, twr).effect).toBeNull();
  });
});
