import type { PrismaClient } from "@prisma/client";
import { getProviderSyncStatus, isProviderSyncPending } from "@/lib/snaptrade/provider-status";
import { schedulingIntervalMs } from "@/worker/scheduling";

export const MIN_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const INITIAL_SYNC_INTERVAL_MS = schedulingIntervalMs;

export async function shouldSkipSnapTradeSync(
  prisma: PrismaClient,
  connection: { id: string; userId: string; lastSyncedAt: Date | null },
  now: Date = new Date()
): Promise<boolean> {
  if (!connection.lastSyncedAt) return false;
  const elapsed = now.getTime() - connection.lastSyncedAt.getTime();
  if (elapsed >= MIN_SYNC_INTERVAL_MS) return false;
  // A scheduled run finishes after its tick begins. Waiting a full 15 minutes
  // from completion would skip the next tick and accidentally retry every 30.
  // A short gap also avoids a scheduled fetch immediately after a manual one.
  if (elapsed < 60_000) return true;
  const provider = await getProviderSyncStatus(prisma, connection.userId, connection.id);
  return !isProviderSyncPending(provider);
}
