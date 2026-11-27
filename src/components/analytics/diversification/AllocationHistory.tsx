"use client";

import { useMemo, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { DiversificationData, SectionError } from "@/lib/analytics/types";
import { cssVar } from "@/lib/ui/tokens";
import { formatGbp, formatLocalDate, formatWeight, localDateToTime } from "@/lib/ui/format";
import { FigureFrame } from "@/components/analytics/shared/FigureFrame";
import { ChartLegend } from "@/components/analytics/shared/TimeSeriesChart";
import { useElementWidth } from "@/components/analytics/shared/useElementWidth";
import { bandPath, linearScale, nearestIndex, tickCountForWidth, timeTicks } from "@/components/analytics/shared/chart-utils";
import type { FigureTableData } from "@/components/analytics/shared/ViewFigures";
import { OTHER_BUCKET, hasNegativeValue, historySeries, stackBounds, tileKeyForSelection, type HistorySeries } from "@/components/analytics/diversification/allocation";
import { dimensionLabel } from "@/components/analytics/diversification/dimensions";
import { useDiversificationState } from "@/components/analytics/diversification/DiversificationState";

const MARGIN = { top: 9, right: 8, bottom: 23, left: 40 };

/** Indexes of stackable points that have no stackable neighbour (drawn as thin bars). */
export function isolatedPoints(points: HistorySeries["points"]): number[] {
  return points.flatMap((p, i) => (p.stackable && !points[i - 1]?.stackable && !points[i + 1]?.stackable ? [i] : []));
}

function StackChart({ series, label, selectedKey }: { series: HistorySeries; label: string; selectedKey: string | null }) {
  const { ref, width } = useElementWidth<HTMLDivElement>();
  const height = width > 0 && width < 560 ? 170 : 190;
  const [active, setActive] = useState<number | null>(null);
  const [pinned, setPinned] = useState(false);
  const [announce, setAnnounce] = useState(false);
  const { keys, points } = series;
  const times = useMemo(() => points.map((p) => localDateToTime(p.date)), [points]);
  const single = points.length === 1;
  const t0 = times[0] ?? 0;
  const t1 = times[times.length - 1] ?? 1;
  const xDomain: [number, number] = single ? [t0 - 86_400_000 * 15, t0 + 86_400_000 * 15] : [t0, t1];
  const plot = { x0: MARGIN.left, x1: Math.max(MARGIN.left + 10, width - MARGIN.right), y0: MARGIN.top, y1: height - MARGIN.bottom };
  const x = linearScale(xDomain, [plot.x0, plot.x1]);
  const y = linearScale([0, 1], [plot.y1, plot.y0]);
  const bounds = useMemo(() => points.map((p) => (p.stackable ? stackBounds(p, keys) : null)), [points, keys]);
  const xTicks = single ? [t0] : timeTicks(t0, t1, tickCountForWidth(plot.x1 - plot.x0));
  const isolated = isolatedPoints(points);
  const barWidth = single ? 28 : 5;

  function indexAt(event: PointerEvent<HTMLDivElement>): number {
    const rect = event.currentTarget.getBoundingClientRect();
    const frac = (event.clientX - rect.left - plot.x0) / Math.max(1, plot.x1 - plot.x0);
    return nearestIndex(times, xDomain[0] + Math.max(0, Math.min(1, frac)) * (xDomain[1] - xDomain[0]));
  }
  function move(index: number | null, viaKeyboard: boolean) {
    setAnnounce(viaKeyboard);
    setActive(index === null ? null : Math.max(0, Math.min(points.length - 1, index)));
  }
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const current = active ?? (event.key === "ArrowLeft" ? points.length : -1);
    let next: number | null | undefined;
    if (event.key === "ArrowRight") next = current + 1;
    else if (event.key === "ArrowLeft") next = current - 1;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = points.length - 1;
    else if (event.key === "Escape") next = active === null ? undefined : null;
    if (next === undefined) return;
    event.preventDefault();
    setPinned(false);
    move(next, true);
  }

  const point = active !== null ? points[active] : null;
  const ordered = point ? [...keys].sort((a, b) => (a.key === selectedKey ? -1 : b.key === selectedKey ? 1 : 0)) : [];
  const readout = point
    ? point.stackable
      ? ordered.map((k) => ({ key: k.key, label: k.label, color: k.color, weight: formatWeight(point.weights[k.key] ?? 0, 1), value: k.key === selectedKey ? formatGbp(point.values[k.key] ?? "0", { decimals: 2 }) : null }))
      : []
    : [];
  const readoutText = point
    ? `${formatLocalDate(point.date)}. ${point.stackable ? readout.map((r) => `${r.label} ${r.value ? `${r.value}, ` : ""}${r.weight}`).join(". ") : "No complete valuation on this date."}`
    : "";
  const activeX = point ? x(localDateToTime(point.date)) : 0;

  return (
    <div ref={ref} className="relative min-w-0 select-none" style={{ height }}>
      {width > 0 && points.length ? (
        <>
          <svg width={width} height={height} aria-hidden="true" className="block">
            {[0, 0.5, 1].map((v) => (
              <g key={v}>
                <line x1={plot.x0} x2={plot.x1} y1={y(v)} y2={y(v)} stroke="var(--grid)" />
                <text x={plot.x0 - 6} y={y(v) + 4} textAnchor="end" fontSize={11} fill="var(--seg-ink)">
                  {formatWeight(v, 0)}
                </text>
              </g>
            ))}
            {keys.map((k, j) => (
              <path
                key={k.key}
                d={bandPath(
                  bounds.map((b, i) => (b ? { x: x(times[i]), y: y(b[j][1]) } : null)),
                  bounds.map((b, i) => (b ? { x: x(times[i]), y: y(b[j][0]) } : null))
                )}
                fill={cssVar(k.color)}
                stroke="var(--panel)"
                strokeWidth={0.65}
              />
            ))}
            {isolated.map((i) =>
              keys.map((k, j) => {
                const b = bounds[i]![j];
                return <rect key={`${i}-${k.key}`} x={x(times[i]) - barWidth / 2} width={barWidth} y={y(b[1])} height={Math.max(0, y(b[0]) - y(b[1]))} fill={cssVar(k.color)} stroke="var(--panel)" strokeWidth={0.65} />;
              })
            )}
            {xTicks.map((t, i) => (
              <text
                key={t}
                x={x(t)}
                y={height - 6}
                fontSize={11}
                fill="var(--seg-ink)"
                textAnchor={single ? "middle" : i === 0 ? "start" : i === xTicks.length - 1 ? "end" : "middle"}
              >
                {formatLocalDate(new Date(t).toISOString().slice(0, 10), single || t1 - t0 < 70 * 86_400_000 ? "day" : "tick")}
              </text>
            ))}
            {point ? <line x1={activeX} x2={activeX} y1={plot.y0} y2={plot.y1} stroke="#51645E" strokeDasharray="2 3" /> : null}
          </svg>
          <div
            role="group"
            aria-roledescription="chart"
            aria-label={`${label}. Use the left and right arrow keys to move by date, Home and End for the first and last dates.`}
            tabIndex={0}
            className="absolute inset-0 cursor-crosshair touch-pan-y rounded-md"
            onPointerMove={(event) => {
              if (event.pointerType === "touch" || pinned) return;
              move(indexAt(event), false);
            }}
            onPointerLeave={() => {
              if (!pinned) move(null, false);
            }}
            onPointerDown={(event) => {
              if (event.pointerType !== "touch") return;
              if (pinned) {
                setPinned(false);
                move(null, false);
              } else {
                setPinned(true);
                move(indexAt(event), false);
              }
            }}
            onKeyDown={onKeyDown}
            onBlur={() => {
              if (announce) move(null, false);
            }}
          />
          {point ? (
            <div
              className="pointer-events-none absolute top-1 z-10 w-max min-w-[190px] max-w-[min(300px,92%)] rounded-md border border-tooltip-line bg-tooltip-bed px-2.5 py-[7px] text-legend leading-[1.5] text-white shadow-readout"
              style={activeX > (plot.x0 + plot.x1) / 2 ? { right: Math.max(0, width - activeX + 10) } : { left: activeX + 10 }}
            >
              <p className="font-[650]">{formatLocalDate(point.date)}</p>
              {point.stackable ? (
                readout.map((r) => (
                  <p key={r.key} className={`flex items-baseline justify-between gap-3 ${r.value ? "font-[650]" : ""}`}>
                    <span className="flex min-w-0 items-baseline gap-1.5">
                      <i aria-hidden="true" className="swatch" style={{ background: cssVar(r.color) }} />
                      {r.label}
                    </span>
                    <span className="whitespace-nowrap tabular-nums">
                      {r.value ? `${r.value} · ` : ""}
                      {r.weight}
                    </span>
                  </p>
                ))
              ) : (
                <p className="text-heat-neg-2">No complete valuation on this date</p>
              )}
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

/**
 * Allocation over time (DESIGN_SPEC "Allocation over time"): a linear 0–100% stack over
 * actual dates, in the same ordered keys and colours as the map, with weights against each
 * date's portfolio value. Dates without a positive, completely valued denominator get no
 * stack; one date is one 100% bar. The crosshair names the selected category's pounds and
 * weight plus every other weight; a legend and "View figures" table carry the same facts.
 */
export function AllocationHistory({ overTime, error }: { overTime: DiversificationData["overTime"]; error: SectionError | null }) {
  const { map, slices, selection, dimension } = useDiversificationState();
  const series = useMemo(() => historySeries(overTime, map), [overTime, map]);
  const negative = hasNegativeValue(slices);
  const selectedTile = tileKeyForSelection(selection);
  const selectedKey = selectedTile === null ? null : series.keys.some((k) => k.key === selectedTile) ? selectedTile : null;
  const name = dimensionLabel(overTime.dimension ?? dimension).toLowerCase();
  const stackable = series.points.filter((p) => p.stackable);
  const first = stackable[0];
  const last = stackable[stackable.length - 1];
  const lead = series.keys[0];

  const figures: FigureTableData = {
    caption: `Share of portfolio value by ${name} and date`,
    rowHeader: "Date",
    columns: series.keys.map((k) => ({ key: k.key, label: k.label })),
    rows: series.points.map((p) => ({
      key: p.date,
      header: formatLocalDate(p.date),
      cells: series.keys.map((k) => (p.stackable ? formatWeight(p.weights[k.key] ?? 0, 1) : "—"))
    }))
  };

  const summary =
    first && last && lead
      ? first === last
        ? `On ${formatLocalDate(last.date)} ${lead.label} was ${formatWeight(last.weights[lead.key] ?? 0, 1)} of portfolio value.`
        : `${lead.label} went from ${formatWeight(first.weights[lead.key] ?? 0, 1)} on ${formatLocalDate(first.date)} to ${formatWeight(last.weights[lead.key] ?? 0, 1)} on ${formatLocalDate(last.date)}.`
      : undefined;

  return (
    <FigureFrame
      title="Allocation over time"
      subtitle={`Share of portfolio value by ${name}.`}
      question="Has the mix meaningfully shifted?"
      summary={summary}
      status={negative || stackable.length === 0 ? "empty" : "ready"}
      error={error}
      errorName="allocation over time"
      empty={
        negative
          ? "Negative cash or liabilities would make a 100% stack misleading. The breakdown lists each group with its signed value."
          : series.points.length
            ? "No date in this period has a positive, completely valued portfolio, so there is no mix to show."
            : "No allocation history in this period."
      }
      figures={figures}
      footer={
        <>
          Weights use each date’s portfolio value; today’s classification applies to every date.
          {series.skipped > 0 ? ` ${series.skipped} ${series.skipped === 1 ? "date has" : "dates have"} no complete valuation and no stack.` : ""}
        </>
      }
    >
      <StackChart series={series} label="Has the mix meaningfully shifted?" selectedKey={selectedKey} />
      <ChartLegend items={series.keys.map((k) => ({ key: k.key === OTHER_BUCKET ? "other" : k.key, label: k.label, color: k.color }))} />
    </FigureFrame>
  );
}
