import type { ReactNode } from "react";
import type { VaultContext } from "@/lib/vault/context";
import { notFound } from "next/navigation";
import type { SearchParamsRecord } from "@/lib/analytics/search-params";
import type { AnalyticsFilters, HoldingDetail, TrustSummary } from "@/lib/analytics/types";
import { AnalyticsNotImplementedError, getAnalyticsFilters, getHoldingDetail, getTrustSummary, resolveInstrumentToken } from "@/lib/analytics/services";
import { AnalyticsShell } from "@/components/analytics/shell/AnalyticsShell";
import { FallbackShell } from "@/components/analytics/shell/FallbackShell";
import { accountNames, allAccountsHref, loadAnalyticsContext, loadLedgerHoldings } from "@/components/analytics/shell/server-context";
import { BeforeInceptionState, EmptyScopeState, NotBuiltState } from "@/components/analytics/shared/ValuationStates";
import { SectionErrorState } from "@/components/analytics/shared/states";
import { HoldingDetailView } from "@/components/analytics/holdings/HoldingDetailView";
import { AccountFilter, DetailBreadcrumb } from "@/components/analytics/holdings/DetailControls";
import { accountsText, filterAccount } from "@/components/analytics/holdings/detail";
import { PARAM } from "@/components/analytics/holdings/register";
import { formatDateRange } from "@/lib/ui/format";
import { log, safeError } from "@/lib/log";

export const dynamic = "force-dynamic";

type Params = Promise<{ instrumentToken: string }>;

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Loads the detail for the instrument across the scope and, when `account` names one of the
 * accounts that held it, narrowed to that account. The unfiltered call also supplies the
 * accounts for the local filter. An `account` outside the scope falls back to all accounts.
 */
async function loadDetail(vault: VaultContext, instrumentId: string, accountId: string | null, input: Parameters<typeof getHoldingDetail>[1]) {
  const [all, narrowed] = await Promise.all([
    getHoldingDetail(vault, { ...input, instrumentId }),
    accountId ? getHoldingDetail(vault, { ...input, instrumentId, accountId }) : Promise.resolve(null)
  ]);
  if (!all) return null;
  const inScope = accountId !== null && all.accounts.some((a) => a.id === accountId);
  if (accountId && inScope && !narrowed) return null;
  return { detail: inScope && narrowed ? narrowed : all, scopeAccounts: all.accounts, outside: accountId !== null && !inScope };
}

/**
 * The URL names the instrument by the user's instrument token (review finding 12), resolved in
 * the request; a token that names nothing of the user's is not found, as an unknown id was.
 */
export default async function HoldingDetailPage({ params, searchParams }: { params: Params; searchParams: Promise<SearchParamsRecord> }) {
  const [{ instrumentToken: rawToken }, ctx] = await Promise.all([params, loadAnalyticsContext(searchParams)]);
  const token = safeDecode(rawToken);
  const instrumentId = await resolveInstrumentToken(ctx.vault, token);
  if (!instrumentId) notFound();
  const accountParam = ctx.params.get(PARAM.account) || null;

  let filters: AnalyticsFilters;
  let loaded: Awaited<ReturnType<typeof loadDetail>>;
  try {
    [filters, loaded] = await Promise.all([getAnalyticsFilters(ctx.vault), loadDetail(ctx.vault, instrumentId, accountParam, { ...ctx.input, instrumentId })]);
  } catch (error) {
    if (error instanceof AnalyticsNotImplementedError) {
      const ledger = await loadLedgerHoldings(ctx.vault);
      return (
        <FallbackShell user={ctx.identity} title="Holding">
          <NotBuiltState holdings={ledger.holdings} hasTransactions={ledger.hasTransactions} valuation={null} unavailable />
        </FallbackShell>
      );
    }
    log.error("analytics.page_failed", { page: "holding_detail", error: safeError(error) });
    return (
      <FallbackShell user={ctx.identity} title="Holding">
        <SectionErrorState name="this holding" error={{ message: "Something went wrong while loading this position.", lastSuccessfulAt: null }} />
      </FallbackShell>
    );
  }
  if (!loaded) notFound();

  const detail: HoldingDetail = loaded.detail;
  const names = accountNames(filters);
  let trust: TrustSummary | null = null;
  try {
    trust = await getTrustSummary(ctx.vault, detail.query.accountIds, { asOf: detail.query.period.end });
  } catch (error) {
    log.error("analytics.page_failed", { page: "holding_detail_evidence", error: safeError(error) });
  }

  const query = detail.query;
  const symbol = detail.instrument.symbol;
  const filtered = filterAccount(detail.accounts, detail.accountFilter);
  const subtitle = [formatDateRange(query.period.start, query.period.end), symbol, accountsText(detail.accounts, filtered)].filter(Boolean).join(" · ");
  const outsideName = loaded.outside && accountParam ? names[accountParam] ?? "That account" : null;

  const shell = (children: ReactNode, showControls = true) => (
    <AnalyticsShell
      user={ctx.identity}
      title={detail.instrument.name}
      filters={filters}
      query={query}
      valuation={trust?.valuation ?? null}
      demo={ctx.demo}
      showControls={showControls}
      breadcrumb={<DetailBreadcrumb label={symbol ?? detail.instrument.name} />}
      subtitle={subtitle}
      toolbarExtra={<AccountFilter accounts={loaded.scopeAccounts} selected={filtered?.id ?? null} />}
    >
      {children}
    </AnalyticsShell>
  );

  if (query.run === null) {
    const ledger = await loadLedgerHoldings(ctx.vault);
    return shell(<NotBuiltState holdings={ledger.holdings} hasTransactions={ledger.hasTransactions} valuation={trust?.valuation ?? null} />, false);
  }
  if (query.scope.empty) return shell(<EmptyScopeState allAccountsHref={allAccountsHref(`/holdings/${encodeURIComponent(token)}`, ctx.params)} />);
  if (query.period.beforeInception) return shell(<BeforeInceptionState period={query.period} inception={filters.inception} />);

  return shell(<HoldingDetailView detail={detail} trust={trust} accountNames={names} outsideScopeAccount={outsideName} />);
}
