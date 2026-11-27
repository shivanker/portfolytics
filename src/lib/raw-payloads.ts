import crypto from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { RawPayloadKind } from "@prisma/client";

export function sha256(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

export async function storeRawPayload(params: {
  prisma: PrismaClient;
  userId: string;
  connectionId?: string | null;
  syncRunId?: string | null;
  kind: RawPayloadKind;
  provider: string;
  sourceRef?: string;
  content: string;
  metadata?: Record<string, unknown>;
}) {
  const { prisma, userId, connectionId, syncRunId, kind, provider, sourceRef, content, metadata } =
    params;

  if (connectionId) {
    const connection = await prisma.brokerConnection.findFirst({
      where: { id: connectionId, userId },
      select: { id: true }
    });
    if (!connection) {
      throw Object.assign(new Error("Broker connection not found"), { status: 404 });
    }
  }

  if (syncRunId) {
    const syncRun = await prisma.syncRun.findFirst({
      where: { id: syncRunId, userId },
      select: { connectionId: true }
    });
    if (!syncRun) {
      throw Object.assign(new Error("Sync run not found"), { status: 404 });
    }
    if ((syncRun.connectionId ?? null) !== (connectionId ?? null)) {
      throw Object.assign(new Error("Raw payload connection does not match its sync run"), {
        status: 400
      });
    }
  }

  return prisma.rawPayload.create({
    data: {
      userId,
      connectionId: connectionId ?? undefined,
      syncRunId: syncRunId ?? undefined,
      kind,
      provider,
      sourceRef,
      sha256: sha256(content),
      content,
      metadata: metadata as Prisma.InputJsonValue | undefined
    }
  });
}
