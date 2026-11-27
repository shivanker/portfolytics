/**
 * The manual "recompute" request (TECH_PLAN 7.4): a bounded, request-scoped queue client on
 * VALUATION_QUEUE, following src/lib/snaptrade/request-queue.ts. It never imports
 * src/worker/queues.ts, whose persistent connection retries forever. Duplicate clicks within a
 * minute share one job (valuationTriggerJobId).
 */
import { Queue } from "bullmq";
import { VALUATION_QUEUE, type ValuationJob } from "@/lib/analytics/types";
import { env } from "@/lib/env";
import { valuationTriggerJobId } from "@/worker/scheduling";

export class ValuationQueueUnavailableError extends Error {
  readonly status = 503;
  constructor() {
    super("The valuation queue is unavailable. Try again shortly.");
    this.name = "ValuationQueueUnavailableError";
  }
}

async function withValuationQueue<T>(action: (queue: Queue<ValuationJob>) => Promise<T>): Promise<T> {
  const url = new URL(env.REDIS_URL);
  const queue = new Queue<ValuationJob>(VALUATION_QUEUE, {
    connection: {
      host: url.hostname,
      port: Number(url.port || 6379),
      username: url.username || undefined,
      password: url.password || undefined,
      ...(url.protocol === "rediss:" ? { tls: {} } : {}),
      connectTimeout: 2000,
      commandTimeout: 3000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      retryStrategy: () => null
    }
  });
  queue.on("error", () => {
    /* Redis details must not reach the response. */
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const operation = (async () => {
      await queue.waitUntilReady();
      return action(queue);
    })();
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Valuation queue timed out")), 3500);
      })
    ]);
  } catch {
    throw new ValuationQueueUnavailableError();
  } finally {
    clearTimeout(timer);
    await queue.close().catch(() => undefined);
  }
}

/** Enqueues a forced rebuild for the user; returns the job id. */
export async function queueValuationRecompute(userId: string, now: Date = new Date()): Promise<string> {
  const jobId = valuationTriggerJobId(userId, "manual", now);
  return withValuationQueue(async (queue) => {
    await queue.add("manual-valuation", { userId, reason: "manual", force: true }, { jobId, removeOnComplete: { age: 24 * 60 * 60, count: 1000 }, removeOnFail: { age: 7 * 24 * 60 * 60, count: 1000 } });
    return jobId;
  });
}
