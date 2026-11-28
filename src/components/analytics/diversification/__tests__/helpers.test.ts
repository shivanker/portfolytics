import { describe, expect, it } from "vitest";
import { D } from "@/lib/decimal";
import { demoDiversification } from "@/lib/analytics/fixtures/demo";
import type { AllocationSlice, DiversificationData } from "@/lib/analytics/types";
import { fitTileLabel, layoutTreemap, textWidth, truncateToFit, wrapToFit } from "@/components/analytics/diversification/treemap-layout";
import {
  categoryMap,
  hasNegativeValue,
  historySeries,
  OTHER_BUCKET,
  resolveSelection,
  stackBounds,
  tileKeyForSelection,
  treemapCategories
} from "@/components/analytics/diversification/allocation";
import { concentrationRows, formatThreshold, thresholdFlag } from "@/components/analytics/diversification/concentration";
import { dimensionHref } from "@/components/analytics/diversification/MapControls";
import { parseDimension } from "@/components/analytics/diversification/dimensions";
import { basisSentence, returnBasisMix, tileExtra, tileFigure } from "@/components/analytics/diversification/AllocationMap";

function slice(bucket: string, value: string, weight: number, extra: Partial<AllocationSlice> = {}): AllocationSlice {
  return {
    dimension: "sector",
    bucket,
    label: bucket,
    value,
    weight,
    holdings: 1,
    periodReturn: null,
    isCash: false,
    isUnclassified: false,
    estimated: false,
    members: [],
    ...extra
  };
}

const ten = [
  slice("A", "400.00", 0.4),
  slice("B", "200.00", 0.2),
  slice("C", "100.00", 0.1),
  slice("D", "80.00", 0.08),
  slice("E", "60.00", 0.06),
  slice("F", "50.00", 0.05),
  slice("G", "40.00", 0.04),
  slice("H", "30.00", 0.03),
  slice("I", "25.00", 0.025),
  slice("J", "15.00", 0.015)
];

describe("treemap layout", () => {
  it("gives every tile an area exactly proportional to its value and fills the rectangle", () => {
    const items = ten.map((s) => ({ key: s.bucket, value: Number(s.value) }));
    const tiles = layoutTreemap(items, 700, 244);
    expect(tiles.map((t) => t.key)).toEqual(items.map((i) => i.key));
    const total = items.reduce((s, i) => s + i.value, 0);
    for (const tile of tiles) {
      expect(tile.w * tile.h).toBeCloseTo((tile.value / total) * 700 * 244, 6);
      expect(tile.x).toBeGreaterThanOrEqual(0);
      expect(tile.y).toBeGreaterThanOrEqual(0);
      expect(tile.x + tile.w).toBeLessThanOrEqual(700 + 1e-9);
      expect(tile.y + tile.h).toBeLessThanOrEqual(244 + 1e-9);
    }
    expect(tiles.reduce((s, t) => s + t.w * t.h, 0)).toBeCloseTo(700 * 244, 6);
    // The largest item sits at the top-left corner.
    expect(tiles[0]).toMatchObject({ x: 0, y: 0 });
  });

  it("fills the whole area with one item and draws nothing for zero, negative or unmeasured input", () => {
    expect(layoutTreemap([{ key: "only", value: 5 }], 300, 200)).toEqual([{ key: "only", value: 5, x: 0, y: 0, w: 300, h: 200 }]);
    expect(layoutTreemap([{ key: "a", value: 0 }, { key: "b", value: -3 }], 300, 200)).toEqual([]);
    expect(layoutTreemap([{ key: "a", value: 1 }], 0, 200)).toEqual([]);
    const tiles = layoutTreemap([{ key: "a", value: 3 }, { key: "zero", value: 0 }, { key: "b", value: 1 }], 400, 100);
    expect(tiles.map((t) => t.key)).toEqual(["a", "b"]);
  });

  it("keeps the full name and figure in large tiles, one 12px line pair in medium tiles, and nothing in slivers", () => {
    const large = fitTileLabel(370, 237, "Information technology", "51.5%");
    expect(large).toMatchObject({ size: "large", name: "Information technology", figure: "51.5%", nameSize: 19, figureSize: 23 });

    const medium = fitTileLabel(96, 133, "Consumer discretionary", "8.0%");
    expect(medium.size).toBe("medium");
    expect(medium.nameSize).toBe(12);
    // Tall enough to wrap: "Consumer" on one line, the rest shortened on the second.
    expect(medium.nameLines[0]).toBe("Consumer");
    expect(medium.nameLines[1]).toMatch(/…$/);
    for (const line of medium.nameLines) expect(textWidth(line, 12)).toBeLessThanOrEqual(96 - 21);
    expect(medium.figure).toBe("8.0%");

    expect(fitTileLabel(72, 133, "Cash", "6.2%")).toMatchObject({ size: "small", name: "Cash", figure: null });
    expect(fitTileLabel(50, 60, "Utilities", "0.6%")).toMatchObject({ size: "small", name: null, figure: "0.6%" });
    expect(fitTileLabel(20, 20, "Utilities", "0.6%").size).toBe("none");
    expect(fitTileLabel(300, 12, "Utilities", "0.6%").size).toBe("none");
  });

  it("wraps a long name to two lines when the tile has the height, before truncating", () => {
    // 22 letters at 19 px need about 251 px; a 160 px tile has 139 px of room.
    const wide = fitTileLabel(160, 130, "Information technology", "15.2%");
    expect(wide).toMatchObject({ size: "large", nameLines: ["Information", "technology"], name: "Information technology", figure: "15.2%" });
    for (const line of wide.nameLines) expect(textWidth(line, 19)).toBeLessThanOrEqual(160 - 21);
    // A medium tile tall enough for two lines and the figure.
    expect(fitTileLabel(120, 70, "Consumer discretionary", "8.0%").nameLines).toEqual(["Consumer", "discretionary"]);
    // Too short for a second line: one line with an ellipsis, as before.
    const short = fitTileLabel(120, 48, "Consumer discretionary", "8.0%");
    expect(short.nameLines).toHaveLength(1);
    expect(short.nameLines[0]).toMatch(/…$/);
    // More words than two lines hold: the second line ends in an ellipsis.
    expect(wrapToFit("Exchange traded commodities and precious metals", 120, 12)).toEqual(["Exchange traded", "commodities and…"]);
    expect(wrapToFit("Diversified", 500, 12)).toEqual(["Diversified"]);
    expect(wrapToFit("Supercalifragilistic", 60, 12)).toEqual(["Superca…"]);
  });

  it("shortens names with an ellipsis only when at least four letters survive", () => {
    expect(truncateToFit("Diversified", 500, 12)).toBe("Diversified");
    expect(truncateToFit("Communication services", 60, 12)).toBe("Communi…");
    expect(truncateToFit("Communication services", 20, 12)).toBeNull();
  });
});

describe("category colours and Other", () => {
  it("keeps seven named categories and folds the rest into Other with an exact decimal value", () => {
    const map = categoryMap(ten);
    expect(map.visible.map((c) => c.bucket)).toEqual(["A", "B", "C", "D", "E", "F", "G", OTHER_BUCKET]);
    expect(map.visible.map((c) => c.color)).toEqual(["cat-1", "cat-2", "cat-3", "cat-4", "cat-5", "cat-6", "cat-7", "other"]);
    const other = map.visible.at(-1)!;
    expect(other.value).toBe("70.00");
    expect(map.folded.map((f) => f.bucket)).toEqual(["H", "I", "J"]);
    expect(map.colorOf.get("I")).toBe("other");
  });

  it("does not spend a colour on a zero-value bucket", () => {
    const map = categoryMap([slice("A", "10.00", 0.5), slice("Z", "0.00", 0), slice("B", "10.00", 0.5)]);
    expect(map.visible.map((c) => c.bucket)).toEqual(["A", "B"]);
    expect(map.colorOf.has("Z")).toBe(false);
  });

  it("colours the stacked history with the map's assignment and sends history-only buckets to Other", () => {
    const map = categoryMap(ten);
    const overTime: DiversificationData["overTime"] = {
      dimension: "sector",
      buckets: [...ten.map((s) => ({ bucket: s.bucket, label: s.label })), { bucket: "GONE", label: "Gone" }],
      points: [
        { date: "2024-01-31", total: "100.00", complete: true, weights: { A: 0.5, GONE: 0.3, H: 0.2 }, values: { A: "50.00", GONE: "30.00", H: "20.00" } },
        { date: "2024-02-29", total: "0.00", complete: false, weights: {}, values: {} },
        { date: "2024-03-31", total: "100.00", complete: true, weights: { A: 0.9, B: 0.15 }, values: { A: "110.00", B: "15.00", CASH: "-25.00" } },
        { date: "2024-04-30", total: "1000.00", complete: true, weights: Object.fromEntries(ten.map((s) => [s.bucket, s.weight])), values: Object.fromEntries(ten.map((s) => [s.bucket, s.value])) }
      ]
    };
    const series = historySeries(overTime, map);
    const mapColours = new Map(treemapCategories(map).map((c) => [c.bucket, c.color]));
    for (const key of series.keys) expect(key.color).toBe(mapColours.get(key.key));
    expect(series.keys.map((k) => k.key)).toEqual(["A", "B", "C", "D", "E", "F", "G", OTHER_BUCKET]);
    const [first, incomplete, negative, last] = series.points;
    expect(first.weights[OTHER_BUCKET]).toBeCloseTo(0.5, 9);
    expect(first.values[OTHER_BUCKET]).toBe("50.00");
    expect(incomplete.stackable).toBe(false);
    expect(negative.stackable).toBe(false);
    expect(last.values[OTHER_BUCKET]).toBe("70.00");
    expect(series.skipped).toBe(2);
    const bounds = stackBounds(last, series.keys);
    expect(bounds[0][0]).toBe(0);
    expect(bounds.at(-1)![1]).toBeCloseTo(1, 12);
  });

  it("registers a distinct Other band for a history-only bucket even when it ends at zero", () => {
    const three = [slice("A", "60.00", 0.6), slice("B", "40.00", 0.4)];
    const map = categoryMap(three);
    const series = historySeries(
      {
        dimension: "sector",
        buckets: [{ bucket: "A", label: "A" }, { bucket: "B", label: "B" }, { bucket: "SOLD", label: "Sold" }],
        points: [
          { date: "2023-12-31", total: "10.00", complete: true, weights: { SOLD: 1 }, values: { SOLD: "10.00" } },
          { date: "2024-12-31", total: "100.00", complete: true, weights: { A: 0.6, B: 0.4 }, values: { A: "60.00", B: "40.00" } }
        ]
      },
      map
    );
    expect(series.keys.map((k) => k.key)).toEqual(["A", "B", OTHER_BUCKET]);
    expect(series.points[1].weights[OTHER_BUCKET]).toBe(0);
    expect(series.points[1].values[OTHER_BUCKET]).toBe("0.00");
  });

  it("uses one assignment for the demo map, breakdown and history", () => {
    const slices = demoDiversification.breakdowns.sector;
    const map = categoryMap(slices);
    const series = historySeries(demoDiversification.overTime, map);
    expect(series.keys.filter((k) => k.key !== OTHER_BUCKET).map((k) => [k.key, k.color])).toEqual(
      map.visible.filter((c) => c.bucket !== OTHER_BUCKET).map((c) => [c.bucket, c.color])
    );
    // Other's value is the exact sum of the folded buckets.
    const other = map.visible.find((c) => c.bucket === OTHER_BUCKET)!;
    expect(other.value).toBe(map.folded.reduce((s, f) => s.plus(D(f.value)), D(0)).toFixed(2));
  });
});

describe("selection", () => {
  it("highlights Other for a folded bucket and opens Other's groups", () => {
    const map = categoryMap(ten);
    const folded = resolveSelection("I", ten, map);
    expect(folded).toMatchObject({ kind: "bucket", key: "I", inOther: true, color: "other" });
    expect(tileKeyForSelection(folded)).toBe(OTHER_BUCKET);
    const other = resolveSelection(OTHER_BUCKET, ten, map);
    expect(other).toMatchObject({ kind: "other", value: "70.00" });
    expect(other?.kind === "other" ? other.folded.map((s) => s.bucket) : []).toEqual(["H", "I", "J"]);
    expect(resolveSelection("NOPE", ten, map)).toBeNull();
    expect(resolveSelection(OTHER_BUCKET, ten.slice(0, 3), categoryMap(ten.slice(0, 3)))).toBeNull();
  });

  it("detects negative buckets that would make area mislead", () => {
    expect(hasNegativeValue([{ value: "10.00" }, { value: "-0.00" }])).toBe(false);
    expect(hasNegativeValue([{ value: "10.00" }, { value: "-5.00" }])).toBe(true);
  });
});

describe("concentration rows", () => {
  const largest = Array.from({ length: 10 }, (_, i) => ({ instrumentId: `i${i}`, instrumentToken: `t${i}`, name: `Name ${i}`, symbol: `S${i}`, accountIds: ["a"], value: "1.00", weight: 0.1, securitiesWeight: 0.1 }));
  const base = { top1: 0.2, top5: 0.6, top10: 0.9, largest };

  it("shows top 1, 5 and 10 with ten or more holdings", () => {
    expect(concentrationRows({ ...base, instrumentCount: 21 }).map((r) => [r.label, r.positions.length])).toEqual([
      ["Top holding", 1],
      ["Top 5 holdings", 5],
      ["Top 10 holdings", 10]
    ]);
  });

  it("uses all available holdings once with fewer than five or fewer than ten", () => {
    expect(concentrationRows({ ...base, instrumentCount: 3, largest: largest.slice(0, 3) }).map((r) => [r.label, r.positions.length])).toEqual([
      ["Top holding", 1],
      ["All 3 holdings", 3]
    ]);
    expect(concentrationRows({ ...base, instrumentCount: 5, largest: largest.slice(0, 5) }).map((r) => r.label)).toEqual(["Top holding", "Top 5 holdings"]);
    expect(concentrationRows({ ...base, instrumentCount: 7, largest: largest.slice(0, 7) }).map((r) => r.label)).toEqual(["Top holding", "Top 5 holdings", "All 7 holdings"]);
    expect(concentrationRows({ ...base, instrumentCount: 1, largest: largest.slice(0, 1) }).map((r) => r.label)).toEqual(["Top holding"]);
    expect(concentrationRows({ ...base, instrumentCount: 0, largest: [] })).toEqual([]);
  });

  it("flags positions strictly above the threshold by symbol, and nothing for cash only", () => {
    expect(formatThreshold(0.1)).toBe("10%");
    expect(formatThreshold(0.125)).toBe("12.5%");
    const over = [
      { instrumentId: "m", instrumentToken: "tm", name: "Microsoft", symbol: "MSFT", weight: 0.12 },
      { instrumentId: "x", instrumentToken: "tx", name: "Fund X", symbol: null, weight: 0.11 }
    ];
    expect(thresholdFlag({ threshold: 0.1, overThreshold: over, instrumentCount: 5 })).toEqual({ label: "Over 10% of portfolio", names: "MSFT, Fund X" });
    expect(thresholdFlag({ threshold: 0.1, overThreshold: [], instrumentCount: 5 })).toBeNull();
    expect(thresholdFlag({ threshold: 0.1, overThreshold: over, instrumentCount: 0 })).toBeNull();
  });
});

describe("dimension URL state", () => {
  it("parses offered dimensions and falls back to sector", () => {
    expect(parseDimension("region")).toBe("region");
    expect(parseDimension("vehicle")).toBe("sector");
    expect(parseDimension(null)).toBe("sector");
  });

  it("keeps global and page parameters, omits the default and drops a stale selection", () => {
    expect(dimensionHref("/diversification", "?period=1Y&slice=US&colour=return", "region")).toBe("/diversification?period=1Y&colour=return&dimension=region");
    expect(dimensionHref("/diversification", "?dimension=region&slice=US", "sector")).toBe("/diversification");
  });
});

describe("return colour labels (review item 7)", () => {
  const ret = (value: number, annualised: boolean) => ({ value, annualised, basis: "MWR" as const, status: "OK" as const, window: null, estimated: false });
  const annual = slice("MSFT", "100.00", 0.12, { periodReturn: ret(0.542, true) });
  const short = slice("NEW", "10.00", 0.01, { periodReturn: ret(0.031, false) });
  const cash = slice("CASH", "5.00", 0.005, { isCash: true });

  it("decides the basis from every return, not the first slice", () => {
    expect(returnBasisMix([annual, cash])).toBe("ANNUAL");
    expect(returnBasisMix([short, cash])).toBe("PERIOD");
    expect(returnBasisMix([cash, annual, short])).toBe("MIXED");
    expect(returnBasisMix([cash])).toBeNull();
    expect(basisSentence("MIXED")).toMatch(/period return \(marked \*\)/);
  });

  it("labels the rate as IRR, marks a short-period exception, and prints the weight for large tiles", () => {
    expect(tileFigure({ slice: annual, weight: 0.12, value: "100.00" }, "return", true, "MIXED")).toBe("IRR +54.2%");
    expect(tileFigure({ slice: short, weight: 0.01, value: "10.00" }, "return", true, "MIXED")).toBe("IRR +3.1%*");
    expect(tileFigure({ slice: short, weight: 0.01, value: "10.00" }, "return", true, "PERIOD")).toBe("IRR +3.1%");
    expect(tileFigure({ slice: cash, weight: 0.005, value: "5.00" }, "return", true, "MIXED")).toBe("IRR —");
    expect(tileFigure({ slice: annual, weight: 0.12, value: "100.00" }, "category", true)).toBe("12.0%");
    expect(tileExtra({ weight: 0.12 }, "return", true)).toBe("12.0% weight");
    expect(tileExtra({ weight: 0.12 }, "return", false)).toBeNull();
    expect(tileExtra({ weight: 0.12 }, "category", true)).toBeNull();
    const large = fitTileLabel(180, 130, "NVIDIA", "IRR +54.2%", undefined, "12.0% weight");
    expect(large).toMatchObject({ size: "large", figure: "IRR +54.2%", extra: "12.0% weight" });
    // A large tile whose two-line name leaves no room for the extra line keeps the name and rate.
    const tight = fitTileLabel(180, 100, "Taiwan Semiconductor Manufacturing", "IRR +38.7%", undefined, "4.4% weight");
    expect(tight).toMatchObject({ size: "large", figure: "IRR +38.7%", extra: null });
    expect(tight.nameLines).toHaveLength(2);
  });
});
