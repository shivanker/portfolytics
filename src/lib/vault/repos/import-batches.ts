/**
 * Import batches and their rows: the only module that reads or writes `ImportBatch` and
 * `ImportRow`.
 *
 * `ImportBatch` keeps ids, the raw payload link, status, source, counts, and timestamps in
 * plaintext; the file name and, for an uploaded statement, its summary (format, parse
 * options, held-out rows, self-check, staged evidence) are sealed in `payload` together with
 * authenticated copies of `source` and `rawPayloadId`. `ImportRow` keeps ids, the batch link, row number, disposition,
 * and the transaction link in plaintext; the canonical row, its errors or conflict fields,
 * and its dedupe key are sealed in `payload` together with authenticated copies of the batch
 * id, row number, and disposition. Copies are compared on every read. The transaction link is
 * not copied: deleting a transaction (a rollback) clears it through the foreign key.
 *
 * An import row has no user column; its payload is bound to the batch owner's id.
 */
import { ImportBatchStatus, ImportRowDisposition, Prisma, TransactionSource } from "@prisma/client";
import { z } from "zod";
import { zInteger } from "@/lib/zod-compat";
import { definePayloadCodec } from "@/lib/vault/codec";
import type { VaultContext } from "@/lib/vault/context";
import { zJson, type JsonValue } from "@/lib/vault/repos/json";
import { checkCopies, newRowId, openColumn, sealColumn, type Db } from "@/lib/vault/rows";
import { withUserWriteLock } from "@/lib/security/move-lock";

const batchPayload = z
  .object({
    filename: z.string().nullable(),
    /**
     * The statement summary of an uploaded file (src/lib/import/statements.ts): format, parse
     * options, accounts, held-out rows, self-check, and staged evidence. Opaque JSON here; the
     * statement module validates its shape. Absent on batches staged by scripts.
     */
    statement: zJson.optional(),
    source: z.nativeEnum(TransactionSource),
    rawPayloadId: z.string()
  })
  .strict();
type BatchPayload = z.infer<typeof batchPayload>;
export const IMPORT_BATCH_PAYLOAD = definePayloadCodec<BatchPayload>("vault.importBatch", batchPayload);

const rowPayload = z
  .object({
    importBatchId: z.string(),
    rowNumber: zInteger(),
    disposition: z.nativeEnum(ImportRowDisposition),
    canonical: zJson,
    errors: zJson.nullable(),
    dedupKey: z.string().nullable()
  })
  .strict();
type RowPayload = z.infer<typeof rowPayload>;
export const IMPORT_ROW_PAYLOAD = definePayloadCodec<RowPayload>("vault.importRow", rowPayload);

export type ImportCounts = {
  rowCount?: number;
  insertedCount: number;
  skippedCount?: number;
  duplicateCount: number;
  conflictCount: number;
  errorCount: number;
  heldOutCount?: number;
};

export type VaultImportRow = {
  id: string;
  importBatchId: string;
  rowNumber: number;
  disposition: ImportRowDisposition;
  /** The canonical transaction as JSON (dates and decimals as strings), exactly as staged. */
  canonical: JsonValue;
  /** INVALID: the reasons; CONFLICT: the conflicting fields; otherwise null. */
  errors: JsonValue | null;
  dedupKey: string | null;
  transactionId: string | null;
  createdAt: Date;
};

export type VaultImportBatch = {
  id: string;
  userId: string;
  rawPayloadId: string;
  status: ImportBatchStatus;
  source: TransactionSource;
  filename: string | null;
  /** The statement summary of an uploaded file, or null for a script's batch. */
  statement: JsonValue | null;
  rowCount: number;
  insertedCount: number;
  skippedCount: number;
  duplicateCount: number;
  conflictCount: number;
  errorCount: number;
  heldOutCount: number;
  committedAt: Date | null;
  rolledBackAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export type VaultImportBatchWithRows = VaultImportBatch & { rows: VaultImportRow[] };

const BATCH_SELECT = {
  id: true,
  userId: true,
  rawPayloadId: true,
  status: true,
  source: true,
  payload: true,
  rowCount: true,
  insertedCount: true,
  skippedCount: true,
  duplicateCount: true,
  conflictCount: true,
  errorCount: true,
  heldOutCount: true,
  committedAt: true,
  rolledBackAt: true,
  createdAt: true,
  updatedAt: true
} as const;
const ROW_SELECT = { id: true, importBatchId: true, rowNumber: true, disposition: true, transactionId: true, payload: true, createdAt: true } as const;
type StoredBatch = Prisma.ImportBatchGetPayload<{ select: typeof BATCH_SELECT }>;
type StoredRow = Prisma.ImportRowGetPayload<{ select: typeof ROW_SELECT }>;

const batchColumn = (rowId: string) => ({ table: "ImportBatch", column: "payload", rowId }) as const;
const rowColumn = (rowId: string) => ({ table: "ImportRow", column: "payload", rowId }) as const;

function decodeBatch(vault: VaultContext, row: StoredBatch): VaultImportBatch {
  const payload = openColumn(vault, IMPORT_BATCH_PAYLOAD, batchColumn(row.id), row.payload);
  checkCopies("ImportBatch", row.id, { source: [row.source, payload.source], rawPayloadId: [row.rawPayloadId, payload.rawPayloadId] });
  const { payload: _sealed, ...plain } = row;
  void _sealed;
  return { ...plain, filename: payload.filename, statement: payload.statement ?? null };
}

function decodeRow(vault: VaultContext, row: StoredRow): VaultImportRow {
  const payload = openColumn(vault, IMPORT_ROW_PAYLOAD, rowColumn(row.id), row.payload);
  checkCopies("ImportRow", row.id, {
    importBatchId: [row.importBatchId, payload.importBatchId],
    rowNumber: [row.rowNumber, payload.rowNumber],
    disposition: [row.disposition, payload.disposition]
  });
  return {
    id: row.id,
    importBatchId: row.importBatchId,
    rowNumber: row.rowNumber,
    disposition: row.disposition,
    canonical: payload.canonical,
    errors: payload.errors,
    dedupKey: payload.dedupKey,
    transactionId: row.transactionId,
    createdAt: row.createdAt
  };
}

export type NewImportRow = {
  rowNumber: number;
  disposition: ImportRowDisposition;
  canonical: JsonValue;
  errors: JsonValue | null;
  dedupKey: string | null;
  transactionId: string | null;
};

function batchPayloadOf(input: { filename: string | null; source: TransactionSource; rawPayloadId: string; statement?: JsonValue | null }): BatchPayload {
  return {
    filename: input.filename,
    ...(input.statement === undefined || input.statement === null ? {} : { statement: input.statement }),
    source: input.source,
    rawPayloadId: input.rawPayloadId
  };
}

/**
 * Stages a batch and all its rows in one statement. The caller has claimed the raw payload in
 * the same transaction; the unique `rawPayloadId` makes a second batch for it fail (P2002).
 */
export async function createImportBatch(
  db: Db,
  vault: VaultContext,
  input: { rawPayloadId: string; source: TransactionSource; filename: string | null; counts: ImportCounts; rows: NewImportRow[]; statement?: JsonValue }
): Promise<VaultImportBatchWithRows> {
  return withUserWriteLock(db, vault.userId, async (tx) => {
    const id = newRowId();
    const rows = input.rows.map((row) => {
      const rowId = newRowId();
      const payload: RowPayload = { importBatchId: id, rowNumber: row.rowNumber, disposition: row.disposition, canonical: row.canonical, errors: row.errors, dedupKey: row.dedupKey };
      return { id: rowId, rowNumber: row.rowNumber, disposition: row.disposition, transactionId: row.transactionId, payload: sealColumn(vault, IMPORT_ROW_PAYLOAD, rowColumn(rowId), payload) };
    });
    const created = await tx.importBatch.create({
      data: {
        id,
        userId: vault.userId,
        rawPayloadId: input.rawPayloadId,
        source: input.source,
        payload: sealColumn(vault, IMPORT_BATCH_PAYLOAD, batchColumn(id), batchPayloadOf(input)),
        rowCount: input.counts.rowCount ?? input.rows.length,
        insertedCount: input.counts.insertedCount,
        skippedCount: input.counts.skippedCount ?? 0,
        duplicateCount: input.counts.duplicateCount,
        conflictCount: input.counts.conflictCount,
        errorCount: input.counts.errorCount,
        heldOutCount: input.counts.heldOutCount ?? 0,
        rows: { create: rows }
      },
      select: { ...BATCH_SELECT, rows: { select: ROW_SELECT, orderBy: { rowNumber: "asc" } } }
    });
    return { ...decodeBatch(vault, created), rows: created.rows.map((row) => decodeRow(vault, row)) };
  });
}

/** One of the user's batches, or null. */
export async function getImportBatch(db: Db, vault: VaultContext, id: string): Promise<VaultImportBatch | null> {
  const row = await db.importBatch.findFirst({ where: { id, userId: vault.userId }, select: BATCH_SELECT });
  return row ? decodeBatch(vault, row) : null;
}

/** One of the user's batches with its rows in row order, or null. */
export async function getImportBatchWithRows(db: Db, vault: VaultContext, id: string): Promise<VaultImportBatchWithRows | null> {
  const row = await db.importBatch.findFirst({
    where: { id, userId: vault.userId },
    select: { ...BATCH_SELECT, rows: { select: ROW_SELECT, orderBy: { rowNumber: "asc" } } }
  });
  return row ? { ...decodeBatch(vault, row), rows: row.rows.map((r) => decodeRow(vault, r)) } : null;
}

/** The user's batches without their rows, newest first (creation time, then id) unless `oldestFirst`; only those of `status` when given. */
export async function listImportBatches(db: Db, vault: VaultContext, options: { take?: number; oldestFirst?: boolean; status?: ImportBatchStatus } = {}): Promise<VaultImportBatch[]> {
  const direction = options.oldestFirst ? "asc" : "desc";
  const rows = await db.importBatch.findMany({
    where: { userId: vault.userId, ...(options.status ? { status: options.status } : {}) },
    select: BATCH_SELECT,
    orderBy: [{ createdAt: direction }, { id: direction }],
    take: options.take
  });
  return rows.map((row) => decodeBatch(vault, row));
}

/**
 * One page of one of the user's batches' rows in row order, after row number `afterRowNumber`
 * (row numbers are unique within a batch), for a reader that must not hold a whole batch at
 * once (the streamed export). A batch that is not the user's has no rows.
 */
export async function pageImportRows(db: Db, vault: VaultContext, importBatchId: string, afterRowNumber: number | null, take: number): Promise<VaultImportRow[]> {
  if (!Number.isInteger(take) || take < 1) throw new RangeError("An import-row page needs a positive whole size");
  const rows = await db.importRow.findMany({
    where: { importBatchId, importBatch: { userId: vault.userId }, ...(afterRowNumber === null ? {} : { rowNumber: { gt: afterRowNumber } }) },
    select: ROW_SELECT,
    orderBy: { rowNumber: "asc" },
    take
  });
  return rows.map((row) => decodeRow(vault, row));
}

/** Records a row's classification at commit time (re-sealing its payload). */
export async function updateImportRow(
  db: Db,
  vault: VaultContext,
  row: VaultImportRow,
  change: { disposition: ImportRowDisposition; dedupKey: string | null; transactionId: string | null; errors: JsonValue | null }
): Promise<void> {
  return withUserWriteLock(db, vault.userId, async (tx) => {
    const payload: RowPayload = { importBatchId: row.importBatchId, rowNumber: row.rowNumber, disposition: change.disposition, canonical: row.canonical, errors: change.errors, dedupKey: change.dedupKey };
    await tx.importRow.update({
      where: { id: row.id },
      data: { disposition: change.disposition, transactionId: change.transactionId, payload: sealColumn(vault, IMPORT_ROW_PAYLOAD, rowColumn(row.id), payload) }
    });
  });
}

export type ImportRowUpdate = {
  row: VaultImportRow;
  change: { disposition: ImportRowDisposition; dedupKey: string | null; transactionId: string | null; errors: JsonValue | null };
};

/**
 * Records many rows' classifications at commit time in a few statements (500 rows each), each
 * payload re-sealed exactly as `updateImportRow` seals it. Only rows of the user's own batches
 * are touched.
 */
export async function updateImportRows(db: Db, vault: VaultContext, updates: readonly ImportRowUpdate[]): Promise<void> {
  return withUserWriteLock(db, vault.userId, async (tx) => {
    for (let i = 0; i < updates.length; i += 500) {
      const values = updates.slice(i, i + 500).map(({ row, change }) => {
        const payload: RowPayload = { importBatchId: row.importBatchId, rowNumber: row.rowNumber, disposition: change.disposition, canonical: row.canonical, errors: change.errors, dedupKey: change.dedupKey };
        const sealed = Buffer.from(sealColumn(vault, IMPORT_ROW_PAYLOAD, rowColumn(row.id), payload));
        return Prisma.sql`(${row.id}, ${change.disposition}::"ImportRowDisposition", ${change.transactionId}::text, ${sealed}::bytea)`;
      });
      await tx.$executeRaw(Prisma.sql`
        UPDATE "ImportRow" AS r
        SET disposition = v.disposition, "transactionId" = v.transaction_id, payload = v.payload
        FROM (VALUES ${Prisma.join(values)}) AS v(id, disposition, transaction_id, payload)
        WHERE r.id = v.id AND r."importBatchId" IN (SELECT id FROM "ImportBatch" WHERE "userId" = ${vault.userId})`);
    }
  });
}

/**
 * STAGED to COMMITTED with the commit's counts. `statement`, when given, replaces the batch's
 * statement summary (the commit records what happened to the staged evidence), re-sealed with
 * the same file name and authenticated copies.
 */
export async function markImportCommitted(db: Db, vault: VaultContext, id: string, counts: ImportCounts, statement?: { batch: VaultImportBatch; value: JsonValue }): Promise<void> {
  return withUserWriteLock(db, vault.userId, async (tx) => {
    await tx.importBatch.updateMany({
      where: { id, userId: vault.userId },
      data: {
        ...(statement
          ? { payload: sealColumn(vault, IMPORT_BATCH_PAYLOAD, batchColumn(id), batchPayloadOf({ ...statement.batch, statement: statement.value })) }
          : {}),
        status: ImportBatchStatus.COMMITTED,
        insertedCount: counts.insertedCount,
        skippedCount: counts.skippedCount ?? 0,
        duplicateCount: counts.duplicateCount,
        conflictCount: counts.conflictCount,
        errorCount: counts.errorCount,
        committedAt: new Date()
      }
    });
  });
}

/** Marks a batch rolled back (its transactions are deleted by the caller in the same transaction). */
export async function markImportRolledBack(db: Db, vault: VaultContext, id: string): Promise<void> {
  return withUserWriteLock(db, vault.userId, async (tx) => {
    await tx.importBatch.updateMany({ where: { id, userId: vault.userId }, data: { status: ImportBatchStatus.ROLLED_BACK, rolledBackAt: new Date() } });
  });
}

/**
 * Deletes one of the user's staged batches and its rows (a preview that was never committed).
 * Returns whether it was deleted: false when the batch is not the user's or is no longer staged
 * (a committed batch is removed by rolling it back). The batch's raw payload is left to
 * `deleteRawPayloadIfUnreferenced`.
 */
export async function deleteStagedImportBatch(db: Prisma.TransactionClient, vault: VaultContext, id: string): Promise<boolean> {
  return withUserWriteLock(db, vault.userId, async (tx) => {
    const staged = await tx.importBatch.findFirst({ where: { id, userId: vault.userId, status: ImportBatchStatus.STAGED }, select: { id: true } });
    if (!staged) return false;
    await tx.importRow.deleteMany({ where: { importBatchId: id } });
    const deleted = await tx.importBatch.deleteMany({ where: { id, userId: vault.userId, status: ImportBatchStatus.STAGED, transactions: { none: {} } } });
    return deleted.count === 1;
  });
}

/**
 * How many rows of the user's other committed batches confirm one of these transactions as a
 * duplicate (metadata only). A rollback is refused while any do.
 */
export async function countConfirmingDuplicates(db: Db, vault: VaultContext, transactionIds: string[], exceptBatchId: string): Promise<number> {
  if (transactionIds.length === 0) return 0;
  return db.importRow.count({
    where: {
      transactionId: { in: transactionIds },
      disposition: ImportRowDisposition.DUPLICATE,
      importBatch: { id: { not: exceptBatchId }, userId: vault.userId, status: ImportBatchStatus.COMMITTED }
    }
  });
}

/**
 * The row of a committed import that stored one of the user's transactions (its `NEW` row), as it
 * was staged: what the file said when the row entered the ledger. Null for a transaction no
 * committed import row stored.
 */
export async function storingRowOfTransaction(db: Db, vault: VaultContext, transactionId: string): Promise<VaultImportRow | null> {
  const row = await db.importRow.findFirst({
    where: { transactionId, disposition: ImportRowDisposition.NEW, importBatch: { userId: vault.userId, status: ImportBatchStatus.COMMITTED } },
    select: ROW_SELECT,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }]
  });
  return row ? decodeRow(vault, row) : null;
}

/** How many of the user's imports are staged (previewed and not yet committed or discarded). */
export async function countStagedImportBatches(db: Db, vault: VaultContext): Promise<number> {
  return db.importBatch.count({ where: { userId: vault.userId, status: ImportBatchStatus.STAGED } });
}
