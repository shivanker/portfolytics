/**
 * Analytics services (TECH_PLAN 7.2): the only entry point pages use to read analytics.
 * Server-only. Each function takes the signed-in user's vault context, never an id from the request,
 * intersects the account scope with that user's accounts, and reads only that user's active
 * valuation run.
 *
 * Not-built and empty-scope states return the normal DTO with `query.run === null` or
 * `query.scope.empty === true` and empty sections (BUILD_NOTES ruling 13).
 *
 * Temporary: with ANALYTICS_DEMO_DATA=1 every function serves the WP0 demo fixtures exactly as
 * the WP0 stub did (BUILD_NOTES ruling 27). WP5 removes the switch.
 */
import { env } from "@/lib/env";
import { isLocalDate } from "@/lib/analytics/dates";
import { buildDiversification } from "@/lib/analytics/services/diversification";
import { buildFilters } from "@/lib/analytics/services/filters";
import { buildHoldingDetail } from "@/lib/analytics/services/holding-detail";
import { buildHoldings } from "@/lib/analytics/services/holdings";
import { buildOverview } from "@/lib/analytics/services/overview";
import { buildPerformance } from "@/lib/analytics/services/performance";
import { resolveAnalyticsContext } from "@/lib/analytics/services/query";
import { buildTrust, valuationStatus } from "@/lib/analytics/services/trust";
import { resolveInstrumentToken as resolveToken } from "@/lib/ledger/instrument-token";
import { prisma } from "@/lib/prisma";
import type { VaultContext } from "@/lib/vault/context";
import type {
  AnalyticsFilters,
  AnalyticsQueryInput,
  Dimension,
  DiversificationData,
  HoldingDetail,
  HoldingsData,
  LocalDate,
  OverviewData,
  PerformanceData,
  TrustSummary
} from "@/lib/analytics/types";

/** Kept for callers written against the WP0 stub; the real services never throw it. */
export class AnalyticsNotImplementedError extends Error {
  constructor(name: string) {
    super(`Analytics service ${name} is not implemented.`);
    this.name = "AnalyticsNotImplementedError";
  }
}

async function demo() {
  return import("@/lib/analytics/fixtures/demo");
}

export async function getAnalyticsFilters(vault: VaultContext): Promise<AnalyticsFilters> {
  if (env.ANALYTICS_DEMO_DATA) return (await demo()).demoFilters;
  return buildFilters(await resolveAnalyticsContext(vault, {}));
}

export async function getOverview(vault: VaultContext, q: AnalyticsQueryInput): Promise<OverviewData> {
  if (env.ANALYTICS_DEMO_DATA) return (await demo()).demoOverview;
  return buildOverview(await resolveAnalyticsContext(vault, q));
}

export async function getPerformance(vault: VaultContext, q: AnalyticsQueryInput): Promise<PerformanceData> {
  if (env.ANALYTICS_DEMO_DATA) return (await demo()).demoPerformance;
  return buildPerformance(await resolveAnalyticsContext(vault, q));
}

export async function getDiversification(
  vault: VaultContext,
  q: AnalyticsQueryInput & { dimension?: Dimension; overTimeDimension?: Dimension }
): Promise<DiversificationData> {
  if (env.ANALYTICS_DEMO_DATA) {
    const { demoDiversification, demoOverTime } = await demo();
    const dimension = q.dimension ?? demoDiversification.dimension;
    const overTimeDimension = q.overTimeDimension ?? dimension;
    return { ...demoDiversification, dimension, overTime: demoOverTime(overTimeDimension) };
  }
  return buildDiversification(await resolveAnalyticsContext(vault, q), { dimension: q.dimension, overTimeDimension: q.overTimeDimension });
}

export async function getHoldings(
  vault: VaultContext,
  q: AnalyticsQueryInput & { status?: "OPEN" | "CLOSED" | "ALL" }
): Promise<HoldingsData> {
  if (env.ANALYTICS_DEMO_DATA) return (await demo()).demoHoldingsFor(q.status ?? "OPEN");
  return buildHoldings(await resolveAnalyticsContext(vault, q), q.status ?? "OPEN");
}

/**
 * The catalogue id behind one of the user's instrument tokens (the form a URL names an
 * instrument in; src/lib/ledger/instrument-token.ts), or null. Demo instrument ids are their own
 * tokens.
 */
export async function resolveInstrumentToken(vault: VaultContext, token: string): Promise<string | null> {
  if (env.ANALYTICS_DEMO_DATA) return (await demo()).demoHoldingDetailFor(token) ? token : null;
  return resolveToken(prisma, vault, token);
}

/** null when the user never held the instrument (in the given account): the page 404s. */
export async function getHoldingDetail(
  vault: VaultContext,
  p: { instrumentId: string; accountId?: string } & AnalyticsQueryInput
): Promise<HoldingDetail | null> {
  if (env.ANALYTICS_DEMO_DATA) return (await demo()).demoHoldingDetailFor(p.instrumentId, p.accountId);
  const { instrumentId, accountId, ...q } = p;
  return buildHoldingDetail(await resolveAnalyticsContext(vault, q), instrumentId, accountId);
}

/**
 * The evidence strip for a page: valuation state and reconciliation for the resolved
 * account scope, and price coverage on `asOf`, the closing date of the period the page
 * analyses (UX review item 3). Pass the page's `query.accountIds` and `query.period.end`.
 * Without `asOf` coverage describes the latest valuation date. A date after the valuation
 * date is clamped to it; an unparseable one is ignored.
 */
export async function getTrustSummary(vault: VaultContext, accountIds?: string[], options: { asOf?: LocalDate | null } = {}): Promise<TrustSummary> {
  if (env.ANALYTICS_DEMO_DATA) return (await demo()).demoTrust;
  const ctx = await resolveAnalyticsContext(vault, accountIds === undefined ? {} : { accounts: { accountIds } });
  const asOf = options.asOf && isLocalDate(options.asOf) ? (ctx.run && options.asOf > ctx.valuationDate ? ctx.valuationDate : options.asOf) : null;
  return buildTrust(ctx, asOf);
}

/** The valuation state alone, for the "Updating…" poll (no financial data). */
export async function getValuationStatus(vault: VaultContext): Promise<TrustSummary["valuation"]> {
  if (env.ANALYTICS_DEMO_DATA) return (await demo()).demoTrust.valuation;
  return valuationStatus(await resolveAnalyticsContext(vault, {}));
}
