import type { ReactNode } from "react";
import type { SearchParamsRecord } from "@/lib/analytics/search-params";
import { AnalyticsNotImplementedError, getAnalyticsFilters, getDiversification, getTrustSummary } from "@/lib/analytics/services";
import { AnalyticsShell } from "@/components/analytics/shell/AnalyticsShell";
import { FallbackShell } from "@/components/analytics/shell/FallbackShell";
import { accountNames, allAccountsHref, loadAnalyticsContext, loadLedgerHoldings } from "@/components/analytics/shell/server-context";
import { BeforeInceptionState, EmptyScopeState, NotBuiltState } from "@/components/analytics/shared/ValuationStates";
import { SectionErrorState } from "@/components/analytics/shared/states";
import { DiversificationView } from "@/components/analytics/diversification/DiversificationView";
import { parseColourMode, parseDimension } from "@/components/analytics/diversification/dimensions";
import { log, safeError } from "@/lib/log";

export const dynamic = "force-dynamic";

export default async function DiversificationPage({ searchParams }: { searchParams: Promise<SearchParamsRecord> }) {
  const ctx = await loadAnalyticsContext(searchParams);
  // The same selector drives the map, the breakdown and the history (DESIGN_SPEC "Breakdown").
  const dimension = parseDimension(ctx.params.get("dimension"));

  let loaded: [Awaited<ReturnType<typeof getAnalyticsFilters>>, Awaited<ReturnType<typeof getDiversification>>, Awaited<ReturnType<typeof getTrustSummary>>];
  try {
    const [filters, data] = await Promise.all([getAnalyticsFilters(ctx.vault), getDiversification(ctx.vault, { ...ctx.input, dimension, overTimeDimension: dimension })]);
    // The evidence strip and valuation indicator describe the accounts this view resolved to,
    // with price coverage on the view's own as-of date (it decides whether weights are complete).
    loaded = [filters, data, await getTrustSummary(ctx.vault, data.query.accountIds, { asOf: data.asOf })];
  } catch (error) {
    if (error instanceof AnalyticsNotImplementedError) {
      const ledger = await loadLedgerHoldings(ctx.vault);
      return (
        <FallbackShell user={ctx.identity} title="Diversification">
          <NotBuiltState holdings={ledger.holdings} hasTransactions={ledger.hasTransactions} valuation={null} unavailable />
        </FallbackShell>
      );
    }
    log.error("analytics.page_failed", { page: "diversification", error: safeError(error) });
    return (
      <FallbackShell user={ctx.identity} title="Diversification">
        <SectionErrorState name="diversification" error={{ message: "Something went wrong while loading your allocation.", lastSuccessfulAt: null }} />
      </FallbackShell>
    );
  }
  const [filters, data, trust] = loaded;
  const query = data.query;

  const shell = (children: ReactNode, showControls = true) => (
    <AnalyticsShell user={ctx.identity} title="Diversification" filters={filters} query={query} valuation={trust.valuation} demo={ctx.demo} showControls={showControls}>
      {children}
    </AnalyticsShell>
  );

  if (query.run === null) {
    const ledger = await loadLedgerHoldings(ctx.vault);
    return shell(<NotBuiltState holdings={ledger.holdings} hasTransactions={ledger.hasTransactions} valuation={trust.valuation} />, false);
  }
  if (query.scope.empty) return shell(<EmptyScopeState allAccountsHref={allAccountsHref("/diversification", ctx.params)} />);
  if (query.period.beforeInception) return shell(<BeforeInceptionState period={query.period} inception={filters.inception} />);

  return shell(
    <DiversificationView
      data={data}
      trust={trust}
      accountNames={accountNames(filters)}
      linkQuery={ctx.linkQuery}
      initial={{ slice: ctx.params.get("slice"), colour: parseColourMode(ctx.params.get("colour")), edit: ctx.params.get("edit") }}
    />
  );
}
