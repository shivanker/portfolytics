import type { DiversificationData, TrustSummary } from "@/lib/analytics/types";
import { sectionError } from "@/components/analytics/shared/FigureFrame";
import { EvidenceStrip } from "@/components/analytics/shared/EvidenceStrip";
import { SectionErrorState } from "@/components/analytics/shared/states";
import { UpdatingNotice } from "@/components/analytics/shared/ValuationStates";
import { DiversificationProvider } from "@/components/analytics/diversification/DiversificationState";
import { AllocationMap } from "@/components/analytics/diversification/AllocationMap";
import { ConcentrationPanel } from "@/components/analytics/diversification/ConcentrationPanel";
import { FundLevelBand } from "@/components/analytics/diversification/FundLevelBand";
import { BreakdownTable } from "@/components/analytics/diversification/BreakdownTable";
import { AllocationHistory } from "@/components/analytics/diversification/AllocationHistory";
import { InstrumentTypesPanel, LargestPositions } from "@/components/analytics/diversification/TypesAndLargest";
import { ClassificationEditor } from "@/components/analytics/diversification/ClassificationEditor";
import type { ColourMode } from "@/components/analytics/diversification/dimensions";

const ROW_60_40 =
  "my-4 grid grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] gap-4 max-[1100px]:grid-cols-[minmax(0,1.24fr)_minmax(0,1fr)] max-laptop:grid-cols-1 max-sm:my-3 max-sm:gap-3";
const ROW_50_50 = "my-4 grid grid-cols-2 gap-4 max-laptop:grid-cols-1 max-sm:my-3 max-sm:gap-3";

/**
 * The Diversification page's sections in design order (DESIGN_SPEC "Diversification" and
 * "Layout by available width"): map beside concentration (60/40), the full-width fund-level
 * band, breakdown beside history and instrument types beside the largest positions (50/50),
 * the classification editor disclosure, then the evidence strip. Stacks below 900 px.
 */
export function DiversificationView({
  data,
  trust,
  accountNames,
  linkQuery,
  snapTrade,
  initial
}: {
  data: DiversificationData;
  trust: TrustSummary;
  accountNames: Record<string, string>;
  linkQuery: string;
  snapTrade: boolean;
  initial: { slice: string | null; colour: ColourMode; edit: string | null };
}) {
  const errors = data.errors;
  const slices = data.breakdowns[data.dimension] ?? [];
  // Completeness is decided by coverage on this view's own as-of date (UX review item 3);
  // coverage for any other date cannot vouch for these weights.
  const complete = trust.coverage.complete && trust.coverage.asOf === data.asOf;
  const breakdownError = sectionError(errors, "breakdowns");
  const concentrationError = sectionError(errors, "concentration");
  const trustError = sectionError(errors, "trust");
  return (
    <DiversificationProvider
      dimension={data.dimension}
      slices={slices}
      initial={initial}
      info={{ linkQuery, accountNames, total: data.total, complete, unpricedCount: trust.coverage.unpricedCount }}
    >
      <UpdatingNotice valuation={trust.valuation} />
      <div className={ROW_60_40}>
        <AllocationMap error={breakdownError ?? sectionError(errors, "treemap")} />
        <ConcentrationPanel concentration={data.concentration} complete={complete} unpricedCount={trust.coverage.unpricedCount} error={concentrationError} />
      </div>
      <FundLevelBand />
      <div className={ROW_50_50}>
        <BreakdownTable error={breakdownError} />
        <AllocationHistory overTime={data.overTime} error={sectionError(errors, "overTime")} />
      </div>
      <div className={ROW_50_50}>
        <InstrumentTypesPanel slices={data.breakdowns.instrumentType ?? []} complete={complete} error={breakdownError} />
        <LargestPositions largest={data.concentration.largest} complete={complete} linkQuery={linkQuery} error={concentrationError} />
      </div>
      <ClassificationEditor rows={data.classifications} options={data.classificationOptions} error={sectionError(errors, "classifications")} />
      {trustError ? (
        <div className="my-3">
          <SectionErrorState name="valuation evidence" error={trustError} />
        </div>
      ) : (
        <EvidenceStrip trust={trust} snapTrade={snapTrade} />
      )}
    </DiversificationProvider>
  );
}
