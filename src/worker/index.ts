import { Worker } from "bullmq";
import { prisma } from "@/lib/prisma";
import { runReconciliation } from "@/lib/ledger/reconciliation";
import { MARKET_DATA_QUEUE, VALUATION_QUEUE, type MarketDataJob, type ValuationJob } from "@/lib/analytics/types";
import { handleMarketDataJob } from "@/worker/jobs/market-data";
import { handleValuationJob } from "@/worker/jobs/valuation";
import { connection } from "@/worker/queues";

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
