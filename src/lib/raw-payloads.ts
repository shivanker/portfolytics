import crypto from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { RawPayloadKind } from "@prisma/client";
import type { VaultContext } from "@/lib/vault/context";

export function sha256(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

export async function storeRawPayload(params: {
  prisma: PrismaClient;
  vault: VaultContext;
  kind: RawPayloadKind;
  provider: string;
  sourceRef?: string;
  content: string;
  metadata?: Record<string, unknown>;
}) {
  const { prisma, vault, kind, provider, sourceRef, content, metadata } = params;
  const userId = vault.userId;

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
