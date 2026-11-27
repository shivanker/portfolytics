import type { PrismaClient } from "@prisma/client";
import type { MarketDataJob } from "@/lib/analytics/types";
import { env } from "@/lib/env";
import { createDefaultMarketDataProviders } from "@/lib/market-data/providers";
import type { MarketDataProviders } from "@/lib/market-data/providers/types";
import { pruneMarketDataFetches } from "@/lib/market-data/prune";
import { refreshMarketData, type MarketDataRefreshReport } from "@/lib/market-data/refresh";

export type MarketDataJobDeps = {
  prisma: PrismaClient;
  /** Injected in tests; the worker binds the real providers from env. */
  providers?: MarketDataProviders;
  now?: () => Date;
  /** Defaults to adding `post-market-data` jobs to the valuation queue. */
  enqueueValuation?: (userIds: string[], now: Date) => Promise<void>;
};

/** Asks for a valuation rebuild for each affected user; the 15-minute tick is the fallback. */
async function enqueuePostMarketDataValuations(userIds: string[], now: Date) {
  // Imported lazily: the queue module opens Redis connections on load.
  const [{ valuationQueue, valuationJobRetention }, { valuationTriggerJobId }] = await Promise.all([
    import("@/worker/queues"),
    import("@/worker/scheduling")
  ]);
  for (const userId of userIds) {
    try {
      await valuationQueue.add(
        "post-market-data-valuation",
        { userId, reason: "post-market-data" },
        { jobId: valuationTriggerJobId(userId, "post-market-data", now), ...valuationJobRetention }
      );
    } catch (error) {
      console.error(`Could not enqueue post-market-data valuation for user ${userId}`, error);
    }
  }
}

export function summarizeRefresh(report: MarketDataRefreshReport): string {
  const parts = [
    `links resolved ${report.linksResolved}, unresolved ${report.linksUnresolved}`,
    `listings fetched ${report.listingsFetched} (skipped ${report.listingsSkipped})`,
    `rows written ${report.rowsWritten}`,
    `listings changed ${report.changedMarketSymbolIds.length}`,
    `fx rows ${report.fx?.rowsWritten ?? 0}${report.fx?.error ? ` (fx error: ${report.fx.error})` : ""}`
  ];
  if (report.fullRefetches.length) parts.push(`full refetches: ${report.fullRefetches.join(", ")}`);
  if (report.failures.length) parts.push(`failures: ${report.failures.map((failure) => `${failure.symbol} ${failure.outcome}`).join(", ")}`);
  if (report.rateLimited) parts.push("RATE LIMITED: remaining listings wait for the next window");
  return parts.join("; ");
}

/**
 * Handles one `market-data` queue job (TECH_PLAN 2.7). A refresh resolves links, fills FX gaps,
 * fetches due listings, and enqueues `post-market-data` valuation jobs for affected users; a
 * prune clears retained response bodies past the retention window.
 */
export async function handleMarketDataJob(data: MarketDataJob, deps: MarketDataJobDeps): Promise<void> {
  const now = deps.now?.() ?? new Date();
  if (data.kind === "prune") {
    const { cleared } = await pruneMarketDataFetches(deps.prisma, now);
    console.log(`market-data prune: cleared ${cleared} retained response bodies`);
    return;
  }

  let providers = deps.providers;
  if (!providers) {
    if (!env.MARKET_DATA_ENABLED) {
      console.log(`market-data refresh (${data.reason}) skipped: MARKET_DATA_ENABLED is not "true"`);
      return;
    }
    providers = createDefaultMarketDataProviders(env);
  }
  const report = await refreshMarketData({
    prisma: deps.prisma,
    providers,
    now,
    full: data.full,
    symbols: data.symbols,
    newOnly: data.reason === "new-instruments" && !data.full && !data.symbols?.length
  });
  console.log(`market-data refresh (${data.reason}${data.full ? ", full" : ""}): ${summarizeRefresh(report)}`);
  if (report.affectedUserIds.length > 0) {
    await (deps.enqueueValuation ?? enqueuePostMarketDataValuations)(report.affectedUserIds, now);
  }
}
