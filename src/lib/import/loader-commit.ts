/**
 * How the command-line loaders commit what their check approved (Schwab, Hargreaves Lansdown,
 * Aviva statements and trade confirmations, Snowball, corrections): every batch is staged first,
 * each backed by its exact input stored as a raw payload, and then all of them are committed in
 * one serializable transaction under a stated expectation (`commitImportBatches`):
 *
 * - every staged row must classify at commit as the loader expects (`ALL_NEW`, or
 *   `NEW_OR_DUPLICATE`);
 * - `recheck` (the loader's own ledger check, run again on the transaction) must find nothing
 *   that stops the import, so a ledger changed since the check is judged as it is at commit;
 * - every row the loader did not stage because the ledger already held it (`alreadyStored`)
 *   must still be an exact duplicate of a stored row once the batches' rows are written, so
 *   "nothing new" means every row is in the ledger exactly as the file gives it.
 *
 * Either every batch commits or none does. On any failure the staged batches and their stored
 * inputs are discarded again, and `LoaderCommitRefused` says that nothing was written.
 *
 * Each batch's stored input names the run in its sealed metadata (`LOADER_GROUP_KEY`), so a
 * batch the run staged commits only in this run's group commit: the Imports page's single-batch
 * commit refuses it (it can still be discarded there). A run stopped between staging and commit
 * therefore leaves batches that can only be discarded, never one file committed without the rest
 * or without the loader's check.
 *
 * Nothing here logs. Problems name rows by number and disposition only.
 */
import { randomUUID } from "node:crypto";
import type { PrismaClient, Prisma, RawPayloadKind, TransactionSource } from "@prisma/client";
import {
  classifyTransactions,
  commitImportBatches,
  CommitRefused,
  createImportPreview,
  discardStagedImportBatch,
  LOADER_GROUP_KEY,
  withSerializableRetry,
  type CommitExpectation,
  type CommittedBatch
} from "@/lib/ledger/ingestion";
import type { CanonicalTransaction } from "@/lib/ledger/types";
import { safeError } from "@/lib/log";
import { storeRawPayload } from "@/lib/raw-payloads";
import type { VaultContext } from "@/lib/vault/context";
import { deleteRawPayloadIfUnreferenced } from "@/lib/vault/repos/raw-payloads";

export type LoaderBatch = {
  filename: string;
  provider: string;
  kind: RawPayloadKind;
  source: TransactionSource;
  /** The exact input the rows are read from, stored sealed before any row is written. */
  content: string;
  metadata: Record<string, unknown>;
  transactions: CanonicalTransaction[];
  heldOutCount?: number;
};

export type LoaderCommitted = {
  filename: string;
  batchId: string;
  rawPayloadId: string;
  inserted: number;
  duplicate: number;
  conflict: number;
  error: number;
};

/**
 * Nothing was written to the ledger. When batches had been staged they and their stored inputs
 * were discarded again; `leftover` names any that could not be. A refusal (409): its message is
 * written for the operator, and an unexpected failure behind it is named by its class only.
 */
export class LoaderCommitRefused extends Error {
  readonly status = 409;
  readonly leftover: string[];
  constructor(
    readonly problems: string[],
    options: { staged?: boolean; leftover?: string[]; cause?: unknown } = {}
  ) {
    const leftover = options.leftover ?? [];
    super(
      `Nothing was committed: ${problems.length === 1 ? problems[0] : `${problems.length} problems (${problems.slice(0, 3).join("; ")}${problems.length > 3 ? "; ..." : ""})`}. ` +
        (leftover.length
          ? `The ledger is as it was, but these could not be discarded and need a look: ${leftover.join(", ")}.`
          : options.staged
            ? "The ledger is as it was; the staged batches and their stored files were discarded."
            : "The ledger is as it was; nothing was stored."),
      options.cause === undefined ? undefined : { cause: options.cause }
    );
    this.name = "LoaderCommitRefused";
    this.leftover = leftover;
  }
}

export type LoaderPlan = {
  /** Batches with a row the ledger lacks, in the order given. */
  toStage: LoaderBatch[];
  /** Batches every row of which is an exact duplicate of a stored row (or of an earlier batch's row): nothing is stored for them. */
  nothingNew: string[];
  /** The rows of `nothingNew` batches, which must still be in the ledger at commit. */
  alreadyStored: CanonicalTransaction[];
};

/**
 * Splits a loader's batches by what the ledger holds now, all classified together (a row that
 * repeats an earlier batch's row counts as that row's duplicate). A batch is "nothing new" only
 * when every one of its rows is an exact duplicate; a conflicting or invalid row refuses the
 * whole import, having written nothing.
 */
export async function planLoaderBatches(prisma: PrismaClient, vault: VaultContext, batches: LoaderBatch[]): Promise<LoaderPlan> {
  const classified = await classifyTransactions(prisma, vault, batches.flatMap((batch) => batch.transactions));
  const plan: LoaderPlan = { toStage: [], nothingNew: [], alreadyStored: [] };
  const problems: string[] = [];
  let offset = 0;
  for (const batch of batches) {
    const rows = classified.slice(offset, offset + batch.transactions.length);
    offset += batch.transactions.length;
    for (const row of rows) {
      if (row.disposition === "CONFLICT" || row.disposition === "INVALID") problems.push(`${row.transaction.externalId ?? batch.filename}: ${row.disposition}`);
    }
    if (rows.every((row) => row.disposition === "DUPLICATE")) {
      plan.nothingNew.push(batch.filename);
      plan.alreadyStored.push(...batch.transactions);
    } else {
      plan.toStage.push(batch);
    }
  }
  if (problems.length) throw new LoaderCommitRefused(problems);
  return plan;
}

/** Every row a loader found already in the ledger must still be an exact duplicate, as of this transaction. */
export async function stillStored(tx: Prisma.TransactionClient, vault: VaultContext, rows: CanonicalTransaction[]): Promise<string[]> {
  if (!rows.length) return [];
  const classified = await classifyTransactions(tx, vault, rows);
  return classified.flatMap((row, index) =>
    row.disposition === "DUPLICATE" ? [] : [`a row found already in the ledger (${rows[index].externalId ?? `row ${index + 1}`}) is ${row.disposition} at commit`]
  );
}

/** A stored row as `rowsNoLongerWritten` needs it. */
export type StoredSourceRow = { externalId: string | null; tradeDate: Date; importBatchId: string | null };

/**
 * The rows of a source that claims to be the complete record of a period (a whole-history export,
 * a yearly statement) which the account already holds for that period and which this run would
 * not write. A row's identity includes facts such as its amount, so a corrected export writes
 * its corrected row beside the old one, which still stands; left in place the event would count
 * twice. One problem naming the batches to roll back, or none.
 *
 * `covers` says whether a stored row (by external id and UTC day) is one of the source's rows in
 * the period these files cover; `writes` is every external id this run writes or found already
 * stored. Callers run it in their ledger check, which `stageAndCommit` runs again inside the
 * commit's transaction (`recheck`).
 */
export function rowsNoLongerWritten(
  stored: StoredSourceRow[],
  params: { source: string; accountKey: string; covers: (externalId: string, day: string) => boolean; writes: Iterable<string | null | undefined> }
): string[] {
  const writes = new Set(params.writes);
  const stale = stored.filter((tx) => tx.externalId !== null && params.covers(tx.externalId, tx.tradeDate.toISOString().slice(0, 10)) && !writes.has(tx.externalId));
  if (!stale.length) return [];
  const batches = [...new Set(stale.map((tx) => tx.importBatchId ?? "none"))];
  return [
    `the ledger holds ${stale.length} ${params.source} row(s) of account ${params.accountKey} in the period these files cover that these files do not write ` +
      `(an earlier run of an export or statement since corrected or replaced); roll back batch(es) ${batches.join(", ")} with scripts/rollback-import-batch.ts first, then load again`
  ];
}

/**
 * Stages each batch (raw payload, then preview) and commits them all in one transaction. With no
 * batches it writes nothing and returns an empty list.
 */
export async function stageAndCommit(
  prisma: PrismaClient,
  vault: VaultContext,
  params: {
    batches: LoaderBatch[];
    expect: CommitExpectation;
    alreadyStored?: CanonicalTransaction[];
    recheck?: (tx: Prisma.TransactionClient) => Promise<string[]>;
    /** The loader checked that every instrument is in the catalogue and may not add one (`CommitOptions.noNewInstruments`). */
    noNewInstruments?: boolean;
  }
): Promise<LoaderCommitted[]> {
  const { batches, expect, alreadyStored = [], recheck, noNewInstruments } = params;
  if (!batches.length) return [];
  const staged: Array<{ filename: string; batchId: string; rawPayloadId: string }> = [];
  const unattached: string[] = [];
  const loaderGroup = randomUUID();
  try {
    for (const batch of batches) {
      // The exact input first: no ledger row is written before the raw occurrence it came from.
      const raw = await storeRawPayload({
        prisma,
        vault,
        kind: batch.kind,
        provider: batch.provider,
        sourceRef: batch.filename,
        content: batch.content,
        metadata: { filename: batch.filename, ...batch.metadata, [LOADER_GROUP_KEY]: loaderGroup }
      });
      unattached.push(raw.id);
      const preview = await createImportPreview({
        prisma,
        vault,
        filename: batch.filename,
        rawPayloadId: raw.id,
        provider: batch.provider,
        source: batch.source,
        transactions: batch.transactions,
        heldOutCount: batch.heldOutCount
      });
      unattached.pop();
      staged.push({ filename: batch.filename, batchId: preview.id, rawPayloadId: raw.id });
      const unexpected = preview.rows.filter((row) => row.disposition !== "NEW" && !(row.disposition === "DUPLICATE" && expect === "NEW_OR_DUPLICATE"));
      if (unexpected.length) {
        throw new CommitRefused(unexpected.map((row) => `${batch.filename} row ${row.rowNumber} is ${row.disposition} when staged`));
      }
    }
    const committed = await commitImportBatches(prisma, vault, staged.map((entry) => entry.batchId), {
      expect,
      loaderGroup,
      ...(noNewInstruments ? { noNewInstruments } : {}),
      before: recheck,
      after: (tx) => stillStored(tx, vault, alreadyStored)
    });
    return committed.map((batch, index) => ({
      filename: staged[index].filename,
      batchId: batch.id,
      rawPayloadId: staged[index].rawPayloadId,
      inserted: batch.insertedCount,
      duplicate: batch.duplicateCount,
      conflict: batch.conflictCount,
      error: batch.errorCount
    }));
  } catch (error) {
    const leftover = await discardEverything(prisma, vault, staged, unattached);
    const problems = error instanceof CommitRefused ? error.problems : [refusalText(error)];
    throw new LoaderCommitRefused(problems, { staged: staged.length + unattached.length > 0, leftover, cause: error });
  }
}

/**
 * What a failure that is not a `CommitRefused` contributes to the refusal's message: a refusal's
 * own message (status 400 to 499, written for the reader), or else only the error's class and
 * code, since an unexpected error's message can carry a value.
 */
function refusalText(error: unknown): string {
  const status = error instanceof Error ? (error as { status?: unknown }).status : undefined;
  if (error instanceof Error && typeof status === "number" && status >= 400 && status < 500) return error.message;
  const safe = safeError(error);
  return `the commit failed unexpectedly (${safe.class}${safe.code ? ` ${safe.code}` : ""}; its message is not shown)`;
}

/** Discards the staged batches (and their raw payloads) and any raw payload no batch claimed; returns what could not be. */
async function discardEverything(
  prisma: PrismaClient,
  vault: VaultContext,
  staged: Array<{ filename: string; batchId: string }>,
  unattached: string[]
): Promise<string[]> {
  const leftover: string[] = [];
  for (const entry of staged) {
    try {
      await discardStagedImportBatch(prisma, vault, entry.batchId);
    } catch {
      leftover.push(`batch ${entry.batchId} (${entry.filename})`);
    }
  }
  for (const id of unattached) {
    try {
      const deleted = await withSerializableRetry(prisma, vault, (tx) => deleteRawPayloadIfUnreferenced(tx, vault, id));
      if (!deleted) leftover.push(`stored file ${id}`);
    } catch {
      leftover.push(`stored file ${id}`);
    }
  }
  return leftover;
}
