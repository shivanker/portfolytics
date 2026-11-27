"use client";

import { useMemo } from "react";
import type { PerformanceData, SectionError } from "@/lib/analytics/types";
import { Panel, PanelHeader } from "@/components/analytics/shared/Panel";
import { InspectorButton } from "@/components/analytics/shared/Inspector";
import { ChartLegend, TimeSeriesChart, type ChartDatum, type SeriesSpec } from "@/components/analytics/shared/TimeSeriesChart";
import { ViewFigures, type FigureTableData } from "@/components/analytics/shared/ViewFigures";
import { EmptyState, SectionErrorState } from "@/components/analytics/shared/states";
import { formatCount, formatLocalDate, formatRate, rateTone, toneClass } from "@/lib/ui/format";

type DrawdownData = PerformanceData["drawdown"];

const SERIES: SeriesSpec[] = [{ key: "drawdown", label: "Below previous peak", color: "loss-bar" }];

/** "713 days", "Ongoing" (not recovered inside the window) or "—" (no drawdown). */
export function recoveryText(max: DrawdownData["max"]): string {
  if (!max) return "—";
  if (max.recovered === null || max.daysToRecover === null) return "Ongoing";
  return `${formatCount(max.daysToRecover)} ${max.daysToRecover === 1 ? "day" : "days"}`;
}

/**
 * Drawdown (DESIGN_SPEC "Drawdown"): the underwater area of a flow-neutral wealth index on a
 * linear ≤0% axis, with the maximum drawdown and peak-to-recovery days above the plot.
 * "Ongoing" when recovery falls outside the window; a flat series states there was no fall.
 */
export function Drawdown({ drawdown, error }: { drawdown: DrawdownData; error: SectionError | null }) {
  const data: ChartDatum[] = useMemo(
    () => drawdown.series.map((p) => ({ date: p.date, quality: p.quality, drawdown: p.drawdown, zero: 0, peakDate: p.peakDate })),
    [drawdown.series]
  );
  const max = drawdown.max;
  const figures: FigureTableData = {
    caption: "Drawdown by date",
    rowHeader: "Date",
    columns: [
      { key: "dd", label: "Below peak" },
      { key: "peak", label: "Previous peak" }
    ],
    rows: drawdown.series.map((p) => ({ key: p.date, header: formatLocalDate(p.date), cells: [formatRate(p.drawdown), formatLocalDate(p.peakDate)] }))
  };

  return (
    <Panel aria-labelledby="perf-drawdown-title">
      <PanelHeader title="Drawdown" titleId="perf-drawdown-title" subtitle="Distance below the previous high, with external flows removed." />
      {error ? (
        <SectionErrorState name="drawdown" error={error} />
      ) : drawdown.series.length === 0 ? (
        <EmptyState>No valuations in this window yet.</EmptyState>
      ) : (
        <div role="group" aria-label="How far did performance fall below a previous high, and how long was recovery?">
          <dl className="m-0 mb-2.5 mt-2 flex flex-wrap gap-x-7 gap-y-3.5">
            <div>
              <dt className="text-meta">Maximum drawdown</dt>
              <dd className={`m-0 text-[23px] font-[600] leading-[1.25] tracking-[-0.04em] ${toneClass(rateTone(max?.depth ?? null))}`}>
                {max ? formatRate(max.depth) : "None"}
              </dd>
            </div>
            <div>
              <dt className="text-meta">Peak to recovery</dt>
              <dd className="m-0 text-[23px] font-[600] leading-[1.25] tracking-[-0.04em]">{recoveryText(max)}</dd>
            </div>
            {max ? (
              <div className="self-end pb-1">
                <InspectorButton
                  label="Maximum drawdown detail"
                  title="Maximum drawdown"
                  rows={[
                    { key: "depth", label: "Depth", value: formatRate(max.depth), strong: true },
                    { key: "peak", label: "Peak", value: formatLocalDate(max.peak) },
                    { key: "trough", label: "Trough", value: formatLocalDate(max.trough) },
                    { key: "rec", label: "Regained the peak", value: max.recovered ? formatLocalDate(max.recovered) : "Not yet (ongoing)" },
                    { key: "days", label: "Peak to recovery", value: recoveryText(max) },
                    ...(drawdown.current !== null ? [{ key: "now", label: "Below peak at the closing date", value: formatRate(drawdown.current) }] : [])
                  ]}
                >
                  Measured on a daily time-weighted wealth index, so deposits and withdrawals do not create or hide a fall. The peak starts at the opening
                  value of the window.
                </InspectorButton>
              </div>
            ) : null}
          </dl>
          {!max ? <p className="text-meta mb-2">No fall below a previous high in this window.</p> : null}
          <p className="sr-only">
            {max
              ? `Maximum drawdown ${formatRate(max.depth)} from ${formatLocalDate(max.peak)} to ${formatLocalDate(max.trough)}; ${max.recovered ? `recovered on ${formatLocalDate(max.recovered)}` : "not yet recovered"}.`
              : "No drawdown in this window."}
          </p>
          <TimeSeriesChart
            label="How far did performance fall below a previous high?"
            data={data}
            series={SERIES}
            band={{ upper: "zero", lower: "drawdown", color: "heat-neg-1" }}
            height={150}
            compactHeight={150}
            yFormat="rate"
            yDomain={[Math.min(-0.05, ...drawdown.series.map((p) => p.drawdown ?? 0)), 0]}
            readoutRows={(d) => [{ key: "peak", label: "Previous peak", value: formatLocalDate(d.peakDate as string) }]}
          />
          <ChartLegend series={SERIES} />
          <ViewFigures data={figures} />
        </div>
      )}
    </Panel>
  );
}
