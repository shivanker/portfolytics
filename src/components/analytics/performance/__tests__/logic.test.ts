import { describe, expect, it } from "vitest";
import { demoPerformance, demoQuery } from "@/lib/analytics/fixtures/demo";
import type { HoldingPerformanceRow, PerformanceData } from "@/lib/analytics/types";
import {
  attributionLines,
  attributionResidual,
  bandOf,
  bubbleRadius,
  buildHeatmap,
  contributionDomain,
  expandFor,
  flowsByObservation,
  heatCellLabel,
  heatCellText,
  labelIndexes,
  maxCapital,
  moveInGrid,
  parseExpanded,
  performancePageState,
  rankByContribution,
  serializeExpanded,
  splitDecisionBand,
  targetRowKey,
  toggleExpanded,
  yearDomain,
  BUBBLE_MAX_RADIUS,
  BUBBLE_MIN_RADIUS,
  decisionYDomain,
  percentile,
  pinnedSide
} from "@/components/analytics/performance/logic";
import { returnFigure } from "./state-fixtures";

type Month = PerformanceData["monthly"][number];

function month(year: number, m: number, mwr: number | null, extra: Partial<Month> = {}): Month {
  const mm = String(m).padStart(2, "0");
  return { year, month: m, start: `${year}-${mm}-01`, end: `${year}-${mm}-28`, partial: false, mwr, twr: mwr === null ? null : mwr / 2, opening: "100.00", closing: "110.00", netFlows: "0.00", estimated: false, ...extra };
}

function holding(name: string, overrides: Partial<HoldingPerformanceRow> = {}): HoldingPerformanceRow {
  return { ...demoPerformance.holdings[0], instrumentId: `id-${name}`, name, symbol: name.toUpperCase(), ...overrides };
}

describe("monthly heatmap", () => {
  it("buckets on the fixed thresholds after rounding to the displayed precision", () => {
    const tokens = [-0.12, -0.08, -0.0799, -0.0751, -0.03, -0.0049, -0.0004, 0, 0.0004, 0.0249, 0.03, 0.0799, 0.08].map(
      (v, i) => buildHeatmap([month(2024, (i % 12) + 1, v)], "irr").rows[0].cells[i % 12].token
    );
    expect(tokens).toEqual([
      "heat-neg-3", // −12%
      "heat-neg-3", // −8% exactly is in the ≤ −8 bucket
      "heat-neg-3", // −7.99% displays as −8.0
      "heat-neg-2", // −7.51% displays as −7.5
      "heat-neg-2", // −3% exactly is in (−8, −3]
      "heat-neg-1", // −0.49% displays as −0.5
      "heat-zero", // −0.04% displays as 0.0: the zero cell, no sign
      "heat-zero",
      "heat-zero", // +0.04% displays as 0.0
      "heat-pos-1", // +2.49%
      "heat-pos-2", // +3% exactly is in [+3, +8)
      "heat-pos-3", // +7.99% displays as +8.0
      "heat-pos-3"
    ]);
  });

  it("prints signed percentages without the % suffix and a dash for unknowns", () => {
    expect(heatCellText(0.0359)).toBe("+3.6");
    expect(heatCellText(-0.0209)).toBe("−2.1");
    expect(heatCellText(-0.0004)).toBe("0.0");
    expect(heatCellText(null)).toBe("—");
  });

  it("lays out years ascending with twelve cells, out-of-window months neutral, and partial months marked", () => {
    const grid = buildHeatmap([month(2020, 8, 0.0359, { partial: true, start: "2020-08-17" }), month(2020, 9, 0.12), month(2021, 1, -0.1, { estimated: true })], "irr");
    expect(grid.years).toEqual([2020, 2021]);
    expect(grid.rows.every((r) => r.cells.length === 12)).toBe(true);
    const aug = grid.rows[0].cells[7];
    expect(aug).toMatchObject({ key: "2020-08", inWindow: true, partial: true, text: "+3.6", token: "heat-pos-2", darkFill: false });
    expect(heatCellLabel(aug, "irr")).toBe("Aug 2020, money-weighted return +3.59%, partial month, show in period detail");
    const jan = grid.rows[0].cells[0];
    expect(jan).toMatchObject({ inWindow: false, value: null, token: "unavailable", text: "—", partial: false });
    expect(heatCellLabel(jan, "irr")).toBe("Jan 2020: outside the selected period");
    expect(grid.rows[0].cells[8]).toMatchObject({ token: "heat-pos-3", darkFill: true });
    expect(grid.rows[1].cells[0]).toMatchObject({ token: "heat-neg-3", darkFill: true, estimated: true });
  });

  it("switches to the time-weighted return without changing the layout", () => {
    const grid = buildHeatmap([month(2024, 3, 0.1)], "twr");
    expect(grid.rows[0].cells[2]).toMatchObject({ value: 0.05, text: "+5.0", token: "heat-pos-2" });
  });

  it("keeps an included month with an undefined return selectable but neutral", () => {
    const cell = buildHeatmap([month(2024, 3, null)], "irr").rows[0].cells[2];
    expect(cell).toMatchObject({ inWindow: true, value: null, token: "unavailable", text: "—" });
    expect(heatCellLabel(cell, "irr")).toContain("no return for this month");
  });

  it("matches every demo month to its DTO row and marks the partial first and last months", () => {
    const grid = buildHeatmap(demoPerformance.monthly, "irr");
    const included = grid.rows.flatMap((r) => r.cells).filter((c) => c.inWindow);
    expect(included).toHaveLength(demoPerformance.monthly.length);
    expect(included.filter((c) => c.partial).map((c) => c.key)).toEqual(demoPerformance.monthly.filter((m) => m.partial).map((m) => `${m.year}-${String(m.month).padStart(2, "0")}`));
  });

  it("moves between in-window cells with the arrow keys, skipping months outside the window", () => {
    const grid = buildHeatmap([month(2020, 11, 0.01), month(2020, 12, 0.02), month(2021, 1, 0.03), month(2021, 11, 0.04)], "irr");
    expect(moveInGrid(grid, "2020-12", "ArrowRight")).toBe("2021-01");
    expect(moveInGrid(grid, "2021-01", "ArrowLeft")).toBe("2020-12");
    expect(moveInGrid(grid, "2020-11", "ArrowDown")).toBe("2021-11");
    expect(moveInGrid(grid, "2020-12", "ArrowDown")).toBeNull();
    expect(moveInGrid(grid, "2021-11", "Home")).toBe("2021-01");
    expect(moveInGrid(grid, "2020-11", "End")).toBe("2020-12");
  });
});

describe("period table expansion and cross-selection", () => {
  const rows = demoPerformance.periodTable;

  it("reads only known years from the URL and writes them most recent first", () => {
    expect(parseExpanded("2022,1999,2024", rows)).toEqual(["2024", "2022"]);
    expect(parseExpanded(null, rows)).toEqual([]);
    expect(serializeExpanded(["2022", "2024"])).toBe("2024,2022");
    expect(serializeExpanded([])).toBeNull();
  });

  it("toggles a year, while selecting from a bar or a cell only ever opens it", () => {
    expect(toggleExpanded(["2024"], "2024")).toEqual([]);
    expect(toggleExpanded([], "2024")).toEqual(["2024"]);
    expect(expandFor(["2024"], { year: "2024" })).toEqual(["2024"]);
    expect(expandFor([], { year: "2023", month: "2023-04" })).toEqual(["2023"]);
  });

  it("targets the month row when the year has it, else the year row", () => {
    expect(targetRowKey({ year: "2024", month: "2024-03" }, rows)).toBe("2024-03");
    expect(targetRowKey({ year: "2024" }, rows)).toBe("2024");
    expect(targetRowKey({ year: "2020", month: "2020-02" }, rows)).toBe("2020"); // before inception: no month row
    expect(targetRowKey({ year: "1999" }, rows)).toBeNull();
  });

  it("keys year rows by their start, whatever the label says", () => {
    const current = rows[0];
    expect(current.label).toBe("2026 to date");
    expect(targetRowKey({ year: "2026", month: "2026-11" }, rows)).toBe("2026-11");
  });
});

describe("decision map", () => {
  it("bands by the IRR basis, and undefined IRRs by spell length", () => {
    expect(bandOf({ irr: returnFigure(0.2, { annualised: true }), holdingDays: 900 })).toBe("annual");
    expect(bandOf({ irr: returnFigure(0.2, { annualised: false }), holdingDays: 200 })).toBe("period");
    expect(bandOf({ irr: returnFigure(null), holdingDays: 400 })).toBe("annual");
    expect(bandOf({ irr: returnFigure(null), holdingDays: 30 })).toBe("period");
  });

  it("plots defined IRRs in the band largest first, lists undefined ones, and counts the other band", () => {
    const rows = [
      holding("small", { capitalDeployed: "100.00", irr: returnFigure(0.1, { annualised: true }), holdingDays: 800 }),
      holding("large", { capitalDeployed: "9000.00", irr: returnFigure(-0.3, { annualised: true }), holdingDays: 900 }),
      holding("none", { capitalDeployed: "500.00", irr: returnFigure(null, { status: "NO_SIGN_CHANGE" }), holdingDays: 700 }),
      holding("short", { capitalDeployed: "700.00", irr: returnFigure(0.02, { annualised: false }), holdingDays: 60 })
    ];
    const annual = splitDecisionBand(rows, "annual");
    expect(annual.plotted.map((r) => r.name)).toEqual(["large", "small"]);
    expect(annual.omitted.map((r) => r.name)).toEqual(["none"]);
    expect(annual.otherBand).toBe(1);
    const period = splitDecisionBand(rows, "period");
    expect(period.plotted.map((r) => r.name)).toEqual(["short"]);
    expect(period.otherBand).toBe(3);
  });

  it("does not trim outliers", () => {
    const rows = [holding("outlier", { irr: returnFigure(19.8, { annualised: true }), holdingDays: 400 }), holding("normal", { irr: returnFigure(0.1, { annualised: true }), holdingDays: 400 })];
    expect(splitDecisionBand(rows, "annual").plotted).toHaveLength(2);
  });

  it("scales bubble area, not radius, with capital deployed", () => {
    const max = 10_000;
    expect(bubbleRadius("10000.00", max)).toBe(BUBBLE_MAX_RADIUS);
    const quarter = bubbleRadius("2500.00", max);
    expect(quarter).toBeCloseTo(BUBBLE_MAX_RADIUS / 2, 6); // a quarter of the capital: half the radius, a quarter of the area
    expect((quarter / BUBBLE_MAX_RADIUS) ** 2).toBeCloseTo(0.25, 6);
    expect(bubbleRadius("1.00", max)).toBe(BUBBLE_MIN_RADIUS); // floor keeps tiny positions visible
    expect(bubbleRadius("0.00", max)).toBe(BUBBLE_MIN_RADIUS);
    expect(bubbleRadius(null, max)).toBe(BUBBLE_MIN_RADIUS);
    expect(bubbleRadius("500.00", 0)).toBe(BUBBLE_MIN_RADIUS);
  });

  it("sets the vertical range from robust fences, always covering zero and −100% to +100%", () => {
    expect(percentile([0, 10, 20, 30, 40], 0.5)).toBe(20);
    expect(percentile([0, 10], 0.75)).toBeCloseTo(7.5, 12);
    // Twelve ordinary rates and one in the thousands of percent (a percentile trim would not do here).
    const rates = [...Array.from({ length: 12 }, (_, i) => -0.3 + i * 0.06), 24.5];
    const scale = decisionYDomain(rates);
    expect(scale.domain[0]).toBe(-1);
    expect(scale.domain[1]).toBeGreaterThanOrEqual(1);
    expect(scale.domain[1]).toBeLessThan(24.5);
    expect(scale.ticks).toContain(0);
    expect(pinnedSide(24.5, scale.domain)).toBe("above");
    expect(rates.slice(0, 12).every((r) => pinnedSide(r, scale.domain) === null)).toBe(true);
    // Small spreads keep the ±100% floor; empty input still gives a usable range.
    expect(decisionYDomain([0.05, 0.1]).domain).toEqual([-1, 1]);
    expect(decisionYDomain([]).domain).toEqual([-1, 1]);
    // A wide but genuine spread widens the range instead of pinning.
    const wide = decisionYDomain([-0.9, 0.5, 1.5, 2.5, 3]);
    expect(decisionYDomain([-1, -0.98, 0.2]).domain[0]).toBe(-1);
    expect(pinnedSide(3, wide.domain)).toBeNull();
  });

  it("takes the bubble scale across both bands", () => {
    expect(maxCapital([holding("a", { capitalDeployed: "120.50" }), holding("b", { capitalDeployed: "55200.00" }), holding("c", { capitalDeployed: "-3.00" })])).toBe(55200);
  });
});

describe("where returns came from", () => {
  it("ranks by absolute contribution, so a large loss outranks a small gain", () => {
    const rows = [holding("gain", { contribution: "100.00" }), holding("loss", { contribution: "-5000.00" }), holding("big", { contribution: "64723.31" })];
    expect(rankByContribution(rows).map((r) => r.name)).toEqual(["big", "loss", "gain"]);
  });

  it("shows account fees as a deduction and ties the register to the period gain", () => {
    const a = demoPerformance.attribution;
    const lines = attributionLines(a);
    expect(lines.map((l) => l.key)).toEqual(["holdings", "cashInterest", "cashFx", "accountFees", "other"]);
    expect(lines.find((l) => l.key === "accountFees")!.value).toBe(`-${a.accountFees}`);
    expect(attributionResidual(a)).toBe("0.00");
  });

  it("reports a difference instead of hiding it when the components do not close", () => {
    const off = { holdings: "100.00", cashInterest: "10.00", cashFx: "-2.00", accountFees: "3.00", other: "0.00", total: "110.00" };
    expect(attributionResidual(off)).toBe("5.00");
    expect(attributionLines({ ...off, accountFees: "0.00" }).find((l) => l.key === "accountFees")!.value).toBe("0.00");
  });

  it("ties the demo holdings to the attribution's holdings line", () => {
    // The fixture's holdings contributions sum to its holdings line (checked here, not in the UI).
    const sum = demoPerformance.holdings.reduce((acc, h) => acc + Math.round(Number(h.contribution) * 100), 0);
    expect(sum).toBe(Math.round(Number(demoPerformance.attribution.holdings) * 100));
  });
});

describe("charts and flows", () => {
  it("keeps zero inside the calendar-year and contribution domains", () => {
    const years = yearDomain(demoPerformance.calendarYears);
    expect(years.domain[0]).toBeLessThan(0);
    expect(years.domain[1]).toBeGreaterThan(0);
    const flows = contributionDomain(demoPerformance.contributions.yearly);
    expect(flows.domain[0]).toBeLessThan(0); // withdrawals plot below zero
    expect(flows.ticks).toContain(0);
  });

  it("samples evenly spread bucket labels including both ends", () => {
    expect([...labelIndexes(5, 12)]).toEqual([0, 1, 2, 3, 4]);
    const many = labelIndexes(76, 6);
    expect(many.has(0) && many.has(75)).toBe(true);
    expect(many.size).toBe(6);
  });

  it("assigns each flow to the first observation on or after its date", () => {
    const dates = ["2024-01-05", "2024-01-12", "2024-01-19"];
    const flow = (date: string) => ({ date, accountId: "a", kind: "DEPOSIT" as const, amount: 1, amountBase: "1.00", count: 1 });
    const map = flowsByObservation(dates, [flow("2024-01-01"), flow("2024-01-05"), flow("2024-01-08"), flow("2024-01-19"), flow("2024-01-25")]);
    expect(map.get(0)?.map((f) => f.date)).toEqual(["2024-01-01", "2024-01-05"]);
    expect(map.get(1)?.map((f) => f.date)).toEqual(["2024-01-08"]);
    expect(map.get(2)?.map((f) => f.date)).toEqual(["2024-01-19"]);
  });
});

describe("page state", () => {
  it("checks not built, then empty scope, then before inception", () => {
    expect(performancePageState({ ...demoQuery, run: null, scope: { kind: "accounts", value: null, empty: true } })).toBe("notBuilt");
    expect(performancePageState({ ...demoQuery, scope: { kind: "accounts", value: null, empty: true } })).toBe("emptyScope");
    expect(performancePageState({ ...demoQuery, period: { ...demoQuery.period, beforeInception: true } })).toBe("beforeInception");
    expect(performancePageState(demoQuery)).toBe("ready");
  });
});
