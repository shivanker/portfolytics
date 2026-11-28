/**
 * What the Imports page lists (review 2, finding 8: every upload a user can be left with is
 * listed with a way to remove it): recent imports, every preview never committed whatever its
 * age (discard), every upload no import uses (delete), and how much of the storage caps is used.
 */
import { ImportBatchStatus, type PrismaClient } from "@prisma/client";
import { MAX_STAGED_IMPORTS, MAX_STORED_UPLOAD_BYTES, UNFINISHED_UPLOAD_MINUTES } from "@/lib/import/limits";
import type { VaultContext } from "@/lib/vault/context";
import { listImportBatches, type VaultImportBatch } from "@/lib/vault/repos/import-batches";
import { listUnimportedRawPayloads, storedRawPayloadBytes, type VaultRawPayload } from "@/lib/vault/repos/raw-payloads";

export const RECENT_IMPORTS = 20;

export type ImportsPageData = {
  /** The most recent imports of any status. */
  recent: VaultImportBatch[];
  /** Every staged import (a preview never committed), newest first, whatever its age. */
  staged: VaultImportBatch[];
  /** Uploads no import, transaction, or evidence uses: failed to parse, or staging never finished. */
  unimported: Array<Pick<VaultRawPayload, "id" | "sourceRef" | "replayStatus" | "errorMessage" | "sizeBytes" | "createdAt">>;
  storage: { usedBytes: number; maxBytes: number; staged: number; maxStaged: number };
};

export async function loadImportsPageData(prisma: PrismaClient, vault: VaultContext, now = new Date()): Promise<ImportsPageData> {
  const [recent, staged, unimported, usedBytes] = await Promise.all([
    listImportBatches(prisma, vault, { take: RECENT_IMPORTS }),
    listImportBatches(prisma, vault, { status: ImportBatchStatus.STAGED }),
    listUnimportedRawPayloads(prisma, vault, new Date(now.getTime() - UNFINISHED_UPLOAD_MINUTES * 60_000)),
    storedRawPayloadBytes(prisma, vault)
  ]);
  return {
    recent,
    staged,
    unimported: unimported.map(({ id, sourceRef, replayStatus, errorMessage, sizeBytes, createdAt }) => ({ id, sourceRef, replayStatus, errorMessage, sizeBytes, createdAt })),
    storage: { usedBytes, maxBytes: MAX_STORED_UPLOAD_BYTES, staged: staged.length, maxStaged: MAX_STAGED_IMPORTS }
  };
}
