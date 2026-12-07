"use client";

import { useId, useMemo } from "react";
import type { OverviewData, SectionError } from "@/lib/analytics/types";
import { SegmentedControl, useLocalParam } from "@/components/analytics/shared/SegmentedControl";
import { ChartLegend, TimeSeriesChart, type ChartDatum, type ChartMarker, type SeriesSpec } from "@/components/analytics/shared/TimeSeriesChart";
import { ViewFigures, type FigureTableData } from "@/components/analytics/shared/ViewFigures";
import { EmptyState, SectionErrorState } from "@/components/analytics/shared/states";
import { benchmarkShortName, formatGbp, formatLocalDate, formatRate } from "@/lib/ui/format";

export const GROWTH_MODES = ["value", "gain", "return"] as const;
export type GrowthMode = (typeof GROWTH_MODES)[number];

const MODE_OPTIONS = [
  { value: "value", label: "Value" },
  { value: "gain", label: "Gain" },
  { value: "return", label: "Return %" }
] as const;

type Growth = OverviewData["growth"];

/** Marker readout lines: one per account, day and direction (BUILD_NOTES ruling 18). */
export function flowMarkers(flows: Growth["flows"], accountNames: Record<string, string>): ChartMarker[] {
  return flows.map((f) => ({
    date: f.date,
    kind: f.kind === "DEPOSIT" ? "up" : "down",
    count: f.count,
    label: `${f.kind === "DEPOSIT" ? "Deposit" : "Withdrawal"} ${formatGbp(f.amountBase, { decimals: 2 })} · ${accountNames[f.accountId] ?? "Account"}`
  }));
}

/**
 * The "Cash flows" table in the growth figures (UX review item 4): every flow marker's actual
 * date, account, direction, signed GBP and the ledger entries behind it (BUILD_NOTES ruling 18).
 */
export function cashFlowTable(flows: Growth["flows"], accountNames: Record<string, string>): FigureTableData {
  const rows = [...flows].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (accountNames[a.accountId] ?? "").localeCompare(accountNames[b.accountId] ?? "") || a.kind.localeCompare(b.kind)));
  return {
    caption: "Cash flows",
    rowHeader: "Date",
    columns: [
      { key: "account", label: "Account", align: "left" },
      { key: "direction", label: "Direction", align: "left" },
      { key: "amount", label: "Amount (GBP)" },
      { key: "entries", label: "Entries" }
    ],
    rows: rows.map((f) => ({
      key: `${f.date}|${f.accountId}|${f.kind}`,
      header: formatLocalDate(f.date),
      cells: [
        accountNames[f.accountId] ?? "Account",
        f.kind === "DEPOSIT" ? "▲ Deposit" : "▽ Withdrawal",
        formatGbp(f.kind === "DEPOSIT" ? f.amountBase : `-${f.amountBase}`, { decimals: 2, signed: true }),
        String(f.count)
      ]
    }))
  };
}

/**
 * Portfolio growth (DESIGN_SPEC "Growth"): Value draws actual value solid and the reference
 * (net invested, or opening value plus net flows for a mid-history window) dashed and
 * stepped, with the gap shaded; Gain plots cumulative period gain from zero; Return % plots
 * the portfolio TWR and the benchmark proxy's own return, both rebased to 0%. Deposit and
 * withdrawal markers sit on their own rail below the plot, clustered at the rendered width,
 * and "View figures" lists every flow in a "Cash flows" table. The mode is a page-local URL
 * parameter.
 */
export function GrowthPanel({
  growth,
  midHistory,
  benchmark,
  accountNames,
  error,
  provisional,
  benchmarkProvisional
}: {
  growth: Growth;
  /** The window starts after inception: the reference is opening value + net flows. */
  midHistory: boolean;
  benchmark: { name: string; symbol: string } | null;
  accountNames: Record<string, string>;
  error: SectionError | null;
  /** Today's point when the portfolio's figures include live quotes or rates (WP31): drawn hollow, with its readout line. */
  provisional?: { date: string; label: string };
  /**
   * Today's point when the benchmark's own point includes its live quote or rates
   * (`BenchmarkCoverage.live`): it rings and labels the benchmark's return line, whatever the
   * portfolio's inputs.
   */
  benchmarkProvisional?: { date: string; label: string };
}) {
  const [mode, setMode] = useLocalParam<GrowthMode>("growth", "value", GROWTH_MODES);
  const titleId = useId();
  const referenceLabel = midHistory ? "Opening value + net flows" : "Net invested";
  const benchmarkLabel = benchmark ? `${benchmarkShortName(benchmark.name)} (${benchmark.symbol})` : "Benchmark";

  const data: ChartDatum[] = useMemo(
    () =>
      growth.points.map((p) => ({
        date: p.date,
        quality: p.quality,
        value: p.value,
        reference: p.reference,
        periodGain: p.periodGain,
        twrReturn: p.twrIndex === null ? null : p.twrIndex - 1,
        benchmarkReturn: p.benchmarkIndex === null ? null : p.benchmarkIndex - 1
      })),
    [growth.points]
  );
  const markers = useMemo(() => flowMarkers(growth.flows, accountNames), [growth.flows, accountNames]);
  const flowTable = useMemo(() => cashFlowTable(growth.flows, accountNames), [growth.flows, accountNames]);
  const hasBenchmarkPath = benchmark !== null && growth.points.some((p) => p.benchmarkIndex !== null);

  const series: SeriesSpec[] =
    mode === "value"
      ? [
          { key: "value", label: "Portfolio value", color: "mint" },
          { key: "reference", label: referenceLabel, color: "pine-benchmark", style: "dashed", curve: "stepAfter" }
        ]
      : mode === "gain"
        ? [{ key: "periodGain", label: "Investment gain", color: "mint" }]
        : [
            { key: "twrReturn", label: "Portfolio (time-weighted)", color: "mint" },
            ...(hasBenchmarkPath ? [{ key: "benchmarkReturn", label: benchmarkLabel, color: "pine-benchmark" as const, style: "dashed" as const }] : [])
          ];

  const figures: FigureTableData = useMemo(() => {
    const valueMode = mode !== "return";
    return {
      caption: "Portfolio growth by date",
      rowHeader: "Date",
      columns: valueMode
        ? [
            { key: "value", label: "Portfolio value" },
            { key: "reference", label: referenceLabel },
            { key: "gain", label: "Gain" }
          ]
        : [
            { key: "twr", label: "Portfolio return (TWR)" },
            { key: "bench", label: benchmarkLabel }
          ],
      rows: growth.points.map((p) => ({
        key: p.date,
        header: formatLocalDate(p.date),
        cells: valueMode
          ? [formatGbp(p.value, { decimals: 2 }), formatGbp(p.reference, { decimals: 2 }), formatGbp(p.periodGain, { decimals: 2, signed: true })]
          : [formatRate(p.twrIndex === null ? null : p.twrIndex - 1), formatRate(p.benchmarkIndex === null ? null : p.benchmarkIndex - 1)]
      }))
    };
  }, [growth.points, mode, referenceLabel, benchmarkLabel]);

  const summary =
    mode === "value"
      ? `Portfolio value against ${referenceLabel.toLowerCase()} by date, with deposit and withdrawal markers on a rail below the plot.`
      : mode === "gain"
        ? "Cumulative investment gain in pounds within the selected window."
        : `Cumulative time-weighted portfolio return against ${benchmarkLabel}, both from 0% at the start.`;

  return (
    <section aria-labelledby={titleId} className="min-w-0">
      <div className="mb-0.5 flex flex-wrap items-center justify-between gap-3 max-sm:gap-[7px]">
        <h2 id={titleId} className="text-[22px] font-[620] leading-[1.2] tracking-[-0.035em] max-sm:text-[18px]">
          Portfolio growth
        </h2>
        <SegmentedControl label="Growth chart mode" options={MODE_OPTIONS} value={mode} onChange={setMode} />
      </div>
      {error ? (
        <SectionErrorState name="portfolio growth" error={error} surface="pine" />
      ) : growth.points.length === 0 ? (
        <EmptyState surface="pine" title="No valuations in this window yet" className="mt-3">
          Add transactions to see your portfolio grow.
        </EmptyState>
      ) : (
        <>
          <p className="sr-only">{summary}</p>
          <TimeSeriesChart
            label={mode === "value" ? "When did my value rise, and was it funding or gain?" : mode === "gain" ? "How did my gain build up?" : "How did my investments perform against the benchmark?"}
            data={data}
            series={series}
            band={mode === "value" ? { upper: "value", lower: "reference", lowerStep: true } : undefined}
            markers={mode === "return" ? [] : markers}
            surface="pine"
            height={200}
            compactHeight={170}
            yFormat={mode === "return" ? "rate" : "money"}
            zeroBased={mode === "value"}
            includeZero={mode !== "value"}
            readoutRows={
              mode === "value"
                ? (d) => [{ key: "gap", label: "Gap", value: formatGbp(d.periodGain as number | null, { decimals: 2, signed: true }) }]
                : undefined
            }
            provisional={[
              ...(provisional ? [{ ...provisional, keys: ["value", "periodGain", "twrReturn"] }] : []),
              ...(benchmarkProvisional ? [{ ...benchmarkProvisional, keys: ["benchmarkReturn"] }] : [])
            ]}
          />
          <ChartLegend series={series} markers={mode === "return" ? undefined : "Deposits / withdrawals (rail below the chart)"} surface="pine" />
          {mode === "return" && !hasBenchmarkPath && benchmark ? (
            <p className="mt-1 text-legend text-pine-muted">No {benchmarkShortName(benchmark.name)} history for these dates; only the portfolio path is shown.</p>
          ) : null}
          <ViewFigures data={figures} more={[flowTable]} />
        </>
      )}
    </section>
  );
}
