/**
 * Stores an upload or evidence document verbatim, sealed, before anything is parsed
 * (docs/ARCHITECTURE.md "Ingestion Flow" step 1). The vault repository does the storage;
 * this is the entry point the import routes, manual evidence, and scripts call.
 */
import type { PrismaClient, RawPayloadKind } from "@prisma/client";
import type { VaultContext } from "@/lib/vault/context";
import { createRawPayload, sha256 } from "@/lib/vault/repos/raw-payloads";

export { sha256 };

export async function storeRawPayload(params: {
  prisma: PrismaClient;
  vault: VaultContext;
  kind: RawPayloadKind;
  provider: string;
  sourceRef?: string;
  content: string;
  metadata?: Record<string, unknown>;
}) {
  const { prisma, vault, ...input } = params;
  return createRawPayload(prisma, vault, input);
}
