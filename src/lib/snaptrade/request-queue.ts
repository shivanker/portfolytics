import { Queue } from "bullmq";
import { env } from "@/lib/env";
import type { SyncJobStatus } from "@/lib/snaptrade/sync-status";

// HTTP requests must fail promptly if Redis is unavailable. Workers keep their
// separate persistent Redis connection and retry policy.
async function withRequestQueue<T>(action: (queue: Queue) => Promise<T>): Promise<T> {
  const url = new URL(env.REDIS_URL);
  const queue = new Queue("sync", { connection: {
    host: url.hostname, port: Number(url.port || 6379),
    username: url.username || undefined, password: url.password || undefined,
    ...(url.protocol === "rediss:" ? { tls: {} } : {}),
    connectTimeout: 2000, commandTimeout: 3000,
    maxRetriesPerRequest: 1, enableOfflineQueue: false, retryStrategy: () => null
  } });
  queue.on("error", () => { /* Redis details must not reach the response. */ });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const operation = (async () => {
      await queue.waitUntilReady();
      return action(queue);
    })();
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Sync queue timed out")), 3500);
      })
    ]);
  } finally {
    clearTimeout(timer);
    await queue.close();
  }
}

export async function queueManualSnapTradeSync(userId: string, connectionId: string): Promise<string> {
  return withRequestQueue(async (queue) => {
    const jobId = `sync-${connectionId}-manual-${Math.floor(Date.now() / 60_000)}`;
    await queue.add("manual-sync", { userId, connectionId, force: true }, {
      jobId, removeOnComplete: 100, removeOnFail: 100
    });
    return jobId;
  });
}

export async function getManualSyncJobStatus(userId: string, connectionId: string, jobId: string): Promise<SyncJobStatus> {
  // Reject foreign identifiers before any Redis lookup; verify job ownership too.
  if (!jobId.startsWith(`sync-${connectionId}-manual-`) || !/^sync-[\w-]+-manual-\d+$/.test(jobId)) {
    throw Object.assign(new Error("Sync job not found"), { status: 404 });
  }
  return withRequestQueue(async (queue) => {
    const job = await queue.getJob(jobId);
    if (!job) return { state: "unknown", runId: null };
    if (job.data.userId !== userId || job.data.connectionId !== connectionId) {
      throw Object.assign(new Error("Sync job not found"), { status: 404 });
    }
    const state = await job.getState();
    const progress = job.progress;
    return {
      state: state === "active" ? "running" : state === "completed" ? "completed" : state === "failed" ? "failed"
        : ["waiting", "delayed", "prioritized", "waiting-children"].includes(state) ? "queued" : "unknown",
      runId: typeof progress === "object" && progress !== null && "syncRunId" in progress && typeof progress.syncRunId === "string"
        ? progress.syncRunId : null
    };
  });
}
