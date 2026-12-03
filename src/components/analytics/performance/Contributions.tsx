"use client";

import { useMemo } from "react";
import type { ContributionBucket, PerformanceData, SectionError } from "@/lib/analytics/types";
import { Panel, PanelHeader } from "@/components/analytics/shared/Panel";
import { SegmentedControl, useLocalParam } from "@/components/analytics/shared/SegmentedControl";
import { ViewFigures, type FigureTableData } from "@/components/analytics/shared/ViewFigures";
import { EmptyState, SectionErrorState } from "@/components/analytics/shared/states";
import { formatAxisValue, linearScale } from "@/components/analytics/shared/chart-utils";
import { BucketChart, ValueGrid } from "@/components/analytics/performance/BucketChart";
import { bucketLabel, contributionDomain, labelIndexes } from "@/components/analytics/performance/logic";
import { deduction } from "@/components/analytics/performance/PeriodTable";
import { formatDateRange, formatGbp, ownTransfersNote, plural, toChartNumber } from "@/lib/ui/format";

export const FLOW_GRANULARITIES = ["year", "month"] as const;
type Granularity = (typeof FLOW_GRANULARITIES)[number];

const OPTIONS = [
  { value: "year", label: "Year" },
  { value: "month", label: "Month" }
] as const;

const HEIGHT = 175;

/** Readout and table text for one bucket. */
export function bucketSummary(b: ContributionBucket): string {
  return `${formatDateRange(b.start, b.end)}${b.partial ? " (partial)" : ""}: deposits ${formatGbp(b.deposits, { decimals: 2 })}, withdrawals ${deduction(b.withdrawals, 2)}, net ${formatGbp(b.net, { decimals: 2, signed: true })}, ${plural(b.flowCount, "entry", "entries")}`;
}

/**
 * Contributions (DESIGN_SPEC "Contributions"): gross deposits above zero and withdrawals below
 * it in the same bucket, so offsetting flows stay visible. Year or month buckets; the default
 * comes from the DTO (yearly for long windows, monthly for a year or less). Flow totals do not
 * depend on prices, so they survive valuation errors.
 */
export function Contributions({ contributions, baseCurrency, error }: { contributions: PerformanceData["contributions"]; baseCurrency: string; error: SectionError | null }) {
  const fallback: Granularity = contributions.defaultGranularity === "YEAR" ? "year" : "month";
  const [granularity, setGranularity] = useLocalParam<Granularity>("flows", fallback, FLOW_GRANULARITIES);
  const buckets = granularity === "year" ? contributions.yearly : contributions.monthly;
  const g = granularity === "year" ? "YEAR" : "MONTH";
  const domain = useMemo(() => contributionDomain(buckets), [buckets]);
  const labels = domain.ticks.map((t) => formatAxisValue(t, "money"));
  const yAxisWidth = Math.max(40, Math.max(...labels.map((l) => l.length)) * 6.4 + 12);
  const hasWithdrawals = buckets.some((b) => toChartNumber(b.withdrawals) !== 0);
  const allZero = buckets.every((b) => toChartNumber(b.deposits) === 0 && toChartNumber(b.withdrawals) === 0);

  const figures: FigureTableData = {
    caption: `Deposits and withdrawals by ${granularity}`,
    rowHeader: granularity === "year" ? "Year" : "Month",
    columns: [
      { key: "dates", label: "Dates" },
      { key: "dep", label: "Deposits" },
      { key: "wd", label: "Withdrawals" },
      { key: "net", label: "Net" },
      { key: "n", label: "Entries" }
    ],
    rows: [...buckets].reverse().map((b) => ({
      key: b.period,
      header: `${bucketLabel(b, g)}${b.partial ? " · partial" : ""}`,
      cells: [
        formatDateRange(b.start, b.end),
        formatGbp(b.deposits, { decimals: 2 }),
        deduction(b.withdrawals, 2),
        formatGbp(b.net, { decimals: 2, signed: true }),
        String(b.flowCount)
      ]
    }))
  };

  return (
    <Panel aria-labelledby="perf-contributions-title">
      <PanelHeader
        title="Contributions"
        titleId="perf-contributions-title"
        subtitle={`Cash paid in and taken out.${ownTransfersNote(contributions.ownTransfers, baseCurrency)}`}
        actions={error || buckets.length === 0 ? undefined : <SegmentedControl label="Contribution buckets" options={OPTIONS} value={granularity} onChange={setGranularity} />}
      />
      {error ? (
        <SectionErrorState name="contributions" error={error} />
      ) : buckets.length === 0 ? (
        <EmptyState>No deposits or withdrawals in this window.</EmptyState>
      ) : (
        <div role="group" aria-label="When did I add or take out capital?">
          <p className="sr-only">Gross deposits above zero and withdrawals below zero for each {granularity}, in pounds.</p>
          {allZero ? <p className="text-meta mb-2">No deposits or withdrawals in this window: every bucket is £0.</p> : null}
          {allZero ? null : <BucketChart
            count={buckets.length}
            label="When did I add or take out capital?"
            height={HEIGHT}
            yAxisWidth={yAxisWidth}
            readoutText={(i) => bucketSummary(buckets[i])}
            readout={(i) => {
              const b = buckets[i];
              return {
                title: `${formatDateRange(b.start, b.end)}${b.partial ? " · partial" : ""}`,
                rows: [
                  { key: "dep", label: "Deposits", value: formatGbp(b.deposits, { decimals: 2 }), glyph: <span aria-hidden="true" className="swatch" style={{ background: "var(--gain-bar)" }} /> },
                  { key: "wd", label: "Withdrawals", value: deduction(b.withdrawals, 2), glyph: <span aria-hidden="true" className="swatch" style={{ background: "var(--loss-bar)" }} /> },
                  { key: "net", label: "Net", value: formatGbp(b.net, { decimals: 2, signed: true }) },
                  { key: "n", label: "Entries", value: String(b.flowCount) }
                ]
              };
            }}
            renderSvg={({ plot, bands, active, width }) => {
              const scale = linearScale(domain.domain, [plot.y1, plot.y0]);
              const zero = scale(0);
              const shown = labelIndexes(buckets.length, width < 420 ? 4 : granularity === "year" ? 12 : 6);
              return (
                <>
                  <ValueGrid ticks={domain.ticks} scale={scale} plot={plot} format={(v) => formatAxisValue(v, "money")} />
                  {buckets.map((b, i) => {
                    const band = bands[i];
                    const dep = toChartNumber(b.deposits) ?? 0;
                    const wd = Math.abs(toChartNumber(b.withdrawals) ?? 0);
                    return (
                      <g key={b.period}>
                        {active === i ? (
                          <rect x={band.center - (band.width / 2) * 1.6} y={plot.y0} width={band.width * 1.6} height={plot.y1 - plot.y0} fill="var(--rail)" opacity={0.75} />
                        ) : null}
                        {dep > 0 ? <rect x={band.x} y={scale(dep)} width={band.width} height={Math.max(0.5, zero - scale(dep))} rx={band.width > 6 ? 1.5 : 0} fill="var(--gain-bar)" /> : null}
                        {wd > 0 ? <rect x={band.x} y={zero} width={band.width} height={Math.max(0.5, scale(-wd) - zero)} fill="var(--loss-bar)" /> : null}
                        {shown.has(i) ? (
                          <text
                            x={band.center}
                            y={plot.y1 + 22}
                            textAnchor={granularity === "month" && i === 0 ? "start" : granularity === "month" && i === buckets.length - 1 ? "end" : "middle"}
                            fill="var(--seg-ink)"
                            fontSize={11}
                          >
                            {bucketLabel(b, g)}
                          </text>
                        ) : null}
                      </g>
                    );
                  })}
                </>
              );
            }}
          />}
          <ViewFigures data={figures} />
          <ul className="m-0 mt-[3px] flex list-none flex-wrap items-center gap-x-[17px] gap-y-1.5 p-0 text-legend text-muted">
            <li className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="swatch" style={{ background: "var(--gain-bar)" }} />
              Deposits · above zero
            </li>
            <li className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="swatch" style={{ background: "var(--loss-bar)" }} />
              Withdrawals · below zero{hasWithdrawals ? "" : " (none)"}
            </li>
          </ul>
        </div>
      )}
    </Panel>
  );
}
