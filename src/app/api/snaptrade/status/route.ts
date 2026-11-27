import { requireApiUser } from "@/lib/security/auth";
import { prisma } from "@/lib/prisma";
import { jsonError, noStoreJson } from "@/lib/api/response";
import { getSnapTradeSyncStatus } from "@/lib/snaptrade/sync-status";
import { getManualSyncJobStatus } from "@/lib/snaptrade/request-queue";

export async function GET(request: Request) {
  try {
    const user = await requireApiUser();
    const status = await getSnapTradeSyncStatus(prisma, user.id);
    const jobId = new URL(request.url).searchParams.get("jobId");
    if (jobId && status.connection) {
      if (jobId.length > 250) throw Object.assign(new Error("Sync job not found"), { status: 404 });
      try {
        status.job = await getManualSyncJobStatus(user.id, status.connection.id, jobId);
      } catch (error) {
        if (error instanceof Error && "status" in error && error.status === 404) throw error;
        // Stored progress remains available even if queue status cannot be read.
        status.queueUnavailable = true;
      }
    }
    return noStoreJson(status);
  } catch (error) {
    return jsonError(error);
  }
}
