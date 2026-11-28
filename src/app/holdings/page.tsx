import type { ReactNode } from "react";
import type { SearchParamsRecord } from "@/lib/analytics/search-params";
import type { AnalyticsFilters, HoldingsData, TrustSummary } from "@/lib/analytics/types";
import { AnalyticsNotImplementedError, getAnalyticsFilters, getHoldings, getTrustSummary } from "@/lib/analytics/services";
import { AnalyticsShell } from "@/components/analytics/shell/AnalyticsShell";
import { FallbackShell } from "@/components/analytics/shell/FallbackShell";
import { allAccountsHref, loadAnalyticsContext, loadLedgerHoldings } from "@/components/analytics/shell/server-context";
import { BeforeInceptionState, EmptyScopeState, NotBuiltState } from "@/components/analytics/shared/ValuationStates";
import { SectionErrorState } from "@/components/analytics/shared/states";
import { HoldingsView } from "@/components/analytics/holdings/HoldingsView";
import { readRegisterState, statusForService } from "@/components/analytics/holdings/register";
import { log, safeError } from "@/lib/log";

export const dynamic = "force-dynamic";

export default async function HoldingsPage({ searchParams }: { searchParams: Promise<SearchParamsRecord> }) {
  const ctx = await loadAnalyticsContext(searchParams);
  const status = statusForService(readRegisterState(ctx.params).status);

  let filters: AnalyticsFilters;
  let data: HoldingsData;
  try {
    [filters, data] = await Promise.all([getAnalyticsFilters(ctx.vault), getHoldings(ctx.vault, { ...ctx.input, status })]);
  } catch (error) {
    if (error instanceof AnalyticsNotImplementedError) {
      // Valuations are not available on this deployment yet: keep the ledger-only positions.
      const ledger = await loadLedgerHoldings(ctx.vault);
      return (
        <FallbackShell user={ctx.identity} title="Holdings">
          <NotBuiltState holdings={ledger.holdings} hasTransactions={ledger.hasTransactions} valuation={null} unavailable />
        </FallbackShell>
      );
    }
    log.error("analytics.page_failed", { page: "holdings", error: safeError(error) });
    return (
      <FallbackShell user={ctx.identity} title="Holdings">
        <SectionErrorState name="your holdings" error={{ message: "Something went wrong while loading your positions.", lastSuccessfulAt: null }} />
      </FallbackShell>
    );
  }

  // The evidence strip is its own section: a failure there never blanks the register.
  let trust: TrustSummary | null = null;
  try {
    trust = await getTrustSummary(ctx.vault, data.query.accountIds, { asOf: data.query.period.end });
  } catch (error) {
    log.error("analytics.page_failed", { page: "holdings_evidence", error: safeError(error) });
  }

  const query = data.query;
  const shell = (children: ReactNode, showControls = true) => (
    <AnalyticsShell
      user={ctx.identity}
      title="Holdings"
      filters={filters}
      query={query}
      valuation={trust?.valuation ?? null}
      demo={ctx.demo}
      showControls={showControls}
    >
      {children}
    </AnalyticsShell>
  );

  if (query.run === null) {
    const ledger = await loadLedgerHoldings(ctx.vault);
    return shell(<NotBuiltState holdings={ledger.holdings} hasTransactions={ledger.hasTransactions} valuation={trust?.valuation ?? null} />, false);
  }
  if (query.scope.empty) return shell(<EmptyScopeState allAccountsHref={allAccountsHref("/holdings", ctx.params)} />);
  if (query.period.beforeInception) return shell(<BeforeInceptionState period={query.period} inception={filters.inception} />);

  return shell(<HoldingsView data={data} trust={trust} linkQuery={ctx.linkQuery} />);
}
