"use client";

import { useMemo } from "react";
import type { PerformanceData } from "@/lib/analytics/types";
import { SegmentedControl, useLocalParam } from "@/components/analytics/shared/SegmentedControl";
import { ChartLegend, TimeSeriesChart, type ChartDatum, type SeriesSpec } from "@/components/analytics/shared/TimeSeriesChart";
import { ViewFigures, type FigureTableData } from "@/components/analytics/shared/ViewFigures";
import { EmptyState } from "@/components/analytics/shared/states";
import { formatDateRange, formatLocalDate, formatRate } from "@/lib/ui/format";

export const HISTORY_MODES = ["rolling", "inception"] as const;
export type HistoryMode = (typeof HISTORY_MODES)[number];

const MODE_OPTIONS = [
  { value: "rolling", label: "Rolling 12M" },
  { value: "inception", label: "Since inception" }
] as const;

type Point = PerformanceData["rollingIrr"][number];

/**
 * Chart data for the since-inception view: observations before the first anniversary are
 * period returns, later ones annual rates. They go in separate keys so the line breaks at the
 * basis transition and the two bases are never joined.
 */
export function inceptionSeries(points: readonly Point[]): ChartDatum[] {
  return points.map((p) => ({
    date: p.date,
    periodReturn: p.sinceInception !== null && !p.sinceInceptionAnnualised ? p.sinceInception : null,
    annualRate: p.sinceInception !== null && p.sinceInceptionAnnualised ? p.sinceInception : null
  }));
}

export function rollingSeries(points: readonly Point[]): ChartDatum[] {
  return points.map((p) => ({ date: p.date, irr12m: p.irr12m }));
}

/** The control for the panel header (the mode is a page-local URL parameter). */
export function useHistoryMode() {
  return useLocalParam<HistoryMode>("history", "rolling", HISTORY_MODES);
}

export function HistoryModeControl() {
  const [mode, setMode] = useHistoryMode();
  return <SegmentedControl label="Return history series" options={MODE_OPTIONS} value={mode} onChange={setMode} />;
}

/**
 * Return history (DESIGN_SPEC "Return history"): one IRR line at a time. Rolling 12 months at
 * each month end and the closing date stays blank until a full preceding year exists.
 * Since inception uses the whole ledger up to each point; the pre-anniversary period-return
 * segment is dashed and the line breaks at the basis transition, which is marked.
 */
export function ReturnHistoryChart({ points, meta }: { points: PerformanceData["rollingIrr"]; meta: PerformanceData["rollingIrrMeta"] }) {
  const [mode] = useHistoryMode();
  const byDate = useMemo(() => new Map(points.map((p) => [p.date, p])), [points]);
  const data = useMemo(() => (mode === "rolling" ? rollingSeries(points) : inceptionSeries(points)), [mode, points]);
  const hasRolling = points.some((p) => p.irr12m !== null);
  const hasPeriod = data.some((d) => typeof d.periodReturn === "number");
  const hasAnnual = data.some((d) => typeof d.annualRate === "number");
  const hasInception = hasPeriod || hasAnnual;

  const series: SeriesSpec[] =
    mode === "rolling"
      ? [{ key: "irr12m", label: "Rolling 12-month IRR", color: "actual" }]
      : [
          ...(hasPeriod ? [{ key: "periodReturn", label: "Since inception · period return", color: "actual" as const, style: "dashed" as const, hideInReadout: true }] : []),
          ...(hasAnnual ? [{ key: "annualRate", label: "Since inception IRR · annualised", color: "actual" as const, hideInReadout: true }] : [])
        ];

  const transition = meta.basisTransitionDate;
  const showTransition = mode === "inception" && hasPeriod && hasAnnual && transition !== null;

  const figures: FigureTableData = {
    caption: mode === "rolling" ? "Rolling 12-month IRR by month end" : "Since-inception IRR by month end",
    rowHeader: "Date",
    columns:
      mode === "rolling"
        ? [
            { key: "window", label: "Window measured" },
            { key: "irr", label: "IRR · annualised" }
          ]
        : [
            { key: "window", label: "Window measured" },
            { key: "basis", label: "Basis" },
            { key: "irr", label: "IRR" }
          ],
    rows: points.map((p) => ({
      key: p.date,
      header: formatLocalDate(p.date),
      cells:
        mode === "rolling"
          ? [p.windowStart ? formatDateRange(p.windowStart, p.date) : "Needs a full year", formatRate(p.irr12m)]
          : [
              meta.inception ? formatDateRange(meta.inception, p.date) : "—",
              p.sinceInception === null ? "—" : p.sinceInceptionAnnualised ? "annualised" : "period return",
              formatRate(p.sinceInception)
            ]
    }))
  };

  if (points.length === 0) return <EmptyState>No month ends in this window yet.</EmptyState>;
  if (mode === "rolling" && !hasRolling) {
    return (
      <>
        <EmptyState title="Not a full year yet">
          A rolling 12-month IRR needs a full preceding year of history.
          {meta.basisTransitionDate ? ` The first one is on ${formatLocalDate(meta.basisTransitionDate)}.` : ""} Switch to Since inception to see the
          return so far.
        </EmptyState>
        <ViewFigures data={figures} />
      </>
    );
  }
  if (mode === "inception" && !hasInception) return <EmptyState>Not enough history to establish a return since inception.</EmptyState>;

  return (
    <>
      <p className="sr-only">
        {mode === "rolling"
          ? "Money-weighted return over the 12 months ending at each month end, annualised."
          : "Money-weighted return from inception to each month end; period returns before the first anniversary, annual rates after it."}
      </p>
      <TimeSeriesChart
        label="Has my money-weighted result persisted?"
        data={data}
        series={series}
        height={168}
        compactHeight={160}
        yFormat="rate"
        includeZero
        annotations={showTransition ? [{ date: transition!, label: "Annualised from here" }] : []}
        readoutRows={(d) => {
          const p = byDate.get(d.date);
          if (!p) return [];
          const window = mode === "rolling" ? (p.windowStart ? formatDateRange(p.windowStart, p.date) : "Needs a full year") : meta.inception ? formatDateRange(meta.inception, p.date) : "—";
          return [
            ...(mode === "inception" ? [{ key: "irr", label: "Since inception IRR", value: formatRate(p.sinceInception) }] : []),
            { key: "window", label: "Window", value: window },
            ...(mode === "inception" && p.sinceInception !== null ? [{ key: "basis", label: "Basis", value: p.sinceInceptionAnnualised ? "annualised" : "period return" }] : [])
          ];
        }}
      />
      <ChartLegend series={series} />
      {showTransition ? (
        <p className="mt-1 text-legend text-muted">
          Before {formatLocalDate(transition)} (the first anniversary) the figure is a period return; from then it is an annual rate.
        </p>
      ) : null}
      <ViewFigures data={figures} />
    </>
  );
}
