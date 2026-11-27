import type { ConnectionStatus, PrismaClient, SyncRunStatus } from "@prisma/client";
import { getProviderSyncStatus, isProviderSyncPending, type ProviderSyncStatus } from "@/lib/snaptrade/provider-status";
import { INITIAL_SYNC_INTERVAL_MS, MIN_SYNC_INTERVAL_MS } from "@/lib/snaptrade/sync-policy";

export type SyncJobStatus = {
  state: "queued" | "running" | "completed" | "failed" | "unknown";
  runId: string | null;
};

export type SnapTradeSyncStatus = {
  connection: { id: string; status: ConnectionStatus } | null;
  provider: ProviderSyncStatus | null;
  automatic: boolean;
  intervalMinutes: number;
  latestRun: {
    id: string;
    status: SyncRunStatus;
    startedAt: string;
    finishedAt: string | null;
    responsesReceived: number;
    inserted: number;
    duplicates: number;
    conflicts: number;
    errors: number;
  } | null;
  job: SyncJobStatus | null;
  queueUnavailable: boolean;
};

// Match the connection chosen by the manual-sync route deterministically.
export async function getSnapTradeSyncStatus(prisma: PrismaClient, userId: string): Promise<SnapTradeSyncStatus> {
  const connection = await prisma.brokerConnection.findFirst({
    where: { userId, method: "SNAPTRADE" },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, status: true }
  });
  const result: SnapTradeSyncStatus = {
    connection, provider: null, automatic: false, intervalMinutes: MIN_SYNC_INTERVAL_MS / 60_000,
    latestRun: null, job: null, queueUnavailable: false
  };
  if (!connection) return result;
  const [provider, run] = await Promise.all([
    getProviderSyncStatus(prisma, userId, connection.id),
    prisma.syncRun.findFirst({
      where: { userId, connectionId: connection.id },
      orderBy: [{ startedAt: "desc" }, { id: "desc" }],
      select: {
        id: true, status: true, startedAt: true, finishedAt: true,
        insertedCount: true, duplicateCount: true, conflictCount: true, errorCount: true
      }
    })
  ]);
  result.provider = provider;
  result.automatic = ["NEEDS_SETUP", "ACTIVE", "STALE"].includes(connection.status);
  result.intervalMinutes = (isProviderSyncPending(provider) ? INITIAL_SYNC_INTERVAL_MS : MIN_SYNC_INTERVAL_MS) / 60_000;
  if (run) {
    const scope = { userId, connectionId: connection.id, syncRunId: run.id };
    const [responsesReceived, imports] = await Promise.all([
      prisma.rawPayload.count({ where: scope }),
      prisma.importBatch.aggregate({
        where: { userId, connectionId: connection.id, rawPayload: scope },
        _sum: { insertedCount: true, duplicateCount: true, conflictCount: true, errorCount: true }
      })
    ]);
    const running = run.status === "RUNNING";
    result.latestRun = {
      id: run.id, status: run.status,
      startedAt: run.startedAt.toISOString(), finishedAt: run.finishedAt?.toISOString() ?? null,
      responsesReceived,
      inserted: running ? imports._sum.insertedCount ?? 0 : run.insertedCount,
      duplicates: running ? imports._sum.duplicateCount ?? 0 : run.duplicateCount,
      conflicts: running ? imports._sum.conflictCount ?? 0 : run.conflictCount,
      errors: running ? imports._sum.errorCount ?? 0 : run.errorCount
    };
  }
  return result;
}
