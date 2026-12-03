import type { AnalyticsFilters, OverviewData } from "@/lib/analytics/types";
import { sectionError } from "@/components/analytics/shared/FigureFrame";
import { EvidenceStrip } from "@/components/analytics/shared/EvidenceStrip";
import { TransferNotice } from "@/components/analytics/shared/TransferNotice";
import { SectionErrorState } from "@/components/analytics/shared/states";
import { UpdatingNotice } from "@/components/analytics/shared/ValuationStates";
import { OverviewLead } from "@/components/analytics/overview/OverviewLead";
import { SummaryStrip } from "@/components/analytics/overview/SummaryStrip";
import { WhatChanged } from "@/components/analytics/overview/WhatChanged";
import { ShadowCard } from "@/components/analytics/overview/ShadowCard";
import { AllocationGlance, TopMovers } from "@/components/analytics/overview/MoversAndAllocation";

export type OverviewLinks = {
  /** Global parameters for links to other analytics pages. */
  linkQuery: string;
  performance: string;
  holdings: string;
  diversification: string;
};

/**
 * The Overview's sections in design order (DESIGN_SPEC "Overview" and "Layout by available
 * width"): pine lead, summary strip, evidence strip, waterfall beside shadow (60/40),
 * movers beside allocation (50/50). Stacks below 900px.
 */
export function OverviewView({
  data,
  filters,
  accountNames,
  links
}: {
  data: OverviewData;
  filters: AnalyticsFilters;
  accountNames: Record<string, string>;
  links: OverviewLinks;
}) {
  const errors = data.errors;
  const headlineError = sectionError(errors, "headline");
  const trustError = sectionError(errors, "trust");
  return (
    <>
      <UpdatingNotice valuation={data.trust.valuation} />
      {headlineError ? (
        <SectionErrorState name="portfolio returns" error={headlineError} />
      ) : (
        <>
          <OverviewLead data={data} accountNames={accountNames} growthError={sectionError(errors, "growth")} />
          <SummaryStrip data={data} performanceHref={links.performance} />
        </>
      )}
      {trustError ? <div className="my-3"><SectionErrorState name="valuation evidence" error={trustError} /></div> : <EvidenceStrip trust={data.trust} />}
      {trustError ? null : <TransferNotice count={data.trust.transfers?.toReview} className="my-2" />}
      <div className="my-4 grid grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] gap-4 max-[1100px]:grid-cols-[minmax(0,1.24fr)_minmax(0,1fr)] max-laptop:grid-cols-1 max-sm:my-3 max-sm:gap-3">
        <WhatChanged data={data} error={sectionError(errors, "waterfall")} />
        <ShadowCard data={data} filters={filters} performanceHref={links.performance} />
      </div>
      <div className="my-4 grid grid-cols-2 gap-4 max-laptop:grid-cols-1 max-sm:my-3 max-sm:gap-3">
        <TopMovers movers={data.movers} linkQuery={links.linkQuery} holdingsHref={links.holdings} error={sectionError(errors, "movers")} />
        <AllocationGlance
          slices={data.instrumentTypes}
          complete={data.trust.coverage.complete}
          diversificationHref={links.diversification}
          error={sectionError(errors, "instrumentTypes")}
        />
      </div>
    </>
  );
}
