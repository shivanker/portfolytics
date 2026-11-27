import { ConnectionMethod, ConnectionStatus } from "@prisma/client";
import { jsonError, noStoreJson } from "@/lib/api/response";
import { prisma } from "@/lib/prisma";
import { requireApiUser } from "@/lib/security/auth";
import { queueManualSnapTradeSync } from "@/lib/snaptrade/request-queue";

export async function POST() {
  try {
    const user = await requireApiUser();
    const connection = await prisma.brokerConnection.findFirst({
      where: { userId: user.id, method: ConnectionMethod.SNAPTRADE },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }]
    });
    if (!connection) {
      throw Object.assign(new Error("Configure SnapTrade credentials before syncing"), {
        status: 400
      });
    }
    if (connection.status === ConnectionStatus.DISABLED) {
      throw Object.assign(new Error("This SnapTrade connection is disabled"), { status: 409 });
    }

    const jobId = await queueManualSnapTradeSync(user.id, connection.id);
    return noStoreJson({ ok: true, connectionId: connection.id, jobId }, { status: 202 });
  } catch (error) {
    return jsonError(error, "Could not queue a sync. Please try again shortly.");
  }
}
