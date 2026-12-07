/**
 * Raw payloads: the only module that reads or writes `RawPayload`. Every upload (and every
 * manual broker-evidence document) is stored verbatim here before anything is normalized.
 *
 * Stored layout: plaintext `id`, `userId`, `kind`, `replayStatus`, `sizeBytes`, `createdAt`,
 * and `contentIndex` (the content-identity blind index of the content's SHA-256). Sealed:
 * `content` (compressed, its own column, so listing and claiming never inflate a file),
 * `payload` (provider, source reference, SHA-256, metadata, and a copy of `kind`), and
 * `errorMessage` (only when processing failed). The copy of `kind` and the content index are
 * checked on every read.
 */
import { createHash } from "node:crypto";
import { ImportBatchStatus, Prisma, RawPayloadKind, ReplayStatus } from "@prisma/client";
import { z } from "zod";
import { definePayloadCodec } from "@/lib/vault/codec";
import type { VaultContext } from "@/lib/vault/context";
import { contentIdentityIndex } from "@/lib/vault/indexes";
import { checkCopies, checkIndex, newRowId, openColumn, sealColumn, type Db } from "@/lib/vault/rows";
import { withUserWriteLock } from "@/lib/security/move-lock";
import { zJson, type JsonValue } from "@/lib/vault/repos/json";

export function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

const rawPayloadPayload = z
  .object({
    kind: z.nativeEnum(RawPayloadKind),
    provider: z.string(),
    sourceRef: z.string().nullable(),
    sha256: z.string(),
    metadata: zJson.nullable()
  })
  .strict();
type RawPayloadPayload = z.infer<typeof rawPayloadPayload>;

export const RAW_PAYLOAD_PAYLOAD = definePayloadCodec<RawPayloadPayload>("vault.rawPayload", rawPayloadPayload);
export const RAW_PAYLOAD_CONTENT = definePayloadCodec<string>("vault.rawPayload.content", z.string());
export const RAW_PAYLOAD_ERROR = definePayloadCodec<string>("vault.rawPayload.error", z.string());

/** A raw payload without its content (listing, claiming, provenance checks). */
export type VaultRawPayload = {
  id: string;
  userId: string;
  kind: RawPayloadKind;
  provider: string;
  sourceRef: string | null;
  sha256: string;
  metadata: JsonValue | null;
  replayStatus: ReplayStatus;
  errorMessage: string | null;
  sizeBytes: number;
  createdAt: Date;
};

export type VaultRawPayloadWithContent = VaultRawPayload & { content: string };

const SELECT = {
  id: true,
  userId: true,
  kind: true,
  replayStatus: true,
  sizeBytes: true,
  contentIndex: true,
  payload: true,
  errorMessage: true,
  createdAt: true
} as const;
type StoredRawPayload = Prisma.RawPayloadGetPayload<{ select: typeof SELECT }>;

const column = (rowId: string, name: "payload" | "content" | "errorMessage") => ({ table: "RawPayload", column: name, rowId }) as const;

function decode(vault: VaultContext, row: StoredRawPayload): VaultRawPayload {
  const payload = openColumn(vault, RAW_PAYLOAD_PAYLOAD, column(row.id, "payload"), row.payload);
  checkCopies("RawPayload", row.id, { kind: [row.kind, payload.kind] });
  checkIndex("RawPayload", row.id, "contentIndex", row.contentIndex, contentIdentityIndex(vault, payload.sha256));
  return {
    id: row.id,
    userId: row.userId,
    kind: row.kind,
    provider: payload.provider,
    sourceRef: payload.sourceRef,
    sha256: payload.sha256,
    metadata: payload.metadata,
    replayStatus: row.replayStatus,
    errorMessage: row.errorMessage ? openColumn(vault, RAW_PAYLOAD_ERROR, column(row.id, "errorMessage"), row.errorMessage) : null,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt
  };
}

/** What JSON storage kept of metadata: exactly `JSON.parse(JSON.stringify(metadata))`. */
function asStoredJson(metadata: Record<string, unknown> | undefined): JsonValue | null {
  return metadata === undefined ? null : (JSON.parse(JSON.stringify(metadata)) as JsonValue);
}

/**
 * Stores one create-only raw occurrence, sealed, before anything is parsed. Identical bytes
 * stay distinct occurrences.
 */
export async function createRawPayload(
  db: Db,
  vault: VaultContext,
  input: { kind: RawPayloadKind; provider: string; sourceRef?: string; content: string; metadata?: Record<string, unknown> }
): Promise<VaultRawPayloadWithContent> {
  return withUserWriteLock(db, vault.userId, async (tx) => {
    const id = newRowId();
    const digest = sha256(input.content);
    const payload: RawPayloadPayload = { kind: input.kind, provider: input.provider, sourceRef: input.sourceRef ?? null, sha256: digest, metadata: asStoredJson(input.metadata) };
    const row = await tx.rawPayload.create({
      data: {
        id,
        userId: vault.userId,
        kind: input.kind,
        sizeBytes: Buffer.byteLength(input.content, "utf8"),
        contentIndex: contentIdentityIndex(vault, digest),
        content: sealColumn(vault, RAW_PAYLOAD_CONTENT, column(id, "content"), input.content, { compress: true }),
        payload: sealColumn(vault, RAW_PAYLOAD_PAYLOAD, column(id, "payload"), payload)
      },
      select: SELECT
    });
    return { ...decode(vault, row), content: input.content };
  });
}

/** One of the user's raw payloads without its content, or null. */
export async function getRawPayload(db: Db, vault: VaultContext, id: string): Promise<VaultRawPayload | null> {
  const row = await db.rawPayload.findFirst({ where: { id, userId: vault.userId }, select: SELECT });
  return row ? decode(vault, row) : null;
}

/**
 * The raw payloads, without their content, of the user's committed import batches other than
 * `exceptBatchId`, each with its batch id. For the rollback's check of match records
 * (`MATCH_RECORD_KEY` in src/lib/ledger/ingestion.ts): only the sealed `payload` column is opened.
 */
export async function listCommittedBatchPayloads(db: Db, vault: VaultContext, exceptBatchId: string): Promise<Array<VaultRawPayload & { importBatchId: string }>> {
  const rows = await db.rawPayload.findMany({
    where: { userId: vault.userId, importBatch: { status: ImportBatchStatus.COMMITTED, id: { not: exceptBatchId } } },
    select: { ...SELECT, importBatch: { select: { id: true } } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }]
  });
  return rows.flatMap((row) => (row.importBatch ? [{ ...decode(vault, row), importBatchId: row.importBatch.id }] : []));
}

/** One of the user's raw payloads with its content, decrypted and inflated, or null. For replay and export. */
export async function getRawPayloadWithContent(db: Db, vault: VaultContext, id: string): Promise<VaultRawPayloadWithContent | null> {
  const row = await db.rawPayload.findFirst({ where: { id, userId: vault.userId }, select: { ...SELECT, content: true } });
  if (!row) return null;
  return { ...decode(vault, row), content: openColumn(vault, RAW_PAYLOAD_CONTENT, column(row.id, "content"), row.content) };
}

/** A raw payload with what already consumes it: its import batch and broker snapshot sets. */
export async function getRawPayloadForClaim(db: Db, vault: VaultContext, id: string): Promise<(VaultRawPayload & { importBatchId: string | null; snapshotSetCount: number }) | null> {
  const row = await db.rawPayload.findFirst({
    where: { id, userId: vault.userId },
    select: { ...SELECT, importBatch: { select: { id: true } }, _count: { select: { brokerSnapshotSets: true } } }
  });
  if (!row) return null;
  return { ...decode(vault, row), importBatchId: row.importBatch?.id ?? null, snapshotSetCount: row._count.brokerSnapshotSets };
}

/** PENDING to PARSED, atomically; false when another request already processed it. */
/**
 * Deletes one of the user's raw payloads when nothing references it any more: no import batch,
 * no transaction, no broker evidence (checked in the same statement). Returns whether it was
 * deleted. Used when a staged upload is discarded.
 */
export async function deleteRawPayloadIfUnreferenced(db: Db, vault: VaultContext, id: string): Promise<boolean> {
  return withUserWriteLock(db, vault.userId, async (tx) => {
    const deleted = await tx.rawPayload.deleteMany({
      where: { id, userId: vault.userId, importBatch: { is: null }, transactions: { none: {} }, brokerSnapshotSets: { none: {} } }
    });
    return deleted.count === 1;
  });
}

export async function claimRawPayload(db: Db, vault: VaultContext, id: string): Promise<boolean> {
  return withUserWriteLock(db, vault.userId, async (tx) => {
    const claim = await tx.rawPayload.updateMany({
      where: { id, userId: vault.userId, replayStatus: ReplayStatus.PENDING },
      data: { replayStatus: ReplayStatus.PARSED, errorMessage: null }
    });
    return claim.count === 1;
  });
}

/** PENDING to FAILED with a sealed reason, atomically; false when it was already processed. */
export async function failRawPayload(db: Db, vault: VaultContext, id: string, message: string): Promise<boolean> {
  return withUserWriteLock(db, vault.userId, async (tx) => {
    const failed = await tx.rawPayload.updateMany({
      where: { id, userId: vault.userId, replayStatus: ReplayStatus.PENDING },
      data: { replayStatus: ReplayStatus.FAILED, errorMessage: sealColumn(vault, RAW_PAYLOAD_ERROR, column(id, "errorMessage"), message) }
    });
    return failed.count === 1;
  });
}

/** The user's raw payloads with this content (same SHA-256), newest first, without content. */
export async function findRawPayloadsByContent(db: Db, vault: VaultContext, content: string): Promise<VaultRawPayload[]> {
  const rows = await db.rawPayload.findMany({
    where: { userId: vault.userId, contentIndex: contentIdentityIndex(vault, sha256(content)) },
    select: SELECT,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }]
  });
  return rows.map((row) => decode(vault, row));
}

/**
 * The ids of the user's raw payloads, oldest first (creation time, then id), for a reader that
 * opens one payload at a time (`getRawPayloadWithContent`) instead of holding every upload at
 * once (the streamed export).
 */
export async function listRawPayloadIds(db: Db, vault: VaultContext): Promise<string[]> {
  const rows = await db.rawPayload.findMany({ where: { userId: vault.userId }, select: { id: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  return rows.map((row) => row.id);
}

/**
 * The user's uploads that no import, transaction, or evidence uses (review 2, finding 8): files
 * that failed to parse (FAILED), and files whose staging never finished (PENDING with no batch,
 * older than `pendingBefore`, so a preview still being staged is not listed). Newest first,
 * without content. These are what the Imports page offers to delete.
 */
export async function listUnimportedRawPayloads(db: Db, vault: VaultContext, pendingBefore: Date): Promise<VaultRawPayload[]> {
  const rows = await db.rawPayload.findMany({
    where: {
      userId: vault.userId,
      importBatch: { is: null },
      transactions: { none: {} },
      brokerSnapshotSets: { none: {} },
      OR: [{ replayStatus: ReplayStatus.FAILED }, { replayStatus: ReplayStatus.PENDING, createdAt: { lt: pendingBefore } }]
    },
    select: SELECT,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }]
  });
  return rows.map((row) => decode(vault, row));
}

/** The bytes of every upload the user has stored (plaintext sizes, so nothing is decrypted). */
export async function storedRawPayloadBytes(db: Db, vault: VaultContext): Promise<number> {
  const total = await db.rawPayload.aggregate({ where: { userId: vault.userId }, _sum: { sizeBytes: true } });
  return total._sum.sizeBytes ?? 0;
}
