import type { PrismaClient } from "@prisma/client";
import type { MarketDataJob, ValuationJob, ValuationJobResult } from "@/lib/analytics/types";
import { rebuildValuation } from "@/lib/valuation/persist";
import { marketDataNewInstrumentsJobId } from "@/worker/scheduling";

export type ValuationJobDeps = {
  prisma: PrismaClient;
  /**
   * Enqueues a market-data refresh for instruments with no market link. Defaults to the
   * worker's `market-data` queue when MARKET_DATA_ENABLED is on; tests inject a stub.
   */
  enqueueMarketDataRefresh?: (jobId: string, data: MarketDataJob) => Promise<void>;
  /** Clock for the valuation date and the job id; defaults to the real clock. */
  now?: () => Date;
};

async function defaultEnqueue(jobId: string, data: MarketDataJob) {
  const { env } = await import("@/lib/env");
  if (!env.MARKET_DATA_ENABLED) return;
  // Imported lazily so loading this module never opens a Redis connection.
  const { marketDataQueue, marketDataJobRetention } = await import("@/worker/queues");
  await marketDataQueue.add("new-instruments", data, { jobId, ...marketDataJobRetention });
}

/**
 * Handles one `valuation` queue job (TECH_PLAN 2.7 and 4.3): an inputs-hash check and, when the
 * inputs changed (or `force`), a whole-user rebuild with an atomic swap. After a build that
 * found instruments with no market link, it asks for a market-data refresh (one job per hour)
 * so a new holding is priced within the hour. A queue failure there is logged, never allowed to
 * fail the valuation job.
 */
export async function handleValuationJob(data: ValuationJob, deps: ValuationJobDeps): Promise<ValuationJobResult> {
  const now = deps.now?.() ?? new Date();
  const result = await rebuildValuation(deps.prisma, data.userId, { force: data.force, now });
  if (result.status === "BUILT") {
    console.log(`valuation job (${data.reason}) for user ${data.userId}: built run ${result.runId}`);
    const unlinked = await deps.prisma.transaction.findFirst({
      where: { userId: data.userId, instrumentId: { not: null }, instrument: { marketLink: null } },
      select: { id: true }
    });
    if (unlinked) {
      try {
        await (deps.enqueueMarketDataRefresh ?? defaultEnqueue)(marketDataNewInstrumentsJobId(now), {
          kind: "refresh",
          reason: "new-instruments"
        });
      } catch (error) {
        console.error(`Could not enqueue a market-data refresh after valuation for user ${data.userId}`, error);
      }
    }
  }
  return result.runId ? { status: result.status, runId: result.runId } : { status: result.status };
}
