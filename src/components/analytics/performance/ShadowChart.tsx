"use client";

import { useId, useMemo } from "react";
import type { AnalyticsFilters, PerformanceData, SectionError } from "@/lib/analytics/types";
import { BenchmarkPicker } from "@/components/analytics/shell/BenchmarkPicker";
import { ChartLegend, TimeSeriesChart, type ChartDatum, type ProvisionalPoint, type SeriesSpec } from "@/components/analytics/shared/TimeSeriesChart";
import { ViewFigures, type FigureTableData } from "@/components/analytics/shared/ViewFigures";
import { EmptyState, SectionErrorState } from "@/components/analytics/shared/states";
import { coverageMessage, flowsByObservation } from "@/components/analytics/performance/logic";
import { benchmarkShortName, formatGbp, formatLocalDate } from "@/lib/ui/format";

export function flowLine(f: PerformanceData["flows"][number], accountNames: Record<string, string>): string {
  return `${f.kind === "DEPOSIT" ? "Deposit" : "Withdrawal"} ${formatGbp(f.amountBase, { decimals: 2 })} · ${accountNames[f.accountId] ?? "Account"}${f.count > 1 ? ` (${f.count} entries)` : ""}`;
}

/**
 * Portfolio vs shadow (DESIGN_SPEC "Portfolio vs shadow"): actual value solid and the
 * cash-flow-matched shadow dashed on one linear GBP axis, the fill between them, flow
 * markers on the date rail, and a readout with both values, the signed gap and the flows.
 * A missing proxy hides only its path and gap; the portfolio path stays.
 */
export function ShadowChart({
  duel,
  flows,
  filters,
  selectedBenchmark,
  accountNames,
  error,
  provisional
}: {
  duel: PerformanceData["benchmarkDuel"];
  flows: PerformanceData["flows"];
  filters: Pick<AnalyticsFilters, "benchmarks" | "settings">;
  selectedBenchmark: string | null;
  accountNames: Record<string, string>;
  error: SectionError | null;
  /**
   * Today's point when it includes live quotes or rates (WP31): the portfolio's line (`actual`) by
   * the portfolio's live inputs, the shadow's (`shadow`) by its benchmark's own quote and rates.
   */
  provisional?: ProvisionalPoint | readonly ProvisionalPoint[];
}) {
  const titleId = useId();
  const picker = (
    <BenchmarkPicker benchmarks={filters.benchmarks} selected={selectedBenchmark} defaultCode={filters.settings.defaultBenchmarkCode} surface="pine" />
  );
  const unavailable = duel !== null && duel.coverage.status === "UNAVAILABLE";
  const name = duel ? benchmarkShortName(duel.name) : null;
  const shadowLabel = name ? `${name} shadow` : "Shadow";

  const data: ChartDatum[] = useMemo(
    () => (duel ? duel.points.map((p) => ({ date: p.date, quality: p.quality, actual: p.actual, shadow: unavailable ? null : p.shadow })) : []),
    [duel, unavailable]
  );
  const flowIndex = useMemo(() => flowsByObservation(duel ? duel.points.map((p) => p.date) : [], flows), [duel, flows]);
  const hasShadow = !unavailable && data.some((d) => typeof d.shadow === "number");

  const series: SeriesSpec[] = [
    { key: "actual", label: "Portfolio", color: "mint" },
    ...(hasShadow ? [{ key: "shadow", label: shadowLabel, color: "pine-benchmark" as const, style: "dashed" as const }] : [])
  ];

  const figures: FigureTableData | null = duel
    ? {
        caption: "Portfolio and shadow value by date",
        rowHeader: "Date",
        columns: [
          { key: "actual", label: "Portfolio" },
          { key: "shadow", label: shadowLabel },
          { key: "gap", label: "Gap" }
        ],
        rows: duel.points.map((p) => ({
          key: p.date,
          header: formatLocalDate(p.date),
          cells: [
            formatGbp(p.actual, { decimals: 2 }),
            unavailable ? "—" : formatGbp(p.shadow, { decimals: 2 }),
            unavailable || p.actual === null || p.shadow === null ? "—" : formatGbp(p.actual - p.shadow, { decimals: 2, signed: true })
          ]
        }))
      }
    : null;

  return (
    <section aria-labelledby={titleId} className="min-w-0">
      <div className="mb-[15px] flex flex-wrap items-start justify-between gap-3 max-sm:mb-3 max-sm:gap-[7px]">
        <div className="min-w-0">
          <h2 id={titleId} className="text-[22px] font-[620] leading-[1.2] tracking-[-0.035em] max-sm:text-[18px]">
            Portfolio vs shadow
          </h2>
          <p className="mt-1 text-[13px] text-pine-muted">
            Your deposits and withdrawals, invested in {name ?? "the benchmark"} on the same dates.
          </p>
        </div>
        {picker}
      </div>
      {error ? (
        <SectionErrorState name="the shadow comparison" error={error} surface="pine" />
      ) : duel === null ? (
        <EmptyState surface="pine" title="No benchmark selected">
          Choose a benchmark to replay your cash flows into an index.
        </EmptyState>
      ) : duel.points.length === 0 ? (
        <EmptyState surface="pine" title="No valuations in this window yet">
          Add transactions to see your portfolio against the benchmark.
        </EmptyState>
      ) : (
        <>
          <p className="sr-only">
            {hasShadow
              ? `Portfolio value against the ${shadowLabel} by date, both on the same pound axis. The readout lists deposits and withdrawals since the previous point.`
              : "Portfolio value by date; the shadow cannot be drawn for these dates."}
          </p>
          <TimeSeriesChart
            label="Did my decisions beat putting every pound into the benchmark?"
            data={data}
            series={series}
            band={hasShadow ? { upper: "actual", lower: "shadow" } : undefined}
            surface="pine"
            height={200}
            compactHeight={170}
            zeroBased
            provisional={provisional}
            readoutRows={(d, index) => {
              const dayFlows = flowIndex.get(index) ?? [];
              return [
                ...(hasShadow
                  ? [
                      {
                        key: "gap",
                        label: "Gap",
                        value:
                          typeof d.actual === "number" && typeof d.shadow === "number" ? formatGbp(d.actual - d.shadow, { decimals: 2, signed: true }) : "—"
                      }
                    ]
                  : []),
                ...dayFlows.slice(0, 4).map((f, i) => ({
                  key: `flow-${i}`,
                  label: flowLine(f, accountNames),
                  value: "",
                  glyph: (
                    <span aria-hidden="true" className="text-pine-benchmark">
                      {f.kind === "DEPOSIT" ? "▲" : "▽"}
                    </span>
                  )
                })),
                ...(dayFlows.length > 4 ? [{ key: "flow-more", label: `${dayFlows.length - 4} more flows since the previous point`, value: "" }] : [])
              ];
            }}
          />
          <ChartLegend series={series} surface="pine" />
          {unavailable ? (
            <p className="mt-1 text-legend text-pine-muted" role="note">
              No {name} history for these dates: {coverageMessage(duel)}
            </p>
          ) : duel.coverage.status === "PARTIAL" && duel.coverage.coverageStart ? (
            <p className="mt-1 text-legend text-pine-benchmark" role="note">
              The shadow starts on {formatLocalDate(duel.coverage.coverageStart)}, the first date {duel.symbol} can cover.
            </p>
          ) : null}
          {duel.coverage.clampedWithdrawals > 0 ? (
            <p className="mt-1 text-legend text-pine-muted">
              {duel.coverage.clampedWithdrawals} withdrawal{duel.coverage.clampedWithdrawals === 1 ? " was" : "s were"} larger than the shadow’s value
              and sold it in full.
            </p>
          ) : null}
          {figures ? <ViewFigures data={figures} /> : null}
        </>
      )}
    </section>
  );
}
