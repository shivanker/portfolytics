"use client";

import { useCallback, useMemo, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { CartesianGrid, ComposedChart, Line, ReferenceLine, XAxis, YAxis } from "recharts";
import type { LocalDate, PointQuality } from "@/lib/analytics/types";
import { cssVar, type ColorToken } from "@/lib/ui/tokens";
import { formatLocalDate, localDateToTime } from "@/lib/ui/format";
import { useElementWidth } from "@/components/analytics/shared/useElementWidth";
import {
  bandPath,
  clusterRailMarkers,
  formatAxisValue,
  formatReadoutValue,
  linePath,
  linearScale,
  nearestIndex,
  minTickStep,
  niceDomain,
  qualityRuns,
  sampleIndexes,
  tickCountForWidth,
  timeTicks,
  type AxisFormat,
  type RailCluster
} from "@/components/analytics/shared/chart-utils";

export type SeriesSpec = {
  key: string;
  label: string;
  color: ColorToken;
  style?: "solid" | "dashed";
  /** "stepAfter" for reference lines that change only on flow dates (net invested, book cost, quantity). */
  curve?: "linear" | "stepAfter";
  width?: number;
  /** Dot at the last observation (default true). */
  endDot?: boolean;
  /** Omit from the readout. */
  hideInReadout?: boolean;
};

/**
 * A flow or trade marker. Without `y` it sits on the flow rail below the plot: deposits ("up")
 * and withdrawals ("down") in separate lanes, neighbours of one direction clustered at the
 * rendered width, each cluster focusable by keyboard and tappable for its dates and entries.
 */
export type ChartMarker = {
  date: LocalDate;
  /** "up": filled up-triangle (deposit, buy). "down": hollow down-triangle (withdrawal, sell). */
  kind: "up" | "down";
  y?: number | null;
  /** Ledger rows aggregated into this marker. */
  count?: number;
  /** Readout line, e.g. "Deposit £1,000.00 · Trading 212 ISA". */
  label: string;
};

export type ChartDatum = { date: LocalDate; quality?: PointQuality } & Record<string, unknown>;
/** A dated vertical rule with a short label at the top of the plot (e.g. a basis change). */
export type ChartAnnotation = { date: LocalDate; label: string };
export type ReadoutRow = { key: string; label: ReactNode; value: ReactNode; glyph?: ReactNode };

type Surface = "panel" | "pine";

const SURFACE = {
  panel: { text: "var(--seg-ink)", grid: "var(--grid)", cursor: "#51645E", marker: "var(--gold)", zero: "var(--muted)" },
  pine: { text: "var(--pine-muted)", grid: "var(--pine-grid)", cursor: "var(--pine-seg-active)", marker: "var(--pine-benchmark)", zero: "var(--pine-muted)" }
} as const;

const MARGIN = { top: 10, right: 14, bottom: 0, left: 0 };
const X_AXIS_HEIGHT = 24;
/** The flow rail below the plot (UX review item 4): two 10px lanes, deposits above withdrawals. */
const RAIL_HEIGHT = 20;
const RAIL_TRIANGLE = 3.6;
/** Closest two drawn rail marks of one direction may sit, in px. */
const RAIL_MIN_GAP = 9;
/** Rail readout lines before "and N more". */
const RAIL_READOUT_LINES = 5;

export type TimeSeriesChartProps = {
  data: readonly ChartDatum[];
  series: readonly SeriesSpec[];
  /** Shade the area between two series (e.g. value over the stepped reference). */
  band?: { upper: string; lower: string; upperStep?: boolean; lowerStep?: boolean; color?: ColorToken };
  markers?: readonly ChartMarker[];
  surface?: Surface;
  /** Plot height in px at 560px and wider. */
  height?: number;
  /** Plot height below 560px. */
  compactHeight?: number;
  yFormat?: AxisFormat;
  /** Currency for money and price axes. */
  currency?: string;
  /** Start the value axis at zero (money comparisons). */
  zeroBased?: boolean;
  /** Keep zero in view and draw the zero rule (signed plots). */
  includeZero?: boolean;
  /** Fixed value domain (e.g. drawdown [−0.4, 0]). */
  yDomain?: [number, number];
  /** The figure's question, used as the interactive region's accessible name. */
  label: string;
  /** Points beyond this are sampled, keeping extrema, ends and marker dates. */
  maxPoints?: number;
  /** Dash solid series where points are ESTIMATED or INCOMPLETE (price and position charts). */
  dashEstimates?: boolean;
  /** Extra readout rows for a point (client callers only). */
  readoutRows?: (datum: ChartDatum, index: number) => ReadoutRow[];
  /** Dated vertical rules with a label (optional; e.g. the IRR history's basis transition). */
  annotations?: readonly ChartAnnotation[];
  /**
   * A provisional point (WP31): today's point valued from live quotes or live exchange rates. Its
   * end dot is drawn as a hollow ring (shape, not colour alone) and its readout adds `label`
   * ("Live quotes at 15:42; this point moves until the close."). `keys` limits the ring to the
   * series that move with live prices (a stepped reference such as net invested or book cost does
   * not); without it every series' end is a ring. Ignored when no point has `date`. Several entries
   * ring and label series by their own live inputs (the portfolio's and a benchmark's); an entry
   * with `keys` adds its line only while one of its series is drawn on that point.
   */
  provisional?: ProvisionalPoint | readonly ProvisionalPoint[];
};

/** One series group's provisional point (`TimeSeriesChartProps.provisional`). */
export type ProvisionalPoint = { date: LocalDate; label: string; keys?: readonly string[] };

/** Whether series `key`'s point on `date` is provisional under any entry. */
function isProvisional(entries: readonly ProvisionalPoint[], date: LocalDate | undefined, key: string): boolean {
  return entries.some((entry) => entry.date === date && (!entry.keys || entry.keys.includes(key)));
}

function seriesGlyph(spec: SeriesSpec): ReactNode {
  return <span aria-hidden="true" className={`line-key ${spec.style === "dashed" ? "is-dashed" : ""}`} style={{ color: cssVar(spec.color) }} />;
}

function triangle(cx: number, cy: number, kind: "up" | "down", size = 5): string {
  return kind === "up"
    ? `M${cx},${cy - size}L${cx + size},${cy + size * 0.8}L${cx - size},${cy + size * 0.8}Z`
    : `M${cx},${cy + size}L${cx + size},${cy - size * 0.8}L${cx - size},${cy - size * 0.8}Z`;
}

/** The readout for one rail cluster: direction and date range, entries, and its member lines. */
export function railClusterText(cluster: RailCluster, railMarkers: readonly ChartMarker[]): { title: string; subtitle: string; lines: string[]; more: string | null } {
  const direction = cluster.kind === "up" ? (cluster.members.length === 1 ? "Deposit" : "Deposits") : cluster.members.length === 1 ? "Withdrawal" : "Withdrawals";
  const range = cluster.first === cluster.last ? formatLocalDate(cluster.first) : `${formatLocalDate(cluster.first)} – ${formatLocalDate(cluster.last)}`;
  const records = cluster.members.length;
  const subtitle =
    cluster.entries === records
      ? `${cluster.entries} ${cluster.entries === 1 ? "entry" : "entries"}`
      : `${cluster.entries} entries in ${records} account-days`;
  const dated = cluster.first !== cluster.last;
  const sameYear = cluster.first.slice(0, 4) === cluster.last.slice(0, 4);
  const lines = cluster.members.slice(0, RAIL_READOUT_LINES).map((i) => {
    const m = railMarkers[i];
    const entries = m.count && m.count > 1 ? ` (${m.count} entries)` : "";
    return `${dated ? `${formatLocalDate(m.date, sameYear ? "day" : "medium")} · ` : ""}${m.label}${entries}`;
  });
  const rest = records - lines.length;
  return { title: `${direction} · ${range}`, subtitle, lines, more: rest > 0 ? `and ${rest} more; every flow is in View figures` : null };
}

/**
 * Time-series chart on Recharts (DESIGN_SPEC "Time-series chart"): linear or step-after
 * series, solid or dashed, a fill between two series, flow or trade markers, and a
 * crosshair readout driven by pointer, touch (tap pins, second tap clears) or keys
 * (←/→ by date, Home/End, Escape). Dates are positioned on a true time scale, so uneven
 * sampling stays honest. No smoothing, no animation.
 *
 * Client component: wrap it in your own client component when you need `readoutRows`.
 */
export function TimeSeriesChart({
  data,
  series,
  band,
  markers = [],
  surface = "panel",
  height = 220,
  compactHeight = 190,
  yFormat = "money",
  currency = "GBP",
  zeroBased = false,
  includeZero = false,
  yDomain,
  label,
  maxPoints = 700,
  dashEstimates = false,
  readoutRows,
  annotations = [],
  provisional
}: TimeSeriesChartProps) {
  const { ref, width } = useElementWidth<HTMLDivElement>();
  const provisionals: readonly ProvisionalPoint[] = provisional === undefined ? [] : Array.isArray(provisional) ? provisional : [provisional as ProvisionalPoint];
  const [active, setActive] = useState<number | null>(null);
  const [pinned, setPinned] = useState(false);
  const [announce, setAnnounce] = useState(false);
  const [railActive, setRailActive] = useState<number | null>(null);
  const [railPinned, setRailPinned] = useState(false);
  const [railAnnounce, setRailAnnounce] = useState(false);
  const colors = SURFACE[surface];
  const compact = width > 0 && width < 560;
  const chartHeight = compact ? compactHeight : height;
  const hasRail = markers.some((m) => typeof m.y !== "number");
  const rail = hasRail ? RAIL_HEIGHT : 0;
  const totalHeight = chartHeight + rail;

  const times = useMemo(() => data.map((d) => localDateToTime(d.date)), [data]);

  // Markers map to the nearest drawn observation, so the readout lists them by date.
  const markerIndex = useMemo(() => markers.map((m) => nearestIndex(times, localDateToTime(m.date))), [markers, times]);
  const keep = useMemo(() => new Set(markerIndex.filter((i) => i >= 0)), [markerIndex]);
  const drawn = useMemo(() => {
    const keys = series.map((s) => s.key);
    return sampleIndexes(data as readonly Record<string, unknown>[], keys, maxPoints, keep);
  }, [data, series, maxPoints, keep]);
  const chartData = useMemo(() => drawn.map((i) => ({ ...data[i], t: times[i] }) as ChartDatum & { t: number }), [drawn, data, times]);

  const valueKeys = useMemo(() => [...series.map((s) => s.key), ...(band ? [band.upper, band.lower] : [])], [series, band]);
  const values = useMemo(() => {
    const out: number[] = [];
    for (const d of data) for (const k of valueKeys) if (typeof d[k] === "number") out.push(d[k] as number);
    for (const m of markers) if (typeof m.y === "number") out.push(m.y);
    return out;
  }, [data, valueKeys, markers]);
  const y = useMemo(
    () => niceDomain(yDomain ? [...yDomain] : values, { zeroBased, includeZero, tickCount: chartHeight < 200 ? 4 : 4, minStep: minTickStep(yFormat) }),
    [yDomain, values, zeroBased, includeZero, chartHeight, yFormat]
  );

  const yStep = y.ticks.length > 1 ? Math.abs(y.ticks[1] - y.ticks[0]) : undefined;
  const yLabels = y.ticks.map((t) => formatAxisValue(t, yFormat, currency, yStep));
  const yAxisWidth = Math.max(36, Math.min(76, Math.max(...yLabels.map((l) => l.length)) * 6.4 + 12));
  const t0 = times[0] ?? 0;
  const t1 = times[times.length - 1] ?? 1;
  const single = data.length === 1;
  const xDomain: [number, number] = single ? [t0 - 86_400_000 * 15, t0 + 86_400_000 * 15] : [t0, t1];
  const plot = {
    x0: MARGIN.left + yAxisWidth,
    x1: Math.max(MARGIN.left + yAxisWidth + 10, width - MARGIN.right),
    y0: MARGIN.top,
    y1: chartHeight - MARGIN.bottom - X_AXIS_HEIGHT
  };
  const laneY = { up: plot.y1 + 7, down: plot.y1 + 15.5 } as const;
  const xScale = linearScale(xDomain, [plot.x0, plot.x1]);
  const yScale = linearScale(y.domain, [plot.y1, plot.y0]);
  const xTicks = single ? [t0] : timeTicks(t0, t1, tickCountForWidth(plot.x1 - plot.x0));
  const shortSpan = t1 - t0 < 70 * 86_400_000;

  // Rail markers cluster at the rendered width; markers with a y value stay in the plot.
  const railMarkers = useMemo(() => markers.filter((m) => typeof m.y !== "number"), [markers]);
  const [domainStart, domainEnd] = xDomain;
  const clusters: RailCluster[] = useMemo(() => {
    if (!hasRail || plot.x1 <= plot.x0) return [];
    const scale = linearScale([domainStart, domainEnd], [plot.x0, plot.x1]);
    return clusterRailMarkers(railMarkers, (d) => scale(localDateToTime(d)), RAIL_MIN_GAP);
  }, [railMarkers, hasRail, domainStart, domainEnd, plot.x0, plot.x1]);
  const activeCluster = railActive !== null ? clusters[railActive] ?? null : null;

  const move = useCallback(
    (index: number | null, viaKeyboard: boolean) => {
      setAnnounce(viaKeyboard);
      setActive(index === null ? null : Math.max(0, Math.min(data.length - 1, index)));
    },
    [data.length]
  );

  function indexAtClientX(event: PointerEvent<HTMLDivElement>): number {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const frac = (x - plot.x0) / Math.max(1, plot.x1 - plot.x0);
    const t = xDomain[0] + Math.max(0, Math.min(1, frac)) * (xDomain[1] - xDomain[0]);
    return nearestIndex(times, t);
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType === "touch" || pinned) return;
    setRailActive(null);
    move(indexAtClientX(event), false);
  }

  function selectCluster(index: number | null, viaKeyboard: boolean) {
    setRailAnnounce(viaKeyboard);
    setRailActive(index === null || clusters.length === 0 ? null : Math.max(0, Math.min(clusters.length - 1, index)));
    if (index !== null) move(null, false);
  }

  /** The cluster nearest the pointer: its lane by height, then by distance along the rail. */
  function clusterAt(event: PointerEvent<HTMLDivElement>): number | null {
    if (clusters.length === 0) return null;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left + (plot.x0 - 6);
    const yInRail = event.clientY - rect.top;
    const lane: "up" | "down" = yInRail < RAIL_HEIGHT / 2 ? "up" : "down";
    let best: number | null = null;
    let bestScore = Infinity;
    clusters.forEach((c, i) => {
      const score = Math.abs(c.x - x) + (c.kind === lane ? 0 : 12);
      if (score < bestScore) {
        bestScore = score;
        best = i;
      }
    });
    return best;
  }

  function onRailPointerMove(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType === "touch" || railPinned) return;
    selectCluster(clusterAt(event), false);
  }

  function onRailPointerDown(event: PointerEvent<HTMLDivElement>) {
    const index = clusterAt(event);
    if (railPinned && index === railActive) {
      setRailPinned(false);
      selectCluster(null, false);
    } else {
      setRailPinned(true);
      selectCluster(index, false);
    }
  }

  function onRailKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!clusters.length) return;
    const current = railActive ?? (event.key === "ArrowLeft" ? clusters.length : -1);
    let next: number | null | undefined;
    if (event.key === "ArrowRight") next = current + 1;
    else if (event.key === "ArrowLeft") next = current - 1;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = clusters.length - 1;
    else if (event.key === "Escape") next = railActive === null ? undefined : null;
    if (next === undefined) return;
    event.preventDefault();
    setRailPinned(false);
    selectCluster(next, true);
  }

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType !== "touch") return;
    if (pinned) {
      setPinned(false);
      move(null, false);
    } else {
      setPinned(true);
      move(indexAtClientX(event), false);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!data.length) return;
    const current = active ?? (event.key === "ArrowLeft" ? data.length : -1);
    const step = Math.max(1, Math.round(data.length / 20));
    let next: number | null | undefined;
    if (event.key === "ArrowRight") next = current + 1;
    else if (event.key === "ArrowLeft") next = current - 1;
    else if (event.key === "PageUp") next = current + step;
    else if (event.key === "PageDown") next = current - step;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = data.length - 1;
    else if (event.key === "Escape") next = active === null ? undefined : null;
    if (next === undefined) return;
    event.preventDefault();
    setPinned(false);
    move(next, true);
  }

  const activeDatum = active !== null ? data[active] : null;
  const activeMarkers = active !== null ? markers.filter((_, i) => markerIndex[i] === active) : [];
  const rows: ReadoutRow[] = activeDatum
    ? [
        ...series
          .filter((s) => !s.hideInReadout)
          .map((s) => ({
            key: s.key,
            label: s.label,
            glyph: seriesGlyph(s),
            value: formatReadoutValue(activeDatum[s.key] as number | null, yFormat, currency)
          })),
        ...(readoutRows ? readoutRows(activeDatum, active!) : []),
        ...activeMarkers.map((m, i) => ({
          key: `marker-${i}`,
          label: m.label,
          value: m.count && m.count > 1 ? `${m.count} entries` : "",
          glyph: (
            <span aria-hidden="true" style={{ color: colors.marker }}>
              {m.kind === "up" ? "▲" : "▽"}
            </span>
          )
        }))
      ]
    : [];
  const quality = activeDatum?.quality;
  const provisionalNotes = activeDatum
    ? provisionals
        .filter((entry) => entry.date === activeDatum.date && (!entry.keys || series.some((s) => entry.keys!.includes(s.key) && typeof activeDatum[s.key] === "number")))
        .map((entry) => entry.label)
    : [];
  const provisionalNote = provisionalNotes.length > 0 ? provisionalNotes.join(" ") : null;
  const readoutText = activeDatum
    ? `${formatLocalDate(activeDatum.date)}. ${rows.map((r) => `${typeof r.label === "string" ? r.label : ""} ${typeof r.value === "string" ? r.value : ""}`).join(". ")}${
        quality === "ESTIMATED" ? ". Includes estimated prices." : quality === "INCOMPLETE" ? ". Some holdings unpriced." : ""
      }${provisionalNote ? `. ${provisionalNote}` : ""}`
    : "";
  const surfaceFill = surface === "pine" ? "var(--pine)" : "var(--panel)";
  const activeX = activeDatum ? xScale(localDateToTime(activeDatum.date)) : 0;
  const readoutOnLeft = activeX > (plot.x0 + plot.x1) / 2;
  const cluster = activeCluster ? railClusterText(activeCluster, railMarkers) : null;
  const clusterOnLeft = activeCluster ? activeCluster.x > (plot.x0 + plot.x1) / 2 : false;

  // Estimated segments drawn dashed over solid series (price and position charts).
  const estimateRuns = dashEstimates ? qualityRuns(chartData.map((d) => d.quality), (q) => q !== "MARKET") : [];

  return (
    <div ref={ref} className="relative min-w-0 select-none" style={{ height: totalHeight }}>
      {width > 0 && data.length > 0 ? (
        <>
          <ComposedChart width={width} height={totalHeight} data={chartData} margin={MARGIN} accessibilityLayer={false}>
            <CartesianGrid vertical={false} stroke={colors.grid} />
            <XAxis
              dataKey="t"
              type="number"
              domain={xDomain}
              ticks={xTicks}
              interval={0}
              allowDataOverflow
              height={X_AXIS_HEIGHT + rail}
              tickLine={false}
              axisLine={false}
              tick={(props: { x?: number | string; y?: number | string; index?: number; payload?: { value?: unknown } }) => {
                const anchor = single ? "middle" : props.index === 0 ? "start" : props.index === xTicks.length - 1 ? "end" : "middle";
                const date = new Date(Number(props.payload?.value ?? 0)).toISOString().slice(0, 10);
                return (
                  <text x={Number(props.x ?? 0)} y={Number(props.y ?? 0) + 12 + rail} textAnchor={anchor} fill={colors.text} fontSize={11}>
                    {formatLocalDate(date, shortSpan || single ? "day" : "tick")}
                  </text>
                );
              }}
            />
            <YAxis
              width={yAxisWidth}
              domain={y.domain}
              ticks={y.ticks}
              interval={0}
              allowDataOverflow
              tickLine={false}
              axisLine={false}
              tick={{ fill: colors.text, fontSize: 11 }}
              tickFormatter={(value: number) => formatAxisValue(value, yFormat, currency, yStep)}
            />
            {band ? (
              <path
                d={bandPath(
                  chartData.map((d) => (typeof d[band.upper] === "number" ? { x: xScale(d.t), y: yScale(d[band.upper] as number) } : null)),
                  chartData.map((d) => (typeof d[band.lower] === "number" ? { x: xScale(d.t), y: yScale(d[band.lower] as number) } : null)),
                  { upperStep: band.upperStep, lowerStep: band.lowerStep }
                )}
                fill={cssVar(band.color ?? (surface === "pine" ? "pine-fill" : "actual-fill"))}
                stroke="none"
              />
            ) : null}
            {y.domain[0] < 0 && y.domain[1] > 0 ? <ReferenceLine y={0} stroke={colors.zero} strokeWidth={1} /> : null}
            {series.map((s) => (
              <Line
                key={s.key}
                dataKey={s.key}
                type={s.curve === "stepAfter" ? "stepAfter" : "linear"}
                stroke={cssVar(s.color)}
                strokeWidth={s.width ?? (s.style === "dashed" ? 1.8 : 2.3)}
                strokeDasharray={s.style === "dashed" ? "6 4" : undefined}
                strokeLinejoin="round"
                dot={
                  single
                    ? isProvisional(provisionals, data[0]?.date, s.key)
                      ? { r: 4, fill: surfaceFill, stroke: cssVar(s.color), strokeWidth: 1.8 }
                      : { r: 4, fill: cssVar(s.color), stroke: "none" }
                    : false
                }
                activeDot={false}
                isAnimationActive={false}
                connectNulls={false}
              />
            ))}
          </ComposedChart>

          <svg className="pointer-events-none absolute inset-0" width={width} height={totalHeight} aria-hidden="true">
            {annotations.map((a) => {
              const t = localDateToTime(a.date);
              if (!(t >= xDomain[0] && t <= xDomain[1])) return null;
              const ax = xScale(t);
              const anchor = ax > (plot.x0 + plot.x1) * 0.75 ? "end" : "start";
              return (
                <g key={`annotation-${a.date}`}>
                  <line x1={ax} x2={ax} y1={plot.y0} y2={plot.y1} stroke={colors.zero} strokeWidth={1} strokeDasharray="3 3" />
                  <text x={anchor === "end" ? ax - 4 : ax + 4} y={plot.y0 + 9} textAnchor={anchor} fill={colors.text} fontSize={10.5}>
                    {a.label}
                  </text>
                </g>
              );
            })}
            {estimateRuns.flatMap(([from, to]) =>
              series
                .filter((s) => s.style !== "dashed")
                .map((s) => (
                  <path
                    key={`${s.key}-${from}`}
                    d={linePath(
                      chartData.slice(Math.max(0, from - 1), to + 1).map((d) => (typeof d[s.key] === "number" ? { x: xScale(d.t), y: yScale(d[s.key] as number) } : null)),
                      s.curve === "stepAfter"
                    )}
                    fill="none"
                    stroke={surface === "pine" ? "var(--pine)" : "var(--panel)"}
                    strokeWidth={(s.width ?? 2.3) + 0.6}
                    strokeDasharray="3 4"
                  />
                ))
            )}
            {!single
              ? series
                  .filter((s) => s.endDot !== false)
                  .map((s) => {
                    const last = [...chartData].reverse().find((d) => typeof d[s.key] === "number");
                    if (!last) return null;
                    // Today's provisional point: a hollow ring, so its state never rests on colour.
                    return isProvisional(provisionals, last.date, s.key) ? (
                      <circle
                        key={s.key}
                        cx={xScale(last.t)}
                        cy={yScale(last[s.key] as number)}
                        r={3.6}
                        fill={surfaceFill}
                        stroke={cssVar(s.color)}
                        strokeWidth={1.8}
                        data-provisional=""
                      />
                    ) : (
                      <circle key={s.key} cx={xScale(last.t)} cy={yScale(last[s.key] as number)} r={3} fill={cssVar(s.color)} />
                    );
                  })
              : null}
            {markers.map((m, i) => {
              if (typeof m.y !== "number") return null;
              const cx = xScale(localDateToTime(m.date));
              return (
                <path
                  key={`${m.date}-${m.kind}-${i}`}
                  d={triangle(cx, yScale(m.y), m.kind, 5.5)}
                  fill={m.kind === "up" ? colors.marker : surface === "pine" ? "var(--pine)" : "var(--panel)"}
                  stroke={colors.marker}
                  strokeWidth={m.kind === "up" ? 0.6 : 1.3}
                />
              );
            })}
            {hasRail ? (
              <g data-rail="flows">
                <line x1={plot.x0} x2={plot.x1} y1={plot.y1 + rail / 2} y2={plot.y1 + rail / 2} stroke={colors.grid} strokeWidth={0.5} strokeDasharray="1 3" />
                {activeCluster ? (
                  <rect
                    x={activeCluster.x0 - RAIL_TRIANGLE - 2}
                    y={plot.y0}
                    width={activeCluster.x1 - activeCluster.x0 + 2 * RAIL_TRIANGLE + 4}
                    height={plot.y1 - plot.y0 + rail}
                    fill={colors.cursor}
                    opacity={0.18}
                  />
                ) : null}
                {clusters.map((c, i) => {
                  const cy = laneY[c.kind];
                  const grouped = c.members.length > 1;
                  return (
                    <g key={`${c.kind}-${c.first}-${i}`}>
                      {grouped && c.x1 - c.x0 > 1 ? <line x1={c.x0} x2={c.x1} y1={cy + (c.kind === "up" ? 3.4 : -3.4)} y2={cy + (c.kind === "up" ? 3.4 : -3.4)} stroke={colors.marker} strokeWidth={1.2} /> : null}
                      <path
                        d={triangle(c.x, cy, c.kind, grouped ? RAIL_TRIANGLE + 0.6 : RAIL_TRIANGLE)}
                        fill={c.kind === "up" ? colors.marker : surface === "pine" ? "var(--pine)" : "var(--panel)"}
                        stroke={i === railActive ? colors.cursor : colors.marker}
                        strokeWidth={i === railActive ? 2 : c.kind === "up" ? 0.6 : 1.3}
                      />
                    </g>
                  );
                })}
              </g>
            ) : null}
            {activeDatum ? (
              <g>
                <line x1={activeX} x2={activeX} y1={plot.y0} y2={plot.y1} stroke={colors.cursor} strokeWidth={1} strokeDasharray="2 3" />
                {series.map((s) =>
                  typeof activeDatum[s.key] === "number" ? (
                    <circle
                      key={s.key}
                      cx={activeX}
                      cy={yScale(activeDatum[s.key] as number)}
                      r={4}
                      fill={cssVar(s.color)}
                      stroke={surface === "pine" ? "var(--pine)" : "var(--panel)"}
                      strokeWidth={1.5}
                    />
                  ) : null
                )}
              </g>
            ) : null}
          </svg>

          <div
            role="group"
            aria-roledescription="chart"
            aria-label={`${label}. Use the left and right arrow keys to move by date, Home and End for the first and last dates.`}
            tabIndex={0}
            className={`absolute inset-x-0 top-0 cursor-crosshair touch-pan-y rounded-md focus-visible:outline-offset-2 ${hasRail ? "" : "bottom-0"}`}
            style={hasRail ? { height: plot.y1 } : undefined}
            onPointerMove={onPointerMove}
            onPointerLeave={() => {
              if (!pinned) move(null, false);
            }}
            onPointerDown={onPointerDown}
            onKeyDown={onKeyDown}
            onBlur={() => {
              if (announce) move(null, false);
            }}
          />

          {hasRail ? (
            <div
              role="group"
              aria-roledescription="cash flow markers"
              aria-label={`Deposits and withdrawals by date: ${clusters.length} ${clusters.length === 1 ? "group" : "groups"} on the rail below the chart. Use the left and right arrow keys to move between them, Escape to clear. Every flow is listed in View figures.`}
              tabIndex={0}
              className="absolute cursor-pointer touch-pan-y rounded-md focus-visible:outline-offset-1"
              style={{ left: plot.x0 - 6, width: plot.x1 - plot.x0 + 12, top: plot.y1, height: Math.max(44, rail + X_AXIS_HEIGHT) }}
              onPointerMove={onRailPointerMove}
              onPointerLeave={() => {
                if (!railPinned) selectCluster(null, false);
              }}
              onPointerDown={onRailPointerDown}
              onKeyDown={onRailKeyDown}
              onBlur={() => {
                if (railAnnounce) selectCluster(null, false);
              }}
            />
          ) : null}

          {cluster && activeCluster ? (
            <div
              className={`pointer-events-none absolute z-10 rounded-md border border-tooltip-line bg-tooltip-bed px-2.5 py-[7px] text-legend leading-[1.5] text-white shadow-readout ${compact ? "" : "w-max min-w-[180px] max-w-[min(320px,94%)]"}`}
              style={{
                bottom: totalHeight - plot.y1 + 4,
                // Phones: the full chart width, so a long line never pushes past the viewport.
                ...(compact ? { left: 0, right: 0 } : clusterOnLeft ? { right: Math.max(0, width - activeCluster.x - 8) } : { left: Math.max(0, activeCluster.x - 8) })
              }}
            >
              <p className="flex items-baseline gap-1.5 font-[650]">
                <span aria-hidden="true" style={{ color: colors.marker }}>
                  {activeCluster.kind === "up" ? "▲" : "▽"}
                </span>
                {cluster.title}
              </p>
              <p className="text-[#D1E3D8]">{cluster.subtitle}</p>
              {cluster.lines.map((line, i) => (
                <p key={i}>{line}</p>
              ))}
              {cluster.more ? <p className="text-[#D1E3D8]">{cluster.more}</p> : null}
            </div>
          ) : null}
          <p className="sr-only" aria-live="polite">
            {railAnnounce && cluster ? `${cluster.title}. ${cluster.subtitle}. ${cluster.lines.join(". ")}${cluster.more ? `. ${cluster.more}` : ""}` : ""}
          </p>

          {activeDatum ? (
            <div
              className={`pointer-events-none absolute top-1 z-10 rounded-md border border-tooltip-line bg-tooltip-bed px-2.5 py-[7px] text-legend leading-[1.5] text-white shadow-readout ${compact ? "" : "w-max min-w-[180px] max-w-[min(300px,92%)]"}`}
              style={compact ? { left: 0, right: 0 } : readoutOnLeft ? { right: Math.max(0, width - activeX + 10) } : { left: activeX + 10 }}
            >
              <p className="font-[650]">{formatLocalDate(activeDatum.date)}</p>
              {rows.map((row) => (
                <p key={row.key} className="flex items-start justify-between gap-3">
                  <span className="flex shrink-0 items-baseline gap-1.5">
                    {row.glyph}
                    {row.label}
                  </span>
                  {/* A long value (a price's source with its live quote and rate) wraps inside the
                      readout's width instead of running over its label; figures are short and stay
                      on one line. */}
                  <span className="min-w-0 text-right tabular-nums">{row.value}</span>
                </p>
              ))}
              {quality === "ESTIMATED" ? <p className="text-pine-benchmark">≈ Includes estimated prices</p> : null}
              {quality === "INCOMPLETE" ? <p className="text-heat-neg-2">Some holdings unpriced on this date</p> : null}
              {provisionalNotes.map((note, i) => (
                <p key={`provisional-${i}`} className="flex items-baseline gap-1.5 text-[#D1E3D8]">
                  <span aria-hidden="true">○</span>
                  {note}
                </p>
              ))}
            </div>
          ) : null}
          <p className="sr-only" aria-live="polite">
            {announce ? readoutText : ""}
          </p>
        </>
      ) : null}
    </div>
  );
}

/** Legend items for a chart: series keys with their line style, and marker keys. */
export function ChartLegend({
  series = [],
  markers,
  items = [],
  surface = "panel",
  className = ""
}: {
  series?: readonly Pick<SeriesSpec, "key" | "label" | "color" | "style">[];
  /** Marker legend text, e.g. "Deposit / withdrawal". */
  markers?: string;
  /** Extra swatch items. */
  items?: ReadonlyArray<{ key: string; label: string; color: ColorToken }>;
  surface?: Surface;
  className?: string;
}) {
  return (
    <ul className={`m-0 mt-[3px] flex list-none flex-wrap items-center gap-x-[17px] gap-y-1.5 p-0 text-legend ${surface === "pine" ? "text-[#D1E3D8]" : "text-muted"} ${className}`}>
      {series.map((s) => (
        <li key={s.key} className="inline-flex items-center gap-1.5">
          <span aria-hidden="true" className={`line-key ${s.style === "dashed" ? "is-dashed" : ""}`} style={{ color: cssVar(s.color) }} />
          {s.label}
        </li>
      ))}
      {items.map((item) => (
        <li key={item.key} className="inline-flex items-center gap-1.5">
          <span aria-hidden="true" className="swatch" style={{ background: cssVar(item.color) }} />
          {item.label}
        </li>
      ))}
      {markers ? (
        <li className="inline-flex items-center gap-1.5">
          <b aria-hidden="true" className="text-[12px] font-normal" style={{ color: SURFACE[surface].marker }}>
            ▲ ▽
          </b>
          {markers}
        </li>
      ) : null}
    </ul>
  );
}
