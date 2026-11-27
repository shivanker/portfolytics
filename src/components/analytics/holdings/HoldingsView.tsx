import type { HoldingsData, TrustSummary } from "@/lib/analytics/types";
import { sectionError } from "@/components/analytics/shared/FigureFrame";
import { EvidenceStrip } from "@/components/analytics/shared/EvidenceStrip";
import { SectionErrorState } from "@/components/analytics/shared/states";
import { UpdatingNotice } from "@/components/analytics/shared/ValuationStates";
import { RegisterSummary } from "@/components/analytics/holdings/RegisterSummary";
import { PositionsTable } from "@/components/analytics/holdings/PositionsTable";

/**
 * The Holdings page in design order (DESIGN_SPEC "Layout by available width"): register
 * summary, the full-width positions table, then the evidence strip. Each section fails on
 * its own.
 */
export function HoldingsView({
  data,
  trust,
  linkQuery,
  snapTrade
}: {
  data: HoldingsData;
  trust: TrustSummary | null;
  /** Global parameters for links into holding detail. */
  linkQuery: string;
  snapTrade: boolean;
}) {
  const summaryError = sectionError(data.errors, "summary");
  return (
    <>
      {trust ? <UpdatingNotice valuation={trust.valuation} /> : null}
      {summaryError ? (
        <div className="mt-3">
          <SectionErrorState name="the register summary" error={summaryError} />
        </div>
      ) : (
        <RegisterSummary summary={data.summary} query={data.query} />
      )}
      <PositionsTable
        rows={data.rows}
        status={data.status}
        summary={data.summary}
        asOf={data.asOf}
        linkQuery={linkQuery}
        error={sectionError(data.errors, "rows")}
      />
      {trust ? (
        <EvidenceStrip trust={trust} snapTrade={snapTrade} />
      ) : (
        <div className="my-3">
          <SectionErrorState name="valuation evidence" error={null} />
        </div>
      )}
    </>
  );
}
