import { describe, expect, it } from "vitest";
import { parseYahooChart } from "@/lib/market-data/providers/yahoo";
import type { DailyBarsResult } from "@/lib/market-data/providers/types";
import { processDailyBars } from "@/lib/market-data/store";
import { unadjustCloses, unadjustRanges } from "@/lib/market-data/unadjust";
import { fixture, rawExchange } from "./fixture-helpers";

const AFTER = new Date("2026-11-21T12:00:00Z");

function okBars(name: string, range: { from: string; to: string }) {
  const result = parseYahooChart(fixture(name), "X", range, AFTER, rawExchange(null)) as DailyBarsResult;
  if (result.kind !== "ok") throw new Error(`fixture ${name} did not parse`);
  return result;
}

function closesByDate(rows: Array<{ date: string; close: { toFixed(): string } }>) {
  return Object.fromEntries(rows.map((row) => [row.date, row.close.toFixed()]));
}

describe("unadjustCloses", () => {
  it("un-adjusts NVDA's 10:1 split: pre-split closes ×10, the ex-date close unchanged", () => {
    const nvda = okBars("yahoo/NVDA-2024-06.json", { from: "2024-05-31", to: "2024-06-14" });
    const raw = closesByDate(unadjustCloses(nvda.bars, nvda.splits));
    // TECH_PLAN 2.5 dates the 120.998 close 2024-06-07; Yahoo serves it on 2024-06-06.
    expect(raw["2024-06-06"]).toBe("1209.98");
    expect(raw["2024-06-07"]).toBe("1208.88");
    expect(raw["2024-06-10"]).toBe("121.79");
    expect(raw["2024-06-14"]).toBe("131.88");
  });

  it("un-adjusts ACB's 1:10 reverse split: 2021 adjusted closes × 0.1", () => {
    const acb = okBars("yahoo/ACB-reverse-split.json", { from: "2021-01-01", to: "2024-03-01" });
    expect(acb.splits).toEqual([{ exDate: "2024-02-20", numerator: "1", denominator: "10" }]);
    const raw = closesByDate(unadjustCloses(acb.bars, acb.splits));
    expect(raw["2021-01-21"]).toBe("11.17");
    expect(raw["2024-02-16"]).toBe("0.393");
    expect(raw["2024-02-20"]).toBe("3.47");
  });

  it("multiplies compounding splits after the bar", () => {
    const raw = unadjustCloses(
      [
        { date: "2024-01-02", adjustedClose: "5" },
        { date: "2024-02-02", adjustedClose: "10" },
        { date: "2024-03-02", adjustedClose: "20" }
      ],
      [
        { exDate: "2024-02-01", numerator: "2", denominator: "1" },
        { exDate: "2024-03-01", numerator: "3", denominator: "1" }
      ]
    );
    expect(closesByDate(raw)).toEqual({ "2024-01-02": "30", "2024-02-02": "30", "2024-03-02": "20" });
  });

  it("applies a split dated on a non-session day to the bars before it only", () => {
    const raw = unadjustCloses(
      [
        { date: "2024-06-07", adjustedClose: "100" }, // Friday
        { date: "2024-06-10", adjustedClose: "101" } // Monday
      ],
      [{ exDate: "2024-06-09", numerator: "4", denominator: "1" }] // Sunday
    );
    expect(closesByDate(raw)).toEqual({ "2024-06-07": "400", "2024-06-10": "101" });
  });

  it("a partial window equals full history on overlapping dates", () => {
    const full = okBars("yahoo/NVDA-2024-06.json", { from: "2024-05-31", to: "2024-06-14" });
    const fullRaw = closesByDate(unadjustCloses(full.bars, full.splits));
    for (const from of ["2024-06-05", "2024-06-10", "2024-06-12"]) {
      const window = okBars("yahoo/NVDA-2024-06.json", { from, to: "2024-06-14" });
      // A window response only carries the splits inside it, as Yahoo's would.
      const splits = window.splits.filter((split) => split.exDate >= from);
      const windowRaw = closesByDate(unadjustCloses(window.bars, splits));
      for (const [date, close] of Object.entries(windowRaw)) expect(close).toBe(fullRaw[date]);
    }
  });

  it("un-adjusts session lows and highs with the same factors", () => {
    const nvda = okBars("yahoo/NVDA-2024-06.json", { from: "2024-05-31", to: "2024-06-14" });
    const ranges = Object.fromEntries(unadjustRanges(nvda.bars, nvda.splits).map((row) => [row.date, [row.low.toFixed(), row.high.toFixed()]]));
    expect(ranges["2024-06-06"]).toEqual(["1183.2", "1255.87"]);
    expect(ranges["2024-06-10"]).toEqual(["117.01", "123.1"]);
  });

  it("rounds to the column scale of 10 decimal places", () => {
    const [row] = unadjustCloses([{ date: "2024-01-02", adjustedClose: "1" }], [{ exDate: "2024-02-01", numerator: "1", denominator: "3" }]);
    expect(row.close.toFixed()).toBe("0.3333333333");
  });
});

describe("processDailyBars", () => {
  it("leaves out a close that un-adjustment takes past its numeric(24,10) column, and names it", () => {
    const bars = [
      { date: "2024-06-06", adjustedClose: "9999999999999", adjustedLow: "9999999999990", adjustedHigh: "9999999999999" },
      { date: "2024-06-07", adjustedClose: "10000000000000", adjustedLow: "10000000000000", adjustedHigh: "10000000000000" },
      { date: "2024-06-10", adjustedClose: "6" }
    ];
    // A 10:1 split on 2024-06-10: the earlier closes are ×10, and 1e14 does not fit.
    const processed = processDailyBars({ bars, splits: [{ exDate: "2024-06-10", numerator: "10", denominator: "1" }] });
    expect(closesByDate(processed.closes)).toEqual({ "2024-06-06": "99999999999990", "2024-06-10": "6" });
    expect(processed.ranges.map((row) => row.date)).toEqual(["2024-06-06"]);
    expect(processed.unstorable).toEqual(["2024-06-07"]);
    expect(processDailyBars({ bars, splits: [] }).unstorable).toEqual([]);
  });
});
