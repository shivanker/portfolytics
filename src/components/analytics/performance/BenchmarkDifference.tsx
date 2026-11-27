import type { PerformanceData, SectionError } from "@/lib/analytics/types";
import { Panel, PanelHeader } from "@/components/analytics/shared/Panel";
import { InspectorButton } from "@/components/analytics/shared/Inspector";
import { EmptyState, SectionErrorState } from "@/components/analytics/shared/states";
import { comparisonFrom, shadowVerdict } from "@/components/analytics/overview/ShadowCard";
import { coverageMessage } from "@/components/analytics/performance/logic";
import { benchmarkShortName, formatGbp, formatLocalDate, formatPp, formatReturn, moneyTone, returnBasis, toneClass } from "@/lib/ui/format";

/**
 * The benchmark-difference card (DESIGN_SPEC "Portfolio vs shadow", below the chart): the
 * closing difference in pounds, both terminal values, and "ahead", "behind" or "level".
 */
export function BenchmarkDifference({ duel, error }: { duel: PerformanceData["benchmarkDuel"]; error: SectionError | null }) {
  const name = duel ? benchmarkShortName(duel.name) : null;
  const header = <PanelHeader title="Benchmark difference" subtitle={name ? `Closing value against ${name}.` : "Closing value against the benchmark."} />;
  if (error) {
    return (
      <Panel>
        {header}
        <SectionErrorState name="the benchmark difference" error={error} />
      </Panel>
    );
  }
  if (!duel) {
    return (
      <Panel>
        {header}
        <EmptyState>Choose a benchmark beside the shadow chart to compare closing values.</EmptyState>
      </Panel>
    );
  }
  if (duel.coverage.status === "UNAVAILABLE" || duel.shadowFinal === null || duel.aheadBy === null) {
    return (
      <Panel>
        {header}
        <EmptyState title={`No ${name} history for these dates`}>{coverageMessage(duel)}</EmptyState>
        <p className="text-sub mt-2">Portfolio {formatGbp(duel.actualFinal)} · the portfolio result is unchanged.</p>
      </Panel>
    );
  }
  const verdict = shadowVerdict(duel.aheadBy);
  const from = comparisonFrom(duel.coverage);
  return (
    <Panel>
      {header}
      <div className="flex items-center gap-2">
        <p className={`text-callout max-sm:text-[26px] ${toneClass(moneyTone(duel.aheadBy))}`}>{formatGbp(duel.aheadBy, { signed: true })}</p>
        <InspectorButton
          label="How the closing difference is measured"
          title={`${name} shadow · ${duel.symbol}`}
          align="right"
          rows={[
            { key: "actual", label: "Portfolio closing value", value: formatGbp(duel.actualFinal, { decimals: 2 }) },
            { key: "shadow", label: "Shadow closing value", value: formatGbp(duel.shadowFinal, { decimals: 2 }) },
            { key: "diff", label: "Difference", value: formatGbp(duel.aheadBy, { decimals: 2, signed: true }), strong: true },
            { key: "start", label: "Comparison starts", value: formatLocalDate(duel.coverage.coverageStart) },
            { key: "seed", label: "Opening seed", value: formatGbp(duel.openingSeed, { decimals: 2 }) },
            { key: "flows", label: "Net flows replayed", value: formatGbp(duel.matchedNetFlows, { decimals: 2, signed: true }) },
            { key: "mirr", label: `Portfolio IRR${from ? ` from ${formatLocalDate(from)}` : ""} · ${returnBasis(duel.matchedIrr)}`, value: formatReturn(duel.matchedIrr) },
            { key: "sirr", label: `Shadow IRR · ${returnBasis(duel.shadowIrr)}`, value: formatReturn(duel.shadowIrr) },
            { key: "gap", label: "Portfolio minus shadow", value: formatPp(duel.irrGap) }
          ]}
        >
          The same deposits and withdrawals, on the same dates, invested in {duel.symbol}, a GBP accumulating ETF proxy. No dividends, fees or spare cash
          are added to the shadow.
        </InspectorButton>
      </div>
      <p className="text-sub mt-0.5">
        Portfolio {formatGbp(duel.actualFinal)} · Shadow {formatGbp(duel.shadowFinal)}
      </p>
      {verdict ? (
        <p className="mt-1.5 text-compact text-muted">
          <strong className="font-[650] text-ink">
            {verdict} {name}
          </strong>{" "}
          on the same cash flows.
        </p>
      ) : null}
      {duel.coverage.status === "PARTIAL" && duel.coverage.coverageStart ? (
        <p className="mt-1 text-legend text-estimated">
          Compared from {formatLocalDate(duel.coverage.coverageStart)}, the first date {duel.symbol} can cover.
        </p>
      ) : null}
    </Panel>
  );
}
