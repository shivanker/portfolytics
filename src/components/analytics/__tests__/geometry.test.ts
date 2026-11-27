import { describe, expect, it } from "vitest";
import { waterfallGeometry, type WaterfallItem } from "@/components/analytics/shared/waterfall-geometry";
import { bandPath, formatAxisValue, linePath, minTickStep, nearestIndex, niceDomain, qualityRuns, sampleIndexes, timeTicks, type AxisFormat } from "@/components/analytics/shared/chart-utils";
import { assignCategories, OTHER_BUCKET } from "@/components/analytics/shared/categories";
import { decimalKey, sortRows } from "@/components/analytics/shared/sorting";
import { bridgeSteps } from "@/components/analytics/overview/WhatChanged";
import { demoOverview } from "@/lib/analytics/fixtures/demo";

const layout = { width: 700, height: 200, padding: { top: 10, right: 10, bottom: 30, left: 50 }, maxBarWidth: 40, minBarHeight: 1 };

describe("waterfall geometry", () => {
  const items: WaterfallItem[] = [
    { key: "open", value: 100, kind: "anchor" },
    { key: "flows", value: 300, kind: "flow" },
    { key: "market", value: 200, kind: "change" },
    { key: "fees", value: -50, kind: "change" },
    { key: "close", value: 550, kind: "anchor" }
  ];

  it("floats each component from the running level and anchors opening and closing at zero", () => {
    const g = waterfallGeometry(items, layout);
    expect(g.bars.map((b) => [b.from, b.to])).toEqual([
      [0, 100],
      [100, 400],
      [400, 600],
      [600, 550],
      [0, 550]
    ]);
    expect(g.bars.map((b) => b.sign)).toEqual([1, 1, 1, -1, 1]);
    // Anchors start at the zero line; a floating bar's top is its higher level.
    expect(g.bars[0].y + g.bars[0].height).toBeCloseTo(g.zeroY, 6);
    expect(g.bars[4].y + g.bars[4].height).toBeCloseTo(g.zeroY, 6);
    const scale = (v: number) => g.zeroY - (v / (g.domain[1] - g.domain[0])) * (g.zeroY - 10);
    expect(g.bars[2].y).toBeCloseTo(scale(600), 6);
    expect(g.bars[3].y).toBeCloseTo(scale(600), 6);
    expect(g.bars[3].height).toBeCloseTo(scale(550) - scale(600), 6);
  });

  it("uses a linear scale that includes zero, with equal slots and dashed connectors at each level", () => {
    const g = waterfallGeometry(items, layout);
    expect(g.domain[0]).toBe(0);
    expect(g.domain[1]).toBeGreaterThanOrEqual(600);
    expect(g.ticks[0]).toEqual({ value: 0, y: g.zeroY });
    const slots = g.bars.map((b) => b.cx);
    const step = slots[1] - slots[0];
    slots.forEach((cx, i) => expect(cx).toBeCloseTo(50 + step / 2 + step * i, 6));
    expect(g.bars.every((b) => b.width === 40)).toBe(true);
    expect(g.connectors).toHaveLength(4);
    g.connectors.forEach((c, i) => {
      expect(c.x1).toBeCloseTo(g.bars[i].x + g.bars[i].width, 6);
      expect(c.x2).toBeCloseTo(g.bars[i + 1].x, 6);
    });
    expect(g.connectors[1].y).toBeCloseTo(g.bars[2].y + g.bars[2].height, 6); // flows end where market starts
  });

  it("keeps a £0 component visible and leaves an unresolved one at the running level", () => {
    const g = waterfallGeometry(
      [
        { key: "open", value: 0, kind: "anchor" },
        { key: "fx", value: null, kind: "change" },
        { key: "zero", value: 0, kind: "change" },
        { key: "close", value: 0, kind: "anchor" }
      ],
      layout
    );
    expect(g.bars[1].kind).toBe("unresolved");
    expect(g.bars[1].from).toBe(g.bars[1].to);
    g.bars.forEach((b) => expect(b.height).toBeGreaterThanOrEqual(1));
    expect(g.domain[0]).toBeLessThanOrEqual(0);
    expect(g.domain[1]).toBeGreaterThan(0);
  });

  it("extends below zero for a negative level", () => {
    const g = waterfallGeometry(
      [
        { key: "open", value: 100, kind: "anchor" },
        { key: "loss", value: -150, kind: "change" },
        { key: "close", value: -50, kind: "anchor" }
      ],
      layout
    );
    expect(g.domain[0]).toBeLessThan(0);
    expect(g.bars[2].y).toBeCloseTo(g.zeroY, 6); // a negative anchor hangs from zero
  });

  it("builds the Overview bridge from the DTO with exact running subtotals", () => {
    const steps = bridgeSteps(demoOverview.waterfall);
    expect(steps.map((s) => s.key)).toEqual(["opening", "flows", "market", "fx", "income", "fees", "closing"]);
    expect(steps.find((s) => s.key === "fees")!.value!.startsWith("-") || steps.find((s) => s.key === "fees")!.value === "0.00").toBe(true);
    expect(steps[5].after).toBe(demoOverview.waterfall.closing); // components close on the closing value exactly
    expect(steps[6].after).toBe(demoOverview.waterfall.closing);
    expect(steps[2].before).toBe(steps[1].after);
  });
});

describe("chart helpers", () => {
  it("makes nice zero-based domains without dipping below zero", () => {
    expect(niceDomain([0, 563132], { zeroBased: true })).toEqual({ domain: [0, 600000], ticks: [0, 200000, 400000, 600000] });
    const signed = niceDomain([-0.12, 0.31], { includeZero: true });
    expect(signed.domain[0]).toBeLessThan(0);
    expect(signed.ticks).toContain(0);
    expect(niceDomain([5], {}).domain[0]).toBeLessThan(5);
  });

  it("gives a one-point chart distinct ticks in every axis format", () => {
    // A position bought and sold on one day plots a single zero (shares, value, book cost).
    expect(niceDomain([0], { zeroBased: true, minStep: minTickStep("quantity") }).ticks).toEqual([0, 1]);
    expect(niceDomain([0], { zeroBased: true, minStep: minTickStep("money") }).ticks).toEqual([0, 1]);
    const cases: Array<[AxisFormat, number[]]> = [
      ["quantity", [0]],
      ["quantity", [0.3]],
      ["money", [0]],
      ["money", [12]],
      ["rate", [0]],
      ["rate", [0.0004, 0.0006]],
      ["index", [1]]
    ];
    for (const [format, values] of cases) {
      const labels = niceDomain(values, { zeroBased: format === "money" || format === "quantity", includeZero: format === "rate", minStep: minTickStep(format) }).ticks.map((t) => formatAxisValue(t, format));
      expect(new Set(labels).size, `${format} ${values.join(",")}: ${labels.join(" | ")}`).toBe(labels.length);
    }
    // Prices print full precision and keep fine steps.
    expect(minTickStep("price")).toBeUndefined();
  });

  it("finds the nearest observation and spaces ticks over the full range", () => {
    expect(nearestIndex([0, 10, 20, 30], 14)).toBe(1);
    expect(nearestIndex([0, 10, 20, 30], 16)).toBe(2);
    expect(nearestIndex([0, 10, 20, 30], 99)).toBe(3);
    expect(nearestIndex([], 5)).toBe(-1);
    expect(timeTicks(0, 100, 5)).toEqual([0, 25, 50, 75, 100]);
  });

  it("samples long series keeping ends, extrema and marker dates", () => {
    const points = Array.from({ length: 1000 }, (_, i) => ({ v: i === 500 ? 9999 : i === 700 ? -9999 : Math.sin(i / 10) }));
    const kept = sampleIndexes(points, ["v"], 100, new Set([333]));
    expect(kept.length).toBeLessThanOrEqual(110);
    expect(kept).toEqual(expect.arrayContaining([0, 999, 500, 700, 333]));
    expect(sampleIndexes(points.slice(0, 50), ["v"], 100)).toHaveLength(50);
  });

  it("draws step lines, breaks at gaps, and closes bands between differently interpolated edges", () => {
    expect(linePath([{ x: 0, y: 0 }, { x: 10, y: 5 }, null, { x: 20, y: 5 }])).toBe("M0,0L10,5M20,5");
    expect(linePath([{ x: 0, y: 0 }, { x: 10, y: 5 }], true)).toBe("M0,0H10V5");
    const band = bandPath(
      [{ x: 0, y: 1 }, { x: 10, y: 0 }],
      [{ x: 0, y: 5 }, { x: 10, y: 4 }],
      { lowerStep: true }
    );
    expect(band).toBe("M0,1L10,0L10,4V5H0Z");
  });

  it("finds runs of estimated points", () => {
    expect(qualityRuns([undefined, "ESTIMATED", "ESTIMATED", "MARKET", "INCOMPLETE"], (q) => q !== "MARKET")).toEqual([
      [1, 2],
      [4, 4]
    ]);
  });
});

describe("categories and sorting", () => {
  const slice = (bucket: string, value: string, weight: number) => ({ bucket, label: bucket, value, weight });

  it("keeps up to eight categories and folds the rest into Other from the eighth", () => {
    const eight = Array.from({ length: 8 }, (_, i) => slice(`b${i}`, `${100 - i}.00`, 0.1));
    expect(assignCategories(eight).visible.map((v) => v.color)).toEqual(["cat-1", "cat-2", "cat-3", "cat-4", "cat-5", "cat-6", "cat-7", "cat-8"]);
    const ten = Array.from({ length: 10 }, (_, i) => slice(`b${i}`, `${100 - i}.10`, 0.1));
    const a = assignCategories(ten);
    expect(a.visible).toHaveLength(8);
    expect(a.visible[7]).toMatchObject({ bucket: OTHER_BUCKET, label: "Other", color: "other", value: `${(93.1 + 92.1 + 91.1).toFixed(2)}` });
    expect(a.colorOf.get("b9")).toBe("other");
    expect(a.colorOf.get("b0")).toBe("cat-1");
  });

  it("sorts unknowns last in both directions with an identity tie-break", () => {
    const rows = [
      { id: "c", v: "10.00" },
      { id: "a", v: null },
      { id: "b", v: "10.00" },
      { id: "d", v: "-5" },
      { id: "e", v: "100000000000000000000.01" }
    ];
    const by = (direction: "asc" | "desc") => sortRows(rows, (r) => decimalKey(r.v), direction, (r) => r.id).map((r) => r.id);
    expect(by("desc")).toEqual(["e", "b", "c", "d", "a"]);
    expect(by("asc")).toEqual(["d", "b", "c", "e", "a"]);
  });
});

describe("price axis ticks (review item 15)", () => {
  it("drop the cents when ticks are at least one unit apart, and keep them otherwise", () => {
    expect(formatAxisValue(135, "price", "USD", 50)).toBe("US$135");
    expect(formatAxisValue(2200, "price", "GBX", 100)).toBe(formatAxisValue(2200, "price", "GBX", 100).replace(/\.00/, ""));
    expect(formatAxisValue(135, "price", "USD")).toBe("US$135.00");
    expect(formatAxisValue(1.5, "price", "USD", 0.5)).toBe("US$1.50");
    expect(formatAxisValue(2.25, "price", "USD", 1)).toBe("US$2.25");
  });
});
