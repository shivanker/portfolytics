import Link from "next/link";
import type { VaultContext } from "@/lib/vault/context";
import type { ResolvedQuery, TrustSummary } from "@/lib/analytics/types";
import type { SearchParamsRecord } from "@/lib/analytics/search-params";
import { AnalyticsNotImplementedError, getAnalyticsFilters, getTrustSummary } from "@/lib/analytics/services";
import { AnalyticsShell } from "@/components/analytics/shell/AnalyticsShell";
import { FallbackShell } from "@/components/analytics/shell/FallbackShell";
import { loadAnalyticsContext, pageHref } from "@/components/analytics/shell/server-context";
import { Panel, PanelHeader } from "@/components/analytics/shared/Panel";
import { EvidenceStrip } from "@/components/analytics/shared/EvidenceStrip";

/**
 * Temporary page for an analytics route whose package has not landed yet (WP4b–d replace
 * these). Uses the real shell so navigation, scope, period and benchmark already work.
 */
export async function PlaceholderPage({
  title,
  description,
  searchParams,
  loadQuery
}: {
  title: string;
  description: string;
  searchParams: Promise<SearchParamsRecord>;
  /** Reads the resolved query for this page from its service. */
  loadQuery: (vault: VaultContext, input: Awaited<ReturnType<typeof loadAnalyticsContext>>["input"]) => Promise<ResolvedQuery>;
}) {
  const ctx = await loadAnalyticsContext(searchParams);
  let filters, query: ResolvedQuery, trust: TrustSummary;
  try {
    [filters, query] = await Promise.all([getAnalyticsFilters(ctx.vault), loadQuery(ctx.vault, ctx.input)]);
    trust = await getTrustSummary(ctx.vault, query.accountIds, { asOf: query.period.end });
  } catch (error) {
    if (!(error instanceof AnalyticsNotImplementedError)) throw error;
    return (
      <FallbackShell user={ctx.identity} title={title}>
        <Panel variant="wash">
          <PanelHeader title={`${title} is coming soon`} subtitle={description} />
        </Panel>
      </FallbackShell>
    );
  }
  return (
    <AnalyticsShell user={ctx.identity} title={title} filters={filters} query={query} valuation={trust.valuation} demo={ctx.demo}>
      <Panel variant="wash">
        <PanelHeader title={`${title} is being built`} subtitle={description} />
        <p className="text-meta">
          Your scope, period and benchmark carry over. Meanwhile the{" "}
          <Link href={pageHref("/", ctx.linkQuery)} className="row-link">
            Overview
          </Link>{" "}
          shows returns, growth and allocation for this selection.
        </p>
      </Panel>
      <EvidenceStrip trust={trust} />
    </AnalyticsShell>
  );
}
