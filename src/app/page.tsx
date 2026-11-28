import type { ReactNode } from "react";
import type { SearchParamsRecord } from "@/lib/analytics/search-params";
import { AnalyticsNotImplementedError, getAnalyticsFilters, getOverview } from "@/lib/analytics/services";
import { AnalyticsShell } from "@/components/analytics/shell/AnalyticsShell";
import { FallbackShell } from "@/components/analytics/shell/FallbackShell";
import { accountNames, allAccountsHref, loadAnalyticsContext, loadLedgerHoldings, pageHref } from "@/components/analytics/shell/server-context";
import { BeforeInceptionState, EmptyScopeState, NotBuiltState } from "@/components/analytics/shared/ValuationStates";
import { SectionErrorState } from "@/components/analytics/shared/states";
import { OverviewView } from "@/components/analytics/overview/OverviewView";
import { log, safeError } from "@/lib/log";

export const dynamic = "force-dynamic";

export default async function OverviewPage({ searchParams }: { searchParams: Promise<SearchParamsRecord> }) {
  const ctx = await loadAnalyticsContext(searchParams);

  let loaded: [Awaited<ReturnType<typeof getAnalyticsFilters>>, Awaited<ReturnType<typeof getOverview>>];
  try {
    loaded = await Promise.all([getAnalyticsFilters(ctx.vault), getOverview(ctx.vault, ctx.input)]);
  } catch (error) {
    if (error instanceof AnalyticsNotImplementedError) {
      // Valuations are not available on this deployment yet: keep today's ledger home.
      const ledger = await loadLedgerHoldings(ctx.vault);
      return (
        <FallbackShell user={ctx.identity} title="Overview">
          <NotBuiltState holdings={ledger.holdings} hasTransactions={ledger.hasTransactions} valuation={null} unavailable />
        </FallbackShell>
      );
    }
    log.error("analytics.page_failed", { page: "overview", error: safeError(error) });
    return (
      <FallbackShell user={ctx.identity} title="Overview">
        <SectionErrorState name="the overview" error={{ message: "Something went wrong while loading your portfolio.", lastSuccessfulAt: null }} />
      </FallbackShell>
    );
  }
  const [filters, overview] = loaded;
  const query = overview.query;

  const shell = (children: ReactNode, showControls = true) => (
    <AnalyticsShell
      user={ctx.identity}
      title="Overview"
      filters={filters}
      query={query}
      valuation={overview.trust.valuation}
      demo={ctx.demo}
      showControls={showControls}
    >
      {children}
    </AnalyticsShell>
  );

  if (query.run === null) {
    const ledger = await loadLedgerHoldings(ctx.vault);
    return shell(<NotBuiltState holdings={ledger.holdings} hasTransactions={ledger.hasTransactions} valuation={overview.trust.valuation} />, false);
  }
  if (query.scope.empty) return shell(<EmptyScopeState allAccountsHref={allAccountsHref("/", ctx.params)} />);
  if (query.period.beforeInception) return shell(<BeforeInceptionState period={query.period} inception={filters.inception} />);

  return shell(
    <OverviewView
      data={overview}
      filters={filters}
      accountNames={accountNames(filters)}
      links={{
        linkQuery: ctx.linkQuery,
        performance: pageHref("/performance", ctx.linkQuery),
        holdings: pageHref("/holdings", ctx.linkQuery),
        diversification: pageHref("/diversification", ctx.linkQuery)
      }}
    />
  );
}
