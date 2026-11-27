/**
 * Pure helpers for the Performance page: heatmap cells, period-table expansion and
 * cross-selection targets, decision-map bands and bubble scaling, the attribution register,
 * and the bar-chart geometry shared by the calendar-year and contribution charts.
 *
 * No React. Figures are formatted from the DTO's decimal strings and fractions; chart numbers
 * from `toChartNumber` are used only for scale mapping (BUILD_NOTES ruling 14). The only
 * Decimal arithmetic is the attribution tie-out check, a presentation check over server
 * components that already close (README section 3).
 */
import { D } from "@/lib/decimal";
import type { ColorToken } from "@/lib/ui/tokens";
import type { HoldingPerformanceRow, LocalDate, PerformanceData, PeriodRow, ResolvedQuery } from "@/lib/analytics/types";
import { DASH, formatLocalDate, formatRate, heatToken, MONTH_SHORT, returnBasis, toChartNumber } from "@/lib/ui/format";
import { decimalKey, sortRows } from "@/components/analytics/shared/sorting";
import { niceDomain, type Domain } from "@/components/analytics/shared/chart-utils";

// ---------------------------------------------------------------------------
// Page state
// ---------------------------------------------------------------------------

export type PerformancePageState = "notBuilt" | "emptyScope" | "beforeInception" | "ready";

/**
 * Which page to render, checked in the README's order (BUILD_NOTES decision 13): no valuation
 * yet, an explicit selection matching no account, a window wholly before inception, else the
 * page.
 */
export function performancePageState(query: Pick<ResolvedQuery, "run" | "scope" | "period">): PerformancePageState {
  if (query.run === null) return "notBuilt";
  if (query.scope.empty) return "emptyScope";
  if (query.period.beforeInception) return "beforeInception";
  return "ready";
}

// ---------------------------------------------------------------------------
// Shadow and calendar years
// ---------------------------------------------------------------------------

type Duel = NonNullable<PerformanceData["benchmarkDuel"]>;

/** Why the shadow cannot be drawn, in the design's words. */
export function coverageMessage(duel: Pick<Duel, "coverage" | "symbol">): string {
  const c = duel.coverage;
  if (c.reason === "MISSING_FX") return "The exchange rate needed to price the proxy in pounds is missing for this window.";
  if (c.firstQuoteDate) return `${duel.symbol} quotes start on ${formatLocalDate(c.firstQuoteDate)}. Choose a window starting on or after that date.`;
  return `${duel.symbol} has no usable quotes yet.`;
}

/**
 * Flows grouped by the chart observation they fall into: each observation lists the flows
 * dated after the previous observation and up to its own date, so the readout names every
 * flow since the last point even when the series is sampled (BUILD_NOTES ruling 18: one
 * entry per account, day and direction).
 */
export function flowsByObservation(dates: readonly string[], flows: PerformanceData["flows"]): Map<number, PerformanceData["flows"]> {
  const out = new Map<number, PerformanceData["flows"]>();
  if (!dates.length) return out;
  const sorted = [...flows].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  let i = 0;
  for (const f of sorted) {
    while (i < dates.length - 1 && dates[i] < f.date) i++;
    if (f.date > dates[dates.length - 1]) continue; // after the last observation: not in the window
    const list = out.get(i) ?? [];
    list.push(f);
    out.set(i, list);
  }
  return out;
}

/** The basis of a calendar year's figures: "annualised" for a full year, "period return" otherwise. */
export function yearBasis(year: Pick<PerformanceData["calendarYears"][number], "irr">): string {
  return returnBasis(year.irr);
}

// ---------------------------------------------------------------------------
// Monthly heatmap
// ---------------------------------------------------------------------------

export const HEAT_MODES = ["irr", "twr"] as const;
export type HeatMode = (typeof HEAT_MODES)[number];

/** Decimal places the heatmap prints (and buckets on, DESIGN_SPEC "Visual language"). */
export const HEAT_DECIMALS = 1;

type MonthlyRow = PerformanceData["monthly"][number];

export type HeatCell = {
  /** "YYYY-MM". */
  key: string;
  year: number;
  month: number; // 1–12
  /** The month is inside the selected window (it has a DTO row). */
  inWindow: boolean;
  /** The selected mode's rate (null: outside the window or undefined). */
  value: number | null;
  /** Fill token from the fixed diverging thresholds. */
  token: ColorToken;
  /** Cell text: signed percentage without the % suffix ("+3.6", "−2.1", "0.0") or "—". */
  text: string;
  /** White text on the two darkest endpoints. */
  darkFill: boolean;
  partial: boolean;
  estimated: boolean;
  row: MonthlyRow | null;
};

export type HeatmapGrid = { years: number[]; rows: Array<{ year: number; cells: HeatCell[] }> };

/** The selected mode's value for one DTO month. */
export function heatValue(row: MonthlyRow, mode: HeatMode): number | null {
  return mode === "irr" ? row.mwr : row.twr;
}

/**
 * Cell text: the signed percentage at the heatmap's precision without the "%" (the caption
 * says "in per cent"). A reading that rounds to zero prints "0.0" with no sign.
 */
export function heatCellText(value: number | null | undefined): string {
  const formatted = formatRate(value, { decimals: HEAT_DECIMALS });
  return formatted === DASH ? DASH : formatted.replace("%", "");
}

const DARK_HEAT = new Set<ColorToken>(["heat-neg-3", "heat-pos-3"]);

/**
 * A calendar grid, rows years ascending (as the design), columns January to December. Months
 * outside the window and undefined returns are neutral cells with a dash.
 */
export function buildHeatmap(monthly: readonly MonthlyRow[], mode: HeatMode): HeatmapGrid {
  const byKey = new Map(monthly.map((m) => [`${m.year}-${String(m.month).padStart(2, "0")}`, m]));
  const years = [...new Set(monthly.map((m) => m.year))].sort((a, b) => a - b);
  return {
    years,
    rows: years.map((year) => ({
      year,
      cells: Array.from({ length: 12 }, (_, i) => {
        const month = i + 1;
        const key = `${year}-${String(month).padStart(2, "0")}`;
        const row = byKey.get(key) ?? null;
        const value = row ? heatValue(row, mode) : null;
        const token = heatToken(value, HEAT_DECIMALS);
        return {
          key,
          year,
          month,
          inWindow: row !== null,
          value,
          token,
          text: heatCellText(value),
          darkFill: DARK_HEAT.has(token),
          partial: row?.partial ?? false,
          estimated: row?.estimated ?? false,
          row
        };
      })
    }))
  };
}

/** The next in-window cell from `from` in a direction, or null at the edge. */
export function moveInGrid(grid: HeatmapGrid, from: string, key: string): string | null {
  const flat = grid.rows.flatMap((r) => r.cells);
  const index = flat.findIndex((c) => c.key === from);
  if (index < 0) return null;
  const cell = flat[index];
  const inWindow = (c: HeatCell | undefined) => (c && c.inWindow ? c : null);
  const rowIndex = grid.rows.findIndex((r) => r.year === cell.year);
  const row = grid.rows[rowIndex].cells;
  switch (key) {
    case "ArrowRight":
      return flat.slice(index + 1).find((c) => c.inWindow)?.key ?? null;
    case "ArrowLeft":
      return [...flat.slice(0, index)].reverse().find((c) => c.inWindow)?.key ?? null;
    case "ArrowDown":
      for (let r = rowIndex + 1; r < grid.rows.length; r++) {
        const c = inWindow(grid.rows[r].cells[cell.month - 1]);
        if (c) return c.key;
      }
      return null;
    case "ArrowUp":
      for (let r = rowIndex - 1; r >= 0; r--) {
        const c = inWindow(grid.rows[r].cells[cell.month - 1]);
        if (c) return c.key;
      }
      return null;
    case "Home":
      return row.find((c) => c.inWindow)?.key ?? null;
    case "End":
      return [...row].reverse().find((c) => c.inWindow)?.key ?? null;
    default:
      return null;
  }
}

/** The legend: the seven fixed buckets in order (DESIGN_SPEC thresholds in per cent). */
export const HEAT_LEGEND: ReadonlyArray<{ token: ColorToken; label: string }> = [
  { token: "heat-neg-3", label: "≤ −8%" },
  { token: "heat-neg-2", label: "−8% to −3%" },
  { token: "heat-neg-1", label: "< 0" },
  { token: "heat-zero", label: "0" },
  { token: "heat-pos-1", label: "> 0" },
  { token: "heat-pos-2", label: "+3% to +8%" },
  { token: "heat-pos-3", label: "≥ +8%" }
];

/** Accessible name of one cell button: month, value, partial and estimate notes. */
export function heatCellLabel(cell: HeatCell, mode: HeatMode): string {
  const month = `${MONTH_SHORT[cell.month - 1]} ${cell.year}`;
  if (!cell.inWindow) return `${month}: outside the selected period`;
  const basis = mode === "irr" ? "money-weighted return" : "time-weighted return";
  const value = cell.value === null ? "no return for this month" : `${basis} ${formatRate(cell.value)}`;
  return [month, value, cell.partial ? "partial month" : null, cell.estimated ? "includes estimated prices" : null, "show in period detail"]
    .filter(Boolean)
    .join(", ");
}

// ---------------------------------------------------------------------------
// Period detail: expansion and cross-selection
// ---------------------------------------------------------------------------

/** "2026" for a year row (labels can read "2026 to date"). */
export function yearKeyOf(row: Pick<PeriodRow, "start">): string {
  return row.start.slice(0, 4);
}

/** "2026-03" for a month row. */
export function monthKeyOf(row: Pick<PeriodRow, "start">): string {
  return row.start.slice(0, 7);
}

/** DOM id of a period-table row, shared by the selection targets. */
export function periodRowId(prefix: string, key: string): string {
  return `${prefix}-period-${key}`;
}

/** What a year bar or heatmap cell selects: a year row, or a month row inside a year. */
export type PeriodTarget = { year: string; month?: string };

/**
 * Expanded years from the page-local `years` parameter ("2026,2024"), keeping only years the
 * table has, in table order.
 */
export function parseExpanded(raw: string | null | undefined, rows: readonly Pick<PeriodRow, "start">[]): string[] {
  if (!raw) return [];
  const wanted = new Set(raw.split(",").map((s) => s.trim()));
  return rows.map(yearKeyOf).filter((year) => wanted.has(year));
}

export function serializeExpanded(years: readonly string[]): string | null {
  return years.length ? [...years].sort().reverse().join(",") : null;
}

/** Toggle one year. */
export function toggleExpanded(years: readonly string[], year: string): string[] {
  return years.includes(year) ? years.filter((y) => y !== year) : [...years, year];
}

/** Selecting a bar or cell always opens its year (never collapses it). */
export function expandFor(years: readonly string[], target: PeriodTarget): string[] {
  return years.includes(target.year) ? [...years] : [...years, target.year];
}

/** The row a target focuses: the month when given and present, else the year. */
export function targetRowKey(target: PeriodTarget, rows: readonly PeriodRow[]): string | null {
  const year = rows.find((r) => yearKeyOf(r) === target.year);
  if (!year) return null;
  if (target.month && year.children?.some((c) => monthKeyOf(c) === target.month)) return target.month;
  return target.year;
}

// ---------------------------------------------------------------------------
// Decision map
// ---------------------------------------------------------------------------

export const DECISION_BANDS = ["annual", "period"] as const;
export type DecisionBand = (typeof DECISION_BANDS)[number];

/**
 * A holding's band: annualised IRRs (held at least a year in the window) or period returns.
 * An undefined IRR falls in the band of its spell length so it can be listed as omitted.
 */
export function bandOf(row: Pick<HoldingPerformanceRow, "irr" | "holdingDays">): DecisionBand {
  if (row.irr.value !== null) return row.irr.annualised ? "annual" : "period";
  return row.holdingDays >= 365 ? "annual" : "period";
}

/**
 * The default band: "1Y or more" (DESIGN_SPEC), unless no position qualifies and some were
 * held under a year (a short window), so the map never opens empty when it has points.
 */
export function defaultBand(rows: readonly Pick<HoldingPerformanceRow, "irr" | "holdingDays">[]): DecisionBand {
  const hasAnnual = rows.some((r) => bandOf(r) === "annual" && r.irr.value !== null);
  const hasPeriod = rows.some((r) => bandOf(r) === "period" && r.irr.value !== null);
  return !hasAnnual && hasPeriod ? "period" : "annual";
}

export type DecisionSplit = {
  /** Plottable rows in the band, largest capital first (so small bubbles draw on top). */
  plotted: HoldingPerformanceRow[];
  /** Rows in the band with an undefined IRR (listed with their reason). */
  omitted: HoldingPerformanceRow[];
  /** Rows in the other band (for "N more under the other basis"). */
  otherBand: number;
};

/** Rows for one band. No outlier trimming. */
export function splitDecisionBand(rows: readonly HoldingPerformanceRow[], band: DecisionBand): DecisionSplit {
  const inBand = rows.filter((r) => bandOf(r) === band);
  const plotted = sortRows(
    inBand.filter((r) => r.irr.value !== null),
    (r) => decimalKey(r.capitalDeployed),
    "desc",
    (r) => `${r.name}|${r.instrumentId}`
  );
  return { plotted, omitted: inBand.filter((r) => r.irr.value === null), otherBand: rows.length - inBand.length };
}

/**
 * The decision map's vertical range (DESIGN_SPEC "Decision map"): one closed position with an
 * IRR in the thousands of percent must not flatten every other point onto the zero line. The
 * range covers every rate inside Tukey's far-out fences (quartiles ± 3 × the interquartile
 * range), padded by a tenth of their spread, and always includes zero and −100% to +100%.
 * Fences rather than the 5th–95th percentiles because a decision map often has a dozen points,
 * where the 95th percentile interpolates into the outlier itself. Points beyond the range are
 * drawn pinned at its edge with their own marker; readout and table keep the true value. No
 * point is ever dropped.
 */
export const DECISION_SCALE = { fence: 3, padShare: 0.1, floor: -1, ceiling: 1 } as const;

/** Linear-interpolated percentile of ascending values (p in [0, 1]). */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.min(1, Math.max(0, p)) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
}

export function decisionYDomain(values: readonly (number | null)[]): Domain {
  const finite = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  const range = (lo: number, hi: number) => niceDomain([Math.min(DECISION_SCALE.floor, lo), Math.max(DECISION_SCALE.ceiling, hi)], { includeZero: true, tickCount: 5 });
  if (finite.length === 0) return range(DECISION_SCALE.floor, DECISION_SCALE.ceiling);
  const q1 = percentile(finite, 0.25);
  const q3 = percentile(finite, 0.75);
  const iqr = q3 - q1;
  const inside = finite.filter((v) => v >= q1 - DECISION_SCALE.fence * iqr && v <= q3 + DECISION_SCALE.fence * iqr);
  const lo = inside[0];
  const hi = inside[inside.length - 1];
  const pad = (hi - lo) * DECISION_SCALE.padShare;
  // No IRR is below −100% (a total loss), so padding never extends the floor past it.
  return range(Math.max(DECISION_SCALE.floor, lo - pad), hi + pad);
}

/** Whether a rate lies beyond the plotted range, and on which side. */
export function pinnedSide(value: number, domain: readonly [number, number]): "above" | "below" | null {
  if (value > domain[1]) return "above";
  if (value < domain[0]) return "below";
  return null;
}

export const BUBBLE_MAX_RADIUS = 11;
export const BUBBLE_MIN_RADIUS = 2.5;
/** Hit target radius: a 44px circle around even the smallest bubble. */
export const BUBBLE_HIT_RADIUS = 22;

/**
 * Bubble radius with area proportional to capital deployed (r ∝ √capital), scaled so the
 * largest capital among `all` rows gets `maxRadius`. The scale spans both bands, so a
 * bubble's size means the same in either view. A floor keeps tiny positions visible; zero
 * or unknown capital draws at the floor.
 */
export function bubbleRadius(capital: string | null | undefined, maxCapital: number, maxRadius = BUBBLE_MAX_RADIUS, minRadius = BUBBLE_MIN_RADIUS): number {
  const c = toChartNumber(capital);
  if (c === null || !(c > 0) || !(maxCapital > 0)) return minRadius;
  return Math.max(minRadius, maxRadius * Math.sqrt(Math.min(1, c / maxCapital)));
}

/** The largest capital deployed among rows (chart number, for the bubble scale only). */
export function maxCapital(rows: readonly Pick<HoldingPerformanceRow, "capitalDeployed">[]): number {
  let max = 0;
  for (const r of rows) {
    const c = toChartNumber(r.capitalDeployed);
    if (c !== null && c > max) max = c;
  }
  return max;
}

/** "2.1y" / "120d" for the duration axis and readouts. */
export function formatDuration(days: number, band: DecisionBand): string {
  if (band === "period") return `${Math.round(days)}d`;
  const years = days / 365;
  return `${years.toFixed(1)}y`;
}

/** Holding duration in words for readouts: "2.3 years" or "120 days". */
export function durationWords(days: number): string {
  if (days >= 365) {
    const years = days / 365;
    return `${years.toFixed(1)} years`;
  }
  return `${days} ${days === 1 ? "day" : "days"}`;
}

// ---------------------------------------------------------------------------
// Where returns came from
// ---------------------------------------------------------------------------

/** Rows ranked by absolute contribution in pounds, ties by name (stable, exact). */
export function rankByContribution(rows: readonly HoldingPerformanceRow[]): HoldingPerformanceRow[] {
  return sortRows(
    rows,
    (r) => {
      const k = decimalKey(r.contribution);
      return k ? k.abs() : null;
    },
    "desc",
    (r) => `${r.name}|${r.instrumentId}`
  );
}

export type AttributionLine = {
  key: "holdings" | "cashInterest" | "cashFx" | "accountFees" | "other";
  label: string;
  /** Signed contribution to the gain (account fees are a deduction). */
  value: string;
  note: string;
};

/**
 * The cash and account remainder that, with the holdings, ties to the period gain
 * (`holdings + cashInterest + cashFx − accountFees + other = total`). Fees arrive as a
 * magnitude and are shown as a deduction. "Other" is shown even at zero so the identity is
 * visible.
 */
export function attributionLines(a: PerformanceData["attribution"]): AttributionLine[] {
  const fees = D(a.accountFees);
  return [
    { key: "holdings", label: "Holdings", value: a.holdings, note: "Open and closed positions above" },
    { key: "cashInterest", label: "Cash interest", value: a.cashInterest, note: "Interest paid on cash balances" },
    { key: "cashFx", label: "Cash FX", value: a.cashFx, note: "Exchange-rate effect on foreign cash" },
    {
      key: "accountFees",
      label: "Account fees",
      value: fees.isZero() ? "0.00" : fees.negated().toFixed(Math.max(2, fees.decimalPlaces())),
      note: "Fees and taxes charged outside a trade"
    },
    { key: "other", label: "Other cash effects", value: a.other, note: "Adjustments, conversions and unrecognised cash entries" }
  ];
}

/**
 * The difference between the components and the reported total (exact). Zero when the
 * register ties to the period gain; anything else is shown, never hidden.
 */
export function attributionResidual(a: PerformanceData["attribution"]): string {
  const sum = D(a.holdings).plus(a.cashInterest).plus(a.cashFx).minus(a.accountFees).plus(a.other);
  return D(a.total).minus(sum).toFixed(2);
}

// ---------------------------------------------------------------------------
// Bar charts (calendar years, contributions)
// ---------------------------------------------------------------------------

export type BandLayout = { x: number; width: number; center: number };

/**
 * Evenly spaced bucket bands across the plot, with a bar width that shrinks for many
 * buckets (42px at most, as the mock; at least 1px).
 */
export function bandLayout(count: number, x0: number, x1: number, maxBar = 42): BandLayout[] {
  if (count <= 0) return [];
  const step = (x1 - x0) / count;
  const width = Math.max(1, Math.min(maxBar, step * 0.56));
  return Array.from({ length: count }, (_, i) => {
    const center = x0 + step * (i + 0.5);
    return { x: center - width / 2, width, center };
  });
}

/** Index of the bucket band containing `x` (clamped). */
export function bandIndexAt(count: number, x0: number, x1: number, x: number): number {
  if (count <= 0) return -1;
  const step = (x1 - x0) / count;
  return Math.max(0, Math.min(count - 1, Math.floor((x - x0) / step)));
}

/** A signed rate domain for the calendar-year chart (IRR, TWR and shadow IRR, with zero). */
export function yearDomain(years: PerformanceData["calendarYears"]): Domain {
  const values: number[] = [];
  for (const y of years) for (const v of [y.irr.value, y.twr.value, y.benchmarkShadowIrr?.value]) if (typeof v === "number") values.push(v);
  return niceDomain(values.length ? values : [0], { includeZero: true, tickCount: 5 });
}

/** A money domain for gross deposits above zero and withdrawals below it. */
export function contributionDomain(buckets: PerformanceData["contributions"]["yearly"]): Domain {
  const values: number[] = [0];
  for (const b of buckets) {
    const dep = toChartNumber(b.deposits);
    const wd = toChartNumber(b.withdrawals);
    if (dep !== null) values.push(dep);
    if (wd !== null) values.push(-Math.abs(wd));
  }
  return niceDomain(values, { includeZero: true, tickCount: 5 });
}

/** Tick labels for a contribution bucket: "2024", or "Mar ’24" (months). */
export function bucketLabel(bucket: { period: string; start: LocalDate }, granularity: "YEAR" | "MONTH"): string {
  return granularity === "YEAR" ? bucket.period : formatLocalDate(bucket.start, "tick");
}

/** At most `max` evenly spread label indexes (always the first and the last). */
export function labelIndexes(count: number, max: number): Set<number> {
  if (count <= max) return new Set(Array.from({ length: count }, (_, i) => i));
  const out = new Set<number>();
  for (let i = 0; i < max; i++) out.add(Math.round((i * (count - 1)) / (max - 1)));
  return out;
}
