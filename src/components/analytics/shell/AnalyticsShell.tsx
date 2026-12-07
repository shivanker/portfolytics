import type { ReactNode } from "react";
import type { User } from "@prisma/client";
import type { AnalyticsFilters, ResolvedQuery, TrustSummary } from "@/lib/analytics/types";
import { Nav } from "@/components/Nav";
import { AnalyticsNavigationProvider, PendingRegion } from "@/components/analytics/shell/AnalyticsNavigation";
import { AccountScopeControl } from "@/components/analytics/shell/AccountScopeControl";
import { PeriodControl } from "@/components/analytics/shell/PeriodControl";
import { PageHeader } from "@/components/analytics/shell/PageHeader";
import { AutoValuationUpdates } from "@/components/analytics/shared/UpdateNow";
import { PageFactsProvider } from "@/components/analytics/shared/PageFacts";
import { env } from "@/lib/env";
import { scopeButtonLabel } from "@/components/analytics/shell/scope";
import { formatDateRange } from "@/lib/ui/format";

/** Scope and period controls in one toolbar row. */
export function AnalyticsControls({ filters, query, children }: { filters: AnalyticsFilters; query: ResolvedQuery; children?: ReactNode }) {
  return (
    <div className="mb-[17px] flex flex-wrap items-center justify-between gap-3 max-sm:mb-3 max-sm:gap-[7px]">
      <div className="flex flex-wrap items-center gap-3">
        <AccountScopeControl key={`${query.scope.kind}:${query.accountIds.join(",")}`} accounts={filters.accounts} query={query} />
        {children}
      </div>
      <PeriodControl
        key={`${query.period.key}:${query.period.start}:${query.period.end}`}
        period={query.period}
        inception={filters.inception}
        latest={filters.valuationDate ?? query.run?.valuationDate ?? null}
      />
    </div>
  );
}

/**
 * The frame every analytics page renders in: header navigation, title row with date range
 * and valuation indicator, scope and period controls, the content (labelled while a
 * control change is loading), and the footer. Server component; pass serialisable DTOs.
 */
export function AnalyticsShell({
  user,
  title,
  filters,
  query,
  valuation,
  breadcrumb,
  subtitle,
  demo = false,
  showControls = true,
  toolbarExtra,
  children
}: {
  user: Pick<User, "email" | "baseCurrency">;
  title: ReactNode;
  filters: AnalyticsFilters;
  query: ResolvedQuery;
  valuation: TrustSummary["valuation"] | null;
  breadcrumb?: ReactNode;
  subtitle?: ReactNode;
  /** True while the services serve the synthetic demo fixtures (ANALYTICS_DEMO_DATA=1). */
  demo?: boolean;
  showControls?: boolean;
  /** Extra controls placed after the account control (page-specific). */
  toolbarExtra?: ReactNode;
  children: ReactNode;
}) {
  const currentLabel = `${scopeButtonLabel(query, filters.accounts)} · ${formatDateRange(query.period.start, query.period.end)}`;
  return (
    <>
      <Nav user={user} />
      <AnalyticsNavigationProvider currentLabel={currentLabel}>
        <main id="main" className="page-shell">
          <PageHeader
            title={title}
            query={query}
            valuation={valuation}
            breadcrumb={breadcrumb}
            subtitle={subtitle}
            aside={
              demo ? (
                <span className="rounded border border-line bg-panel px-1.5 py-px text-[11px] text-muted">Demo data · synthetic portfolio</span>
              ) : null
            }
          />
          {showControls ? (
            <AnalyticsControls filters={filters} query={query}>
              {toolbarExtra}
            </AnalyticsControls>
          ) : null}
          {/* Out-of-date valuations update by themselves when a page opens, except on demo data.
              With market data on, the evidence strip offers "Refresh" (WP31). The strip names the
              zone the page's live times were formatted in: the displayed build's, which can differ
              from the user's current setting. */}
          <AutoValuationUpdates enabled={!demo}>
            <PageFactsProvider marketData={!demo && env.MARKET_DATA_ENABLED} timeZone={query.timeZone || null}>
              <PendingRegion>{children}</PendingRegion>
            </PageFactsProvider>
          </AutoValuationUpdates>
          <footer className="mb-8 mt-[25px] flex justify-between gap-2.5 border-t border-line py-[13px] text-legend text-muted max-sm:mt-[18px] max-sm:text-[10px]">
            <span>Portfolytics · {demo ? "Demo data, synthetic portfolio" : "Ledger-derived valuations"}</span>
            <span>Daily close · {query.baseCurrency}</span>
          </footer>
        </main>
      </AnalyticsNavigationProvider>
    </>
  );
}
