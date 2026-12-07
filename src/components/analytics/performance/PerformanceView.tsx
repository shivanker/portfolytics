import type { AnalyticsFilters, PerformanceData, TrustSummary } from "@/lib/analytics/types";
import { sectionError } from "@/components/analytics/shared/FigureFrame";
import { EvidenceStrip } from "@/components/analytics/shared/EvidenceStrip";
import { Panel, PanelHeader } from "@/components/analytics/shared/Panel";
import { TimingCallout } from "@/components/analytics/shared/TimingCallout";
import { UpdatingNotice } from "@/components/analytics/shared/ValuationStates";
import { ViewFigures, type FigureTableData } from "@/components/analytics/shared/ViewFigures";
import { EmptyState, SectionErrorState } from "@/components/analytics/shared/states";
import { PerformanceSelectionProvider } from "@/components/analytics/performance/selection";
import { PerformanceLead, portfolioIrr } from "@/components/analytics/performance/PerformanceLead";
import { BenchmarkDifference } from "@/components/analytics/performance/BenchmarkDifference";
import { CalendarYearsChart, YearLegend } from "@/components/analytics/performance/CalendarYears";
import { yearBasis } from "@/components/analytics/performance/logic";
import { HistoryModeControl, ReturnHistoryChart } from "@/components/analytics/performance/ReturnHistory";
import { MonthlyHeatmap } from "@/components/analytics/performance/MonthlyHeatmap";
import { PeriodTable } from "@/components/analytics/performance/PeriodTable";
import { Contributions } from "@/components/analytics/performance/Contributions";
import { Drawdown } from "@/components/analytics/performance/Drawdown";
import { ReturnSources } from "@/components/analytics/performance/ReturnSources";
import { DecisionMap } from "@/components/analytics/performance/DecisionMap";
import { ByAccount } from "@/components/analytics/performance/ByAccount";
import { liveOfView } from "@/components/analytics/shared/live";
import { benchmarkShortName, formatDateRange, formatReturn } from "@/lib/ui/format";

/** Anchors for the in-page links (DESIGN_SPEC "Performance"). */
export const PERFORMANCE_ANCHORS = [
  { id: "calendar", label: "Calendar returns" },
  { id: "history", label: "Return history" },
  { id: "periods", label: "Period detail" },
  { id: "sources", label: "Sources of return" }
] as const;

export function JumpLinks() {
  return (
    <nav aria-label="On this page" className="-mt-[3px] mb-[17px] flex flex-wrap gap-x-4 gap-y-[5px] text-[12px] text-muted max-sm:mb-3 max-sm:gap-x-3.5 max-sm:gap-y-[7px]">
      {PERFORMANCE_ANCHORS.map((a) => (
        <a key={a.id} href={`#${a.id}`} className="underline decoration-line underline-offset-[3px] hover:text-ink">
          {a.label}
        </a>
      ))}
    </nav>
  );
}

const ROW_5050 = "my-4 grid grid-cols-2 gap-4 max-laptop:grid-cols-1 max-sm:my-3 max-sm:gap-3";
const FULL = "my-4 max-sm:my-3";

function yearFigures(years: PerformanceData["calendarYears"], benchmarkName: string | null): FigureTableData {
  return {
    caption: "Returns by calendar year",
    rowHeader: "Year",
    columns: [
      { key: "dates", label: "Dates" },
      { key: "basis", label: "Basis", align: "left" },
      { key: "irr", label: "IRR" },
      { key: "twr", label: "TWR" },
      ...(benchmarkName ? [{ key: "shadow", label: `${benchmarkName} shadow IRR` }] : [])
    ],
    rows: years.map((y) => ({
      key: String(y.year),
      header: `${y.year}${y.partial ? " · partial" : ""}`,
      cells: [formatDateRange(y.start, y.end), yearBasis(y), formatReturn(y.irr), formatReturn(y.twr), ...(benchmarkName ? [formatReturn(y.benchmarkShadowIrr)] : [])]
    }))
  };
}

/**
 * The Performance page's sections in design order (DESIGN_SPEC "Performance" and "Layout by
 * available width"): in-page links; pine lead with IRR and the shadow chart; timing beside the
 * benchmark difference; calendar years beside return history; the monthly heatmap; the period
 * table; contributions beside drawdown; sources of return; the decision map beside accounts;
 * the evidence strip. Paired panels stack below 900px. Every section reads its own entry in
 * `errors`, so one failure never blanks the page.
 */
export function PerformanceView({
  data,
  filters,
  trust,
  trustError,
  accountNames,
  linkQuery
}: {
  data: PerformanceData;
  filters: AnalyticsFilters;
  trust: TrustSummary | null;
  trustError: string | null;
  accountNames: Record<string, string>;
  linkQuery: string;
}) {
  const errors = data.errors;
  const duel = data.benchmarkDuel;
  const benchmarkName = duel ? benchmarkShortName(duel.name) : data.query.benchmark ? benchmarkShortName(data.query.benchmark.name) : null;
  const timingError = sectionError(errors, "timing");
  const yearsError = sectionError(errors, "calendarYears");
  const historyError = sectionError(errors, "rollingIrr");
  const showShadowShapes = data.calendarYears.some((y) => y.benchmarkShadowIrr?.value != null);
  const irr = portfolioIrr(data);
  const live = liveOfView(data.query);

  return (
    <PerformanceSelectionProvider rows={data.periodTable}>
      {trust ? <UpdatingNotice valuation={trust.valuation} /> : null}
      <JumpLinks />
      <PerformanceLead data={data} filters={filters} accountNames={accountNames} />

      <div className={ROW_5050}>
        {timingError ? (
          <Panel variant="wash">
            <PanelHeader title="Timing effect" subtitle="Money-weighted minus time-weighted return." />
            <SectionErrorState name="the timing effect" error={timingError} />
          </Panel>
        ) : (
          <TimingCallout
            effect={data.timing.irr.value === null || data.timing.twr.value === null ? null : data.timing.effect}
            irr={data.timing.irr}
            twr={data.timing.twr}
            comparable={data.timing.comparable}
          />
        )}
        <BenchmarkDifference duel={duel} error={sectionError(errors, "benchmarkDuel")} />
      </div>

      <div className={ROW_5050}>
        <Panel id="calendar" aria-labelledby="perf-years-title" className="scroll-mt-4">
          <PanelHeader title="IRR by calendar year" titleId="perf-years-title" subtitle="Partial years (*) cover the dates available." />
          {yearsError ? (
            <SectionErrorState name="calendar-year returns" error={yearsError} />
          ) : data.calendarYears.length === 0 ? (
            <EmptyState>No calendar years in this window yet.</EmptyState>
          ) : (
            <div role="group" aria-label="Which years worked for me?">
              <p className="sr-only">
                Money-weighted return for each calendar year as bars, with the time-weighted return as circles
                {showShadowShapes ? ` and the ${benchmarkName} shadow IRR as diamonds` : ""}. Select a year to open it in the period detail.
              </p>
              <YearLegend benchmarkName={showShadowShapes ? benchmarkName : null} years={data.calendarYears} />
              <CalendarYearsChart years={data.calendarYears} benchmarkName={benchmarkName} />
              <ViewFigures data={yearFigures(data.calendarYears, benchmarkName)} />
            </div>
          )}
        </Panel>
        <Panel id="history" aria-labelledby="perf-history-title" className="scroll-mt-4">
          <PanelHeader
            title="Return history"
            titleId="perf-history-title"
            subtitle="Month-end observations and the selected closing date."
            actions={historyError ? undefined : <HistoryModeControl />}
          />
          {historyError ? (
            <SectionErrorState name="return history" error={historyError} />
          ) : (
            <div role="group" aria-label="Has my money-weighted result persisted?">
              <ReturnHistoryChart points={data.rollingIrr} meta={data.rollingIrrMeta} />
            </div>
          )}
        </Panel>
      </div>

      <div className={FULL}>
        <MonthlyHeatmap monthly={data.monthly} error={sectionError(errors, "monthly")} />
      </div>

      <div className={`${FULL} scroll-mt-4`} id="periods">
        <PeriodTable
          rows={data.periodTable}
          error={sectionError(errors, "periodTable")}
          live={live && data.query.run ? { live, date: data.query.run.valuationDate } : null}
        />
      </div>

      <div className={ROW_5050}>
        <Contributions contributions={data.contributions} baseCurrency={data.query.baseCurrency} error={sectionError(errors, "contributions")} />
        <Drawdown drawdown={data.drawdown} error={sectionError(errors, "drawdown")} />
      </div>

      <div className={`${FULL} scroll-mt-4`} id="sources">
        <ReturnSources
          holdings={data.holdings}
          attribution={data.attribution}
          linkQuery={linkQuery}
          error={sectionError(errors, "holdings")}
          attributionError={sectionError(errors, "attribution")}
        />
      </div>

      <div className={ROW_5050}>
        <DecisionMap holdings={data.holdings} linkQuery={linkQuery} error={sectionError(errors, "holdings")} />
        <ByAccount
          rows={data.byAccount}
          periodStart={data.query.period.start}
          portfolioIrr={irr}
          error={sectionError(errors, "byAccount")}
          scopedToOne={data.query.accountIds.length === 1}
        />
      </div>

      {trust ? (
        <EvidenceStrip trust={trust} className="my-4" />
      ) : (
        <div className={FULL}>
          <SectionErrorState name="valuation evidence" error={{ message: trustError ?? "Valuation evidence is unavailable.", lastSuccessfulAt: null }} />
        </div>
      )}
    </PerformanceSelectionProvider>
  );
}
