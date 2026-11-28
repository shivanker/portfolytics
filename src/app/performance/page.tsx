import type { ReactNode } from "react";
import type { SearchParamsRecord } from "@/lib/analytics/search-params";
import type { TrustSummary } from "@/lib/analytics/types";
import { AnalyticsNotImplementedError, getAnalyticsFilters, getPerformance, getTrustSummary } from "@/lib/analytics/services";
import { AnalyticsShell } from "@/components/analytics/shell/AnalyticsShell";
import { FallbackShell } from "@/components/analytics/shell/FallbackShell";
import { accountNames, allAccountsHref, loadAnalyticsContext, loadLedgerHoldings } from "@/components/analytics/shell/server-context";
import { BeforeInceptionState, EmptyScopeState, NotBuiltState } from "@/components/analytics/shared/ValuationStates";
import { SectionErrorState } from "@/components/analytics/shared/states";
import { PerformanceView } from "@/components/analytics/performance/PerformanceView";
import { performancePageState } from "@/components/analytics/performance/logic";
import { log, safeError } from "@/lib/log";

export const dynamic = "force-dynamic";

export default async function PerformancePage({ searchParams }: { searchParams: Promise<SearchParamsRecord> }) {
  const ctx = await loadAnalyticsContext(searchParams);

  let loaded: [Awaited<ReturnType<typeof getAnalyticsFilters>>, Awaited<ReturnType<typeof getPerformance>>];
  try {
    loaded = await Promise.all([getAnalyticsFilters(ctx.vault), getPerformance(ctx.vault, ctx.input)]);
  } catch (error) {
    if (error instanceof AnalyticsNotImplementedError) {
      // Valuations are not available on this deployment yet: show the ledger-only holdings.
      const ledger = await loadLedgerHoldings(ctx.vault);
      return (
        <FallbackShell user={ctx.identity} title="Performance">
          <NotBuiltState holdings={ledger.holdings} hasTransactions={ledger.hasTransactions} valuation={null} unavailable />
        </FallbackShell>
      );
    }
    log.error("analytics.page_failed", { page: "performance", error: safeError(error) });
    return (
      <FallbackShell user={ctx.identity} title="Performance">
        <SectionErrorState name="performance" error={{ message: "Something went wrong while loading your returns.", lastSuccessfulAt: null }} />
      </FallbackShell>
    );
  }
  const [filters, data] = loaded;
  const query = data.query;

  // The evidence strip and the valuation indicator; a failure here never blanks the page.
  let trust: TrustSummary | null = null;
  let trustError: string | null = null;
  try {
    trust = await getTrustSummary(ctx.vault, query.accountIds, { asOf: query.period.end });
  } catch (error) {
    if (!(error instanceof AnalyticsNotImplementedError)) log.error("analytics.page_failed", { page: "performance_evidence", error: safeError(error) });
    trustError = "Valuation evidence could not be loaded.";
  }

  const shell = (children: ReactNode, showControls = true) => (
    <AnalyticsShell
      user={ctx.identity}
      title="Performance"
      filters={filters}
      query={query}
      valuation={trust?.valuation ?? null}
      demo={ctx.demo}
      showControls={showControls}
    >
      {children}
    </AnalyticsShell>
  );

  const state = performancePageState(query);
  if (state === "notBuilt") {
    const ledger = await loadLedgerHoldings(ctx.vault);
    return shell(<NotBuiltState holdings={ledger.holdings} hasTransactions={ledger.hasTransactions} valuation={trust?.valuation ?? null} />, false);
  }
  if (state === "emptyScope") return shell(<EmptyScopeState allAccountsHref={allAccountsHref("/performance", ctx.params)} />);
  if (state === "beforeInception") return shell(<BeforeInceptionState period={query.period} inception={filters.inception} />);

  return shell(
    <PerformanceView
      data={data}
      filters={filters}
      trust={trust}
      trustError={trustError}
      accountNames={accountNames(filters)}
      linkQuery={ctx.linkQuery}
    />
  );
}
