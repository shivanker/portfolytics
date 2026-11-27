import { ConnectionMethod, ConnectionStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { MarketDataJob } from "@/lib/analytics/types";
import {
  marketDataJobRetention,
  marketDataQueue,
  reconciliationQueue,
  syncQueue,
  valuationJobRetention,
  valuationQueue,
} from "@/worker/queues";
import { marketDataWindowJobId, scheduledJobId, schedulingIntervalMs } from "@/worker/scheduling";

const marketDataWindows: Array<{ window: "am" | "pm" | "prune"; job: MarketDataJob }> = [
  { window: "prune", job: { kind: "prune" } },
  { window: "am", job: { kind: "refresh", reason: "scheduled-am" } },
  { window: "pm", job: { kind: "refresh", reason: "scheduled-pm" } },
];

async function enqueueScheduledJobs() {
  const scheduledAt = Date.now();
  const activeConnections = await prisma.brokerConnection.findMany({
    // SnapTrade connections exist only once BYOK credentials are saved, so
    // NEEDS_SETUP means "never synced" and the first scheduled run bootstraps it.
    where: {
      method: ConnectionMethod.SNAPTRADE,
      status: {
        in: [ConnectionStatus.NEEDS_SETUP, ConnectionStatus.ACTIVE, ConnectionStatus.STALE]
      }
    },
    select: { id: true, userId: true }
  });

  for (const connection of activeConnections) {
    await syncQueue.add(
      "scheduled-sync",
      { userId: connection.userId, connectionId: connection.id },
      {
        jobId: scheduledJobId("sync", connection.id, scheduledAt),
        removeOnComplete: 100,
        removeOnFail: 100,
      },
    );
  }

  const users = await prisma.user.findMany({ select: { id: true } });
  for (const user of users) {
    await reconciliationQueue.add(
      "scheduled-reconciliation",
      { userId: user.id },
      {
        jobId: scheduledJobId("reconciliation", user.id, scheduledAt),
        removeOnComplete: 100,
        removeOnFail: 100,
      },
    );
  }

  // Every user, every tick: the inputs-hash check makes an unchanged build a cheap no-op,
  // and it picks up ledger changes made by CLI corrections and rollbacks.
  for (const user of users) {
    await valuationQueue.add(
      "scheduled-valuation",
      { userId: user.id, reason: "scheduled" },
      { jobId: scheduledJobId("valuation", user.id, scheduledAt), ...valuationJobRetention },
    );
  }

  const now = new Date(scheduledAt);
  for (const { window, job } of marketDataWindows) {
    const jobId = marketDataWindowJobId(window, now);
    if (!jobId) continue;
    await marketDataQueue.add(`scheduled-${window}`, job, { jobId, ...marketDataJobRetention });
  }
}

enqueueScheduledJobs().catch((error) => {
  console.error("Initial scheduling failed", error);
});

setInterval(() => {
  enqueueScheduledJobs().catch((error) => {
    console.error("Scheduled enqueue failed", error);
  });
}, schedulingIntervalMs);

console.log("Portfolytics scheduler started");
