import { Worker } from "bullmq";
import { ConnectionMethod, SyncRunStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { runReconciliation } from "@/lib/ledger/reconciliation";
import { loadSnapTradeAuth } from "@/lib/snaptrade/byok";
import {
  applySnapTradeSyncOutcome,
  buildSnapTradeFetcher,
  runSnapTradeLiveSync
} from "@/lib/snaptrade/sync";
import { shouldSkipSnapTradeSync } from "@/lib/snaptrade/sync-policy";
import { MARKET_DATA_QUEUE, VALUATION_QUEUE, type MarketDataJob, type ValuationJob } from "@/lib/analytics/types";
import { handleMarketDataJob } from "@/worker/jobs/market-data";
import { handleValuationJob } from "@/worker/jobs/valuation";
import { connection, valuationJobRetention, valuationQueue } from "@/worker/queues";
import { valuationTriggerJobId } from "@/worker/scheduling";

/**
 * Asks for a valuation rebuild after a sync that wrote ledger rows (SUCCEEDED or PARTIAL).
 * A queue failure is logged, never allowed to fail the sync job: the 15-minute valuation
 * tick picks the change up anyway.
 */
async function enqueuePostSyncValuation(userId: string) {
  try {
    await valuationQueue.add(
      "post-sync-valuation",
      { userId, reason: "post-sync" },
      { jobId: valuationTriggerJobId(userId, "post-sync", new Date()), ...valuationJobRetention }
    );
  } catch (error) {
    console.error(`Could not enqueue post-sync valuation for user ${userId}`, error);
  }
}

const syncWorker = new Worker(
  "sync",
  async (job) => {
    const { userId, connectionId, force } = job.data as {
      userId: string;
      connectionId: string;
      force?: boolean;
    };
    const startedAt = new Date();

    const brokerConnection = await prisma.brokerConnection.findFirst({
      where: { id: connectionId, userId }
    });
    if (!brokerConnection) throw new Error("Connection not found");

    // Skip before creating a SyncRun so 15-minute scheduler ticks between
    // provider refreshes do not accumulate no-op run rows.
    if (
      brokerConnection.method === ConnectionMethod.SNAPTRADE &&
      force !== true &&
      await shouldSkipSnapTradeSync(prisma, brokerConnection)
    ) {
      return;
    }

    const syncRun = await prisma.syncRun.create({
      data: { userId, connectionId, status: SyncRunStatus.RUNNING }
    });

    try {
      await job.updateProgress({ syncRunId: syncRun.id });
      if (brokerConnection.method === ConnectionMethod.SNAPTRADE) {
        const { credentials, auth } = await loadSnapTradeAuth(userId);
        const outcome = await runSnapTradeLiveSync({
          prisma,
          userId,
          connectionId,
          syncRunId: syncRun.id,
          fetcher: buildSnapTradeFetcher(credentials, auth),
          force: force === true
        });
        await applySnapTradeSyncOutcome({
          prisma,
          userId,
          connectionId,
          syncRunId: syncRun.id,
          startedAt,
          outcome
        });
        if (outcome.status === SyncRunStatus.PARTIAL) {
          console.error(
            `Sync run ${syncRun.id} for connection ${connectionId} completed PARTIAL: ${outcome.errors.join(" | ")}`
          );
        }
        if (outcome.status === SyncRunStatus.FAILED) {
          throw Object.assign(
            new Error(outcome.errors[0] ?? "SnapTrade sync failed"),
            { syncRunRecorded: true }
          );
        }
        await enqueuePostSyncValuation(userId);
        return;
      }

      await prisma.syncRun.update({
        where: { id: syncRun.id },
        data: {
          status: SyncRunStatus.SUCCEEDED,
          finishedAt: new Date(),
          durationMs: Date.now() - startedAt.getTime()
        }
      });
      await enqueuePostSyncValuation(userId);
    } catch (error) {
      if (!(error as { syncRunRecorded?: boolean }).syncRunRecorded) {
        await prisma.syncRun.update({
          where: { id: syncRun.id },
          data: {
            status: SyncRunStatus.FAILED,
            finishedAt: new Date(),
            durationMs: Date.now() - startedAt.getTime(),
            errorCount: 1,
            errorMessage: error instanceof Error ? error.message : "Unknown sync error"
          }
        });
      }
      throw error;
    }
  },
  { connection }
);

const reconciliationWorker = new Worker(
  "reconciliation",
  async (job) => {
    const { userId } = job.data as { userId: string };
    await runReconciliation(prisma, userId);
  },
  { connection }
);

// Analytics queues run one job at a time: market data respects provider rate limits, and a
// valuation build is a whole-user rebuild guarded by a one-RUNNING-per-user index.
const marketDataWorker = new Worker<MarketDataJob>(
  MARKET_DATA_QUEUE,
  async (job) => handleMarketDataJob(job.data, { prisma }),
  { connection, concurrency: 1 }
);

const valuationWorker = new Worker<ValuationJob>(
  VALUATION_QUEUE,
  async (job) => handleValuationJob(job.data, { prisma }),
  { connection, concurrency: 1 }
);

syncWorker.on("failed", (job, error) => {
  console.error(`Sync job ${job?.id} failed`, error);
});

reconciliationWorker.on("failed", (job, error) => {
  console.error(`Reconciliation job ${job?.id} failed`, error);
});

marketDataWorker.on("failed", (job, error) => {
  console.error(`Market-data job ${job?.id} failed`, error);
});

valuationWorker.on("failed", (job, error) => {
  console.error(`Valuation job ${job?.id} failed`, error);
});

console.log("Portfolytics workers started");
