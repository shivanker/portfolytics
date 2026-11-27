import { Queue } from "bullmq";
import { env } from "@/lib/env";
import { MARKET_DATA_QUEUE, VALUATION_QUEUE, type MarketDataJob, type ValuationJob } from "@/lib/analytics/types";

const redisUrl = new URL(env.REDIS_URL);

export const connection = {
  host: redisUrl.hostname,
  port: Number(redisUrl.port || 6379),
  username: redisUrl.username || undefined,
  password: redisUrl.password || undefined,
  maxRetriesPerRequest: null
};

export const syncQueue = new Queue("sync", { connection });
export const reconciliationQueue = new Queue("reconciliation", { connection });
export const marketDataQueue = new Queue<MarketDataJob>(MARKET_DATA_QUEUE, { connection });
export const valuationQueue = new Queue<ValuationJob>(VALUATION_QUEUE, { connection });

/** Keeps completed market-data window jobs long enough for jobId dedupe across ticks. */
export const marketDataJobRetention = {
  removeOnComplete: { age: 3 * 24 * 60 * 60 },
  removeOnFail: { age: 7 * 24 * 60 * 60 },
};

export const valuationJobRetention = {
  removeOnComplete: { age: 24 * 60 * 60, count: 1000 },
  removeOnFail: { age: 7 * 24 * 60 * 60, count: 1000 },
};
