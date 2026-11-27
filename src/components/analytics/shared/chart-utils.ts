/**
 * Pure helpers for the chart primitives: scales, ticks, nearest-point lookup, sampling and
 * paths. No React, no Recharts. Inputs are display numbers (chart series or values that went
 * through `toChartNumber`), never figures someone reads.
 */
import type { PointQuality } from "@/lib/analytics/types";
import { formatAxisMoney, formatGbp, formatPrice, formatQuantity, formatRate, MINUS } from "@/lib/ui/format";

export type AxisFormat = "money" | "rate" | "quantity" | "price" | "index";

export type Domain = { domain: [number, number]; ticks: number[] };

/** A "nice" step (1, 2, 2.5, 5 × 10^k) giving about `count` intervals over `span`. */
export function niceStep(span: number, count: number): number {
  if (!(span > 0) || !Number.isFinite(span)) return 1;
  const raw = span / Math.max(1, count);
  const power = 10 ** Math.floor(Math.log10(raw));
  const fraction = raw / power;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10;
  return nice * power;
}

/**
 * The finest tick step an axis format can print without two ticks reading the same: money
 * axes print whole units, quantity axes whole units, rates one decimal of a percent, index
 * levels two decimals. Prices print their full precision, so they need no floor.
 */
export function minTickStep(format: AxisFormat): number | undefined {
  switch (format) {
    case "money":
    case "quantity":
      return 1;
    case "rate":
      return 0.001;
    case "index":
      return 0.01;
    default:
      return undefined;
  }
}

/**
 * A value domain with nice ticks. `zeroBased` starts money comparisons at zero (DESIGN_SPEC
 * "Axes": a zero-based linear axis is standard for money); `includeZero` keeps zero visible
 * for signed plots. With one value or a flat series the domain is padded around it.
 * `minStep` (see `minTickStep`) keeps ticks at least that far apart, so a one-point chart
 * at zero reads 0 and 1 rather than 0, 1, 1.
 */
export function niceDomain(values: readonly (number | null | undefined)[], options: { zeroBased?: boolean; includeZero?: boolean; tickCount?: number; minStep?: number } = {}): Domain {
  const finite = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const count = options.tickCount ?? 4;
  let min = finite.length ? Math.min(...finite) : 0;
  let max = finite.length ? Math.max(...finite) : 1;
  if (options.zeroBased || options.includeZero) {
    min = Math.min(min, 0);
    max = Math.max(max, 0);
  }
  if (min === max) {
    const pad = Math.abs(min) * 0.1 || 1;
    min = options.zeroBased && min >= 0 ? 0 : min - pad;
    max = max + pad;
  }
  // Prefer the fewest ticks whose domain does not waste more than half the data span
  // (a small dip below zero would otherwise cost a whole coarse step).
  let best: Domain | null = null;
  for (let c = count; c <= count + 2; c++) {
    const step = Math.max(niceStep(max - min, c - 1), options.minStep ?? 0);
    const lo = Math.floor(min / step + 1e-9) * step;
    const hi = Math.ceil(max / step - 1e-9) * step;
    const ticks: number[] = [];
    for (let v = lo, i = 0; v <= hi + step * 1e-6 && i < 50; v += step, i++) ticks.push(roundTo(v, step));
    best = { domain: [roundTo(lo, step), roundTo(hi, step)], ticks };
    if (hi - lo <= (max - min) * 1.5) break;
  }
  return best!;
}

function roundTo(value: number, step: number): number {
  const decimals = Math.max(0, -Math.floor(Math.log10(step)) + 2);
  const r = Number(value.toFixed(decimals));
  return Object.is(r, -0) ? 0 : r;
}

/** Evenly spaced time ticks including both ends (4–6 desktop, 3–4 phone). */
export function timeTicks(start: number, end: number, count: number): number[] {
  if (!(end > start)) return [start];
  const n = Math.max(2, count);
  return Array.from({ length: n }, (_, i) => Math.round(start + ((end - start) * i) / (n - 1)));
}

/** How many date ticks fit a plot of this width. */
export function tickCountForWidth(width: number): number {
  if (width < 360) return 3;
  if (width < 560) return 4;
  if (width < 760) return 5;
  return 6;
}

/** Index of the point whose time is nearest `t` (times ascending). -1 for none. */
export function nearestIndex(times: readonly number[], t: number): number {
  if (times.length === 0) return -1;
  let lo = 0;
  let hi = times.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) lo = mid;
    else hi = mid;
  }
  return Math.abs(times[lo] - t) <= Math.abs(times[hi] - t) ? lo : hi;
}

/**
 * Indexes to draw when a series has more than `max` points (DESIGN_SPEC "Growth": keep
 * extrema, first/last and every flow date). Splits into buckets and keeps each bucket's
 * min and max for every key, plus the indexes in `keep`.
 */
export function sampleIndexes<T extends Record<string, unknown>>(points: readonly T[], keys: readonly string[], max: number, keep: ReadonlySet<number> = new Set()): number[] {
  if (points.length <= max) return points.map((_, i) => i);
  const chosen = new Set<number>([0, points.length - 1, ...keep]);
  const buckets = Math.max(1, Math.floor(max / Math.max(2, keys.length * 2)));
  const size = points.length / buckets;
  for (let b = 0; b < buckets; b++) {
    const from = Math.floor(b * size);
    const to = Math.min(points.length, Math.floor((b + 1) * size));
    for (const key of keys) {
      let minI = -1;
      let maxI = -1;
      for (let i = from; i < to; i++) {
        const v = points[i][key];
        if (typeof v !== "number") continue;
        if (minI < 0 || v < (points[minI][key] as number)) minI = i;
        if (maxI < 0 || v > (points[maxI][key] as number)) maxI = i;
      }
      if (minI >= 0) chosen.add(minI);
      if (maxI >= 0) chosen.add(maxI);
    }
  }
  return [...chosen].filter((i) => i >= 0 && i < points.length).sort((a, b) => a - b);
}

export type Pt = { x: number; y: number };

/** SVG path through points, breaking at nulls. `step` draws a step-after line. */
export function linePath(points: readonly (Pt | null)[], step = false): string {
  let d = "";
  let previous: Pt | null = null;
  for (const p of points) {
    if (!p) {
      previous = null;
      continue;
    }
    if (!previous) d += `M${fmt(p.x)},${fmt(p.y)}`;
    else if (step) d += `H${fmt(p.x)}V${fmt(p.y)}`;
    else d += `L${fmt(p.x)},${fmt(p.y)}`;
    previous = p;
  }
  return d;
}

/**
 * Closed path for the area between two series sharing x positions (DESIGN_SPEC "Growth":
 * the gap between value and the stepped reference). Each edge has its own interpolation.
 * Runs of points where either value is missing split the band.
 */
export function bandPath(upper: readonly (Pt | null)[], lower: readonly (Pt | null)[], options: { upperStep?: boolean; lowerStep?: boolean } = {}): string {
  const segments: Array<{ u: Pt[]; l: Pt[] }> = [];
  let current: { u: Pt[]; l: Pt[] } | null = null;
  for (let i = 0; i < Math.min(upper.length, lower.length); i++) {
    const u = upper[i];
    const l = lower[i];
    if (!u || !l) {
      current = null;
      continue;
    }
    if (!current) {
      current = { u: [], l: [] };
      segments.push(current);
    }
    current.u.push(u);
    current.l.push(l);
  }
  return segments
    .filter((s) => s.u.length > 1)
    .map((s) => {
      const forward = edge(s.u, options.upperStep ?? false);
      const backward = edge([...s.l].reverse(), options.lowerStep ?? false, true);
      return `M${forward.slice(1)}L${backward.slice(1)}Z`;
    })
    .join("");
}

function edge(points: Pt[], step: boolean, reversed = false): string {
  let d = `M${fmt(points[0].x)},${fmt(points[0].y)}`;
  for (let i = 1; i < points.length; i++) {
    const p = points[i];
    // A step-after edge traversed backwards drops vertically first, then runs horizontally.
    if (step && !reversed) d += `H${fmt(p.x)}V${fmt(p.y)}`;
    else if (step && reversed) d += `V${fmt(p.y)}H${fmt(p.x)}`;
    else d += `L${fmt(p.x)},${fmt(p.y)}`;
  }
  return d;
}

function fmt(n: number): string {
  return String(Math.round(n * 10) / 10);
}

/** Linear scale. */
export function linearScale(domain: [number, number], range: [number, number]): (v: number) => number {
  const [d0, d1] = domain;
  const [r0, r1] = range;
  const span = d1 - d0 || 1;
  return (v: number) => r0 + ((v - d0) / span) * (r1 - r0);
}

/**
 * Axis tick labels. Rates are fractions. Prices drop their cents when the ticks are at least
 * one whole unit apart (`step`), e.g. "US$135"; readouts keep the cents (review item 15).
 */
export function formatAxisValue(value: number, format: AxisFormat, currency = "GBP", step?: number): string {
  switch (format) {
    case "money":
      return formatAxisMoney(value, currency);
    case "rate": {
      const pct = Math.round(value * 1000) / 10;
      const body = Number.isInteger(pct) ? String(Math.abs(pct)) : Math.abs(pct).toFixed(1);
      return `${pct < 0 ? MINUS : ""}${body}%`;
    }
    case "quantity":
      return formatQuantity(String(Math.round(value)));
    case "price":
      if (step !== undefined && step >= 1 && Number.isInteger(Math.round(value * 1e6) / 1e6)) return formatGbp(Math.round(value), { decimals: 0, currency });
      return formatPrice(String(value), currency);
    case "index":
      return value.toFixed(2);
  }
}

/** Readout values. Money shows pennies (full resolution in the inspector). */
export function formatReadoutValue(value: number | null | undefined, format: AxisFormat, currency = "GBP"): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  switch (format) {
    case "money":
      return formatGbp(value, { decimals: 2, currency });
    case "rate":
      return formatRate(value);
    case "quantity":
      return formatQuantity(String(value));
    case "price":
      return formatPrice(String(value), currency);
    case "index":
      return value.toFixed(4);
  }
}

/** Contiguous index runs where `quality` is not MARKET (for dashed or hatched segments). */
export function qualityRuns(qualities: readonly (PointQuality | undefined)[], match: (q: PointQuality) => boolean): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  let start = -1;
  qualities.forEach((q, i) => {
    const hit = q !== undefined && match(q);
    if (hit && start < 0) start = i;
    if (!hit && start >= 0) {
      runs.push([start, i - 1]);
      start = -1;
    }
  });
  if (start >= 0) runs.push([start, qualities.length - 1]);
  return runs;
}

/** One drawn mark on a flow rail: neighbouring same-direction markers merged at the rendered width. */
export type RailCluster = {
  kind: "up" | "down";
  /** Drawn position: the mean x of the members. */
  x: number;
  /** Leftmost and rightmost member positions. */
  x0: number;
  x1: number;
  first: string;
  last: string;
  /** Indexes into the markers passed in, by date. */
  members: number[];
  /** Ledger rows behind the members (Σ count, at least 1 each). */
  entries: number;
};

/**
 * Groups rail markers (UX review item 4) so that no two drawn marks of the same direction
 * sit closer than `minGap` px at the rendered width. Deposits ("up") and withdrawals
 * ("down") are clustered separately, since they are drawn in separate lanes. Every marker
 * belongs to exactly one cluster; clusters come back ordered by x, then deposits first.
 */
export function clusterRailMarkers(
  markers: ReadonlyArray<{ date: string; kind: "up" | "down"; count?: number }>,
  xOf: (date: string) => number,
  minGap: number
): RailCluster[] {
  const out: RailCluster[] = [];
  for (const kind of ["up", "down"] as const) {
    const items = markers
      .map((m, index) => ({ m, index, x: xOf(m.date) }))
      .filter((item) => item.m.kind === kind && Number.isFinite(item.x))
      .sort((a, b) => a.x - b.x || (a.m.date < b.m.date ? -1 : a.m.date > b.m.date ? 1 : 0) || a.index - b.index);
    // Pass 1: fixed-width windows, so a dense run never chains into one cluster.
    const groups: Array<typeof items> = [];
    for (const item of items) {
      const current = groups[groups.length - 1];
      if (current && item.x - current[0].x < minGap) current.push(item);
      else groups.push([item]);
    }
    // Pass 2: merge neighbours whose drawn positions still collide.
    const mean = (g: typeof items) => g.reduce((s, i) => s + i.x, 0) / g.length;
    let merged = true;
    while (merged) {
      merged = false;
      for (let i = 1; i < groups.length; i++) {
        if (mean(groups[i]) - mean(groups[i - 1]) < minGap) {
          groups.splice(i - 1, 2, [...groups[i - 1], ...groups[i]]);
          merged = true;
          break;
        }
      }
    }
    for (const g of groups) {
      const dates = g.map((i) => i.m.date).sort();
      out.push({
        kind,
        x: mean(g),
        x0: g[0].x,
        x1: g[g.length - 1].x,
        first: dates[0],
        last: dates[dates.length - 1],
        members: [...g].sort((a, b) => (a.m.date < b.m.date ? -1 : a.m.date > b.m.date ? 1 : 0) || a.index - b.index).map((i) => i.index),
        entries: g.reduce((s, i) => s + Math.max(1, i.m.count ?? 1), 0)
      });
    }
  }
  return out.sort((a, b) => a.x - b.x || (a.kind === b.kind ? 0 : a.kind === "up" ? -1 : 1));
}
