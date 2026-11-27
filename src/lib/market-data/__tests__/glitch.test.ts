import { describe, expect, it } from "vitest";
import { filterGlitches } from "@/lib/market-data/glitch";

function series(values: string[]) {
  return values.map((adjustedClose, index) => ({ date: `2024-01-${String(index + 1).padStart(2, "0")}`, adjustedClose }));
}

describe("filterGlitches", () => {
  it("drops an isolated 100× bar and reports it", () => {
    const bars = series(["10.1", "10.2", "10.0", "10.3", "10.1", "1015", "10.2", "10.4", "10.3", "10.1", "10.2"]);
    const { kept, dropped } = filterGlitches(bars);
    expect(kept).toHaveLength(10);
    expect(dropped).toEqual([expect.objectContaining({ date: "2024-01-06", close: "1015" })]);
    expect(Number(dropped[0].ratio)).toBeGreaterThan(80);
  });

  it("drops a 1/100 bar (pounds slipped into a pence series)", () => {
    const bars = series(["3460", "3470", "3480", "3490", "3500", "35.1", "3510", "3520", "3530", "3540"]);
    expect(filterGlitches(bars).dropped.map((bar) => bar.date)).toEqual(["2024-01-06"]);
  });

  it("keeps a genuine 40% gap", () => {
    const bars = series(["10", "10.1", "10.2", "10.1", "10", "6", "6.1", "6.2", "6.1", "6"]);
    const { kept, dropped } = filterGlitches(bars);
    expect(dropped).toEqual([]);
    expect(kept).toHaveLength(10);
  });

  it("drops two consecutive 100× bars and reports both", () => {
    const bars = series(["10", "10.1", "10.2", "10.1", "10", "1001", "1003", "10.2", "10.1", "10", "10.1", "10.2"]);
    const { dropped } = filterGlitches(bars);
    expect(dropped.map((bar) => bar.date)).toEqual(["2024-01-06", "2024-01-07"]);
  });

  it("leaves short series alone (too few neighbours to judge)", () => {
    const bars = series(["10", "1000", "10"]);
    expect(filterGlitches(bars).dropped).toEqual([]);
  });
});
