import crypto from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { RawPayloadKind } from "@prisma/client";

export function sha256(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

export async function storeRawPayload(params: {
  prisma: PrismaClient;
  userId: string;
  kind: RawPayloadKind;
  provider: string;
  sourceRef?: string;
  content: string;
  metadata?: Record<string, unknown>;
}) {
  const { prisma, userId, kind, provider, sourceRef, content, metadata } = params;

  return prisma.rawPayload.create({
    data: {
      userId,
      kind,
      provider,
      sourceRef,
      sha256: sha256(content),
      content,
      metadata: metadata as Prisma.InputJsonValue | undefined
    }
  });
}
