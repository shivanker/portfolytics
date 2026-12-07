import type { AnalyticsFilters, PerformanceData, ReturnFigure } from "@/lib/analytics/types";
import { sectionError } from "@/components/analytics/shared/FigureFrame";
import { IrrLead, PineLead, type LeadRow } from "@/components/analytics/shared/IrrLead";
import { comparisonFrom } from "@/components/analytics/overview/ShadowCard";
import { InspectorButton } from "@/components/analytics/shared/Inspector";
import { SectionErrorState } from "@/components/analytics/shared/states";
import { ShadowChart } from "@/components/analytics/performance/ShadowChart";
import { benchmarkLiveOfView, liveOfView, provisionalEntries } from "@/components/analytics/shared/live";
import { benchmarkShortName, displaySign, formatDateRange, formatGbp, formatLocalDate, formatPp, formatReturn, returnBasis, returnReason } from "@/lib/ui/format";

/** The portfolio IRR the page leads with: the timing section's, else the duel's. */
export function portfolioIrr(data: PerformanceData): ReturnFigure | null {
  if (!sectionError(data.errors, "timing")) return data.timing.irr;
  if (sectionError(data.errors, "benchmarkDuel")) return null;
  return data.benchmarkDuel?.actualIrr ?? null;
}

/**
 * The lead's secondary rows (UX review item 1): "Shadow IRR" and "Portfolio minus shadow".
 * With partial benchmark coverage the hero keeps the full-period IRR, and the matched-window
 * portfolio IRR, the shadow IRR and their gap are grouped under "Comparison from <date>", so
 * the gap can be reproduced from the two rates beside it.
 */
export function leadComparison(data: PerformanceData): { title: string | null; rows: LeadRow[] } {
  const duel = data.benchmarkDuel;
  const unavailable = !duel || duel.coverage.status === "UNAVAILABLE" || sectionError(data.errors, "benchmarkDuel") !== null;
  const shadow = unavailable ? null : duel!.shadowIrr;
  const from = unavailable ? null : comparisonFrom(duel!.coverage);
  const rows: LeadRow[] = [
    {
      key: "shadow",
      label: "Shadow IRR",
      value: <span title={shadow?.value === null ? returnReason(shadow) : undefined}>{formatReturn(shadow)}</span>
    },
    { key: "gap", label: "Portfolio minus shadow", value: formatPp(unavailable ? null : duel!.irrGap) }
  ];
  if (!from) return { title: null, rows };
  const matched = duel!.matchedIrr;
  return {
    title: `Comparison from ${formatLocalDate(from)}`,
    rows: [{ key: "matched", label: "Portfolio IRR", value: <span title={matched?.value === null ? returnReason(matched) : undefined}>{formatReturn(matched)}</span> }, ...rows]
  };
}

/** @deprecated kept for callers of the first build; use leadComparison. */
export function leadRows(data: PerformanceData): LeadRow[] {
  return leadComparison(data).rows;
}

/**
 * The Performance lead (DESIGN_SPEC "Portfolio vs shadow"): the portfolio IRR in mint with
 * the shadow IRR and the signed difference in pp beneath, beside the shadow chart with the
 * benchmark picker.
 */
export function PerformanceLead({
  data,
  filters,
  accountNames
}: {
  data: PerformanceData;
  filters: Pick<AnalyticsFilters, "benchmarks" | "settings">;
  accountNames: Record<string, string>;
}) {
  const irr = portfolioIrr(data);
  const duel = data.benchmarkDuel;
  const window = irr?.window ?? null;
  const leadError = irr === null ? sectionError(data.errors, "timing") : null;
  const comparison = leadComparison(data);
  const from = duel && duel.coverage.status !== "UNAVAILABLE" ? comparisonFrom(duel.coverage) : null;
  // The shadow chart's last point is provisional while the view ends today with live prices (WP31):
  // the portfolio's line by the portfolio's live inputs, the shadow's by its benchmark's own.
  const lastPoint = duel?.points.at(-1);
  const provisional = provisionalEntries({
    date: lastPoint?.date === data.query.period.end ? lastPoint.date : null,
    portfolio: liveOfView(data.query),
    portfolioKeys: ["actual"],
    benchmark: duel && duel.coverage.status !== "UNAVAILABLE" ? benchmarkLiveOfView(duel.coverage, data.query) : null,
    benchmarkKeys: ["shadow"],
    benchmarkName: duel ? `${benchmarkShortName(duel.name)} shadow` : "Shadow"
  });
  return (
    <PineLead
      label="Return against the shadow portfolio"
      lead={
        leadError ? (
          <div className="border-r border-pine-grid pr-6 max-laptop:pr-3 max-[765px]:border-b max-[765px]:border-r-0 max-[765px]:pb-3 max-[765px]:pr-0">
            <SectionErrorState name="portfolio returns" error={leadError} surface="pine" />
          </div>
        ) : (
          <IrrLead
            figure={irr}
            rows={comparison.rows}
            rowsTitle={comparison.title}
            inspector={
              <InspectorButton
                label="How the IRR and the shadow IRR are measured"
                surface="pine"
                title="Money-weighted return (IRR)"
                rows={[
                  { key: "dates", label: "Dates", value: window ? formatDateRange(window.start, window.end) : "—" },
                  { key: "irr", label: `Portfolio IRR · ${returnBasis(irr)}`, value: formatReturn(irr), strong: true },
                  ...(duel
                    ? [
                        { key: "start", label: "Comparison starts", value: formatLocalDate(duel.coverage.coverageStart) },
                        { key: "seed", label: "Shadow opening seed", value: formatGbp(duel.openingSeed, { decimals: 2 }) },
                        { key: "flows", label: "Net flows replayed", value: formatGbp(duel.matchedNetFlows, { decimals: 2, signed: true }) },
                        ...(from
                          ? [{ key: "mirr", label: `Portfolio IRR from ${formatLocalDate(from)} · ${returnBasis(duel.matchedIrr)}`, value: formatReturn(duel.matchedIrr) }]
                          : []),
                        { key: "sirr", label: `Shadow IRR · ${returnBasis(duel.shadowIrr)}`, value: formatReturn(duel.shadowIrr) },
                        { key: "gap", label: "Portfolio minus shadow", value: formatPp(duel.irrGap) },
                        { key: "proxy", label: "Proxy", value: `${duel.symbol} · GBP accumulating ETF` }
                      ]
                    : [])
                ]}
              >
                <p>
                  The return earned by your invested pounds. It takes account of how much you paid in or took out and when.{" "}
                  {irr?.annualised ? "Shown as an annual rate." : "Shown for this period."}
                </p>
                <p className="mt-1.5">
                  What if the same pounds had gone into the index on the same dates? We replay your deposits and withdrawals and compare the closing
                  values.{duel && displaySign(duel.openingSeed, 2) !== 0 ? " Both start from your opening portfolio value." : ""}
                </p>
                {from ? (
                  <p className="mt-1.5">
                    The benchmark’s history starts later than this period, so the comparison runs from {formatLocalDate(from)}: the shadow is seeded with
                    your portfolio’s value on the previous close, and the portfolio IRR beside it is measured over the same dates. The headline IRR above
                    still covers the whole period.
                  </p>
                ) : null}
                <p className="mt-1.5">The value difference and the IRR difference can disagree for some cash-flow patterns; both are shown as measured.</p>
              </InspectorButton>
            }
          />
        )
      }
    >
      <ShadowChart
        duel={duel}
        flows={data.flows}
        filters={filters}
        selectedBenchmark={data.query.benchmark?.code ?? null}
        accountNames={accountNames}
        error={sectionError(data.errors, "benchmarkDuel")}
        provisional={provisional}
      />
    </PineLead>
  );
}
