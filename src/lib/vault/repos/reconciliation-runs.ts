/**
 * Reconciliation runs: the only module that reads or writes `ReconciliationRun`. A run compares
 * the ledger's holdings and cash with the newest complete broker evidence per account and
 * domain; it is derived data and can be dropped and recomputed at any time.
 *
 * Stored layout. Plaintext: `id`, `userId`, `status`, `asOf`, and `createdAt`. Sealed in
 * `payload`: the tolerance and every item (account, the broker snapshot set that supplied the
 * evidence or null when there was none, instrument or currency, kind, ledger and broker
 * quantities or amounts, their deltas, the item's status, and the day the ledger was taken as
 * of), plus authenticated copies of
 * `status` and `asOf`. The items used to be a child table; folding them into the payload hides
 * which instruments and accounts a run compared. Each item still names the exact snapshot set
 * it used, so a result can be traced to its evidence (docs/PLAN.md "Transparency").
 *
 * Only the newest `RECONCILIATION_RUNS_KEPT` runs per user are kept: each new run prunes the
 * older ones in the same transaction.
 *
 * Quantities and amounts are stored as the former `numeric(36,12)` columns stored them
 * (`storedNumeric`) and come back as the project's `Decimal`.
 */
import { Prisma, ReconciliationItemKind, ReconciliationStatus } from "@prisma/client";
import { z } from "zod";
import type { Decimal } from "@/lib/decimal";
import { definePayloadCodec, zFiniteDecimal } from "@/lib/vault/codec";
import type { VaultContext } from "@/lib/vault/context";
import { zJson, asJson, type JsonValue } from "@/lib/vault/repos/json";
import { checkCopies, newRowId, openColumn, sealColumn, storedNumericOrNull, type Db } from "@/lib/vault/rows";

export const RECONCILIATION_RUNS_KEPT = 20;

const itemPayload = z
  .object({
    accountId: z.string(),
    brokerSnapshotSetId: z.string().nullable(),
    instrumentId: z.string().nullable(),
    kind: z.nativeEnum(ReconciliationItemKind),
    currency: z.string().nullable(),
    ledgerQuantity: zFiniteDecimal.nullable(),
    brokerQuantity: zFiniteDecimal.nullable(),
    ledgerAmount: zFiniteDecimal.nullable(),
    brokerAmount: zFiniteDecimal.nullable(),
    deltaQuantity: zFiniteDecimal.nullable(),
    deltaAmount: zFiniteDecimal.nullable(),
    status: z.nativeEnum(ReconciliationStatus),
    /**
     * Which ledger the evidence was compared with: the account's rows dated up to the end of this
     * UTC day (`YYYY-MM-DD`, the evidence's own day), or null for the present ledger when the
     * evidence had no usable date. Absent on an item without evidence, and on runs stored before
     * the comparison was dated.
     */
    ledgerThrough: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .optional()
  })
  .strict();

const runPayload = z
  .object({
    status: z.nativeEnum(ReconciliationStatus),
    asOf: z.date(),
    tolerance: zJson,
    items: z.array(itemPayload)
  })
  .strict();
type RunPayload = z.infer<typeof runPayload>;

export const RECONCILIATION_RUN_PAYLOAD = definePayloadCodec<RunPayload>("vault.reconciliationRun", runPayload);

export type VaultReconciliationItem = z.infer<typeof itemPayload>;

export type VaultReconciliationRun = {
  id: string;
  userId: string;
  status: ReconciliationStatus;
  asOf: Date;
  createdAt: Date;
  tolerance: JsonValue;
  items: VaultReconciliationItem[];
};

/** One comparison result to store. Absent values are stored as null. */
export type NewReconciliationItem = {
  accountId: string;
  brokerSnapshotSetId?: string | null;
  instrumentId?: string | null;
  kind: ReconciliationItemKind;
  currency?: string | null;
  ledgerQuantity?: Decimal.Value | null;
  brokerQuantity?: Decimal.Value | null;
  ledgerAmount?: Decimal.Value | null;
  brokerAmount?: Decimal.Value | null;
  deltaQuantity?: Decimal.Value | null;
  deltaAmount?: Decimal.Value | null;
  status: ReconciliationStatus;
  ledgerThrough?: string | null;
};

const SELECT = { id: true, userId: true, status: true, asOf: true, payload: true, createdAt: true } as const;
type StoredRun = Prisma.ReconciliationRunGetPayload<{ select: typeof SELECT }>;

const column = (rowId: string) => ({ table: "ReconciliationRun", column: "payload", rowId }) as const;
const NEWEST_FIRST = [{ asOf: "desc" }, { createdAt: "desc" }, { id: "desc" }] satisfies Prisma.ReconciliationRunOrderByWithRelationInput[];

function decode(vault: VaultContext, row: StoredRun): VaultReconciliationRun {
  const payload = openColumn(vault, RECONCILIATION_RUN_PAYLOAD, column(row.id), row.payload);
  checkCopies("ReconciliationRun", row.id, { status: [row.status, payload.status], asOf: [row.asOf, payload.asOf] });
  return { id: row.id, userId: row.userId, status: row.status, asOf: row.asOf, createdAt: row.createdAt, tolerance: payload.tolerance, items: payload.items };
}

function itemOf(item: NewReconciliationItem): VaultReconciliationItem {
  return {
    accountId: item.accountId,
    brokerSnapshotSetId: item.brokerSnapshotSetId ?? null,
    instrumentId: item.instrumentId ?? null,
    kind: item.kind,
    currency: item.currency ?? null,
    ledgerQuantity: storedNumericOrNull(item.ledgerQuantity, "Ledger quantity"),
    brokerQuantity: storedNumericOrNull(item.brokerQuantity, "Broker quantity"),
    ledgerAmount: storedNumericOrNull(item.ledgerAmount, "Ledger amount"),
    brokerAmount: storedNumericOrNull(item.brokerAmount, "Broker amount"),
    deltaQuantity: storedNumericOrNull(item.deltaQuantity, "Delta quantity"),
    deltaAmount: storedNumericOrNull(item.deltaAmount, "Delta amount"),
    status: item.status,
    ...(item.ledgerThrough === undefined ? {} : { ledgerThrough: item.ledgerThrough })
  };
}

function inTransaction<T>(db: Db, run: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return "$transaction" in db ? (db as Prisma.DefaultPrismaClient).$transaction(run) : run(db);
}

/**
 * Stores one run, sealed, and deletes the user's runs beyond the newest
 * `RECONCILIATION_RUNS_KEPT` (by as-of time, creation time, then id), in one transaction.
 */
export async function createReconciliationRun(
  db: Db,
  vault: VaultContext,
  input: { status: ReconciliationStatus; tolerance: unknown; items: NewReconciliationItem[]; asOf?: Date }
): Promise<VaultReconciliationRun> {
  const id = newRowId();
  const asOf = input.asOf ?? new Date();
  const payload: RunPayload = { status: input.status, asOf, tolerance: asJson(input.tolerance), items: input.items.map(itemOf) };
  return inTransaction(db, async (tx) => {
    const row = await tx.reconciliationRun.create({
      data: { id, userId: vault.userId, status: input.status, asOf, createdAt: asOf, payload: sealColumn(vault, RECONCILIATION_RUN_PAYLOAD, column(id), payload) },
      select: SELECT
    });
    const stale = await tx.reconciliationRun.findMany({ where: { userId: vault.userId }, orderBy: NEWEST_FIRST, skip: RECONCILIATION_RUNS_KEPT, select: { id: true } });
    if (stale.length) await tx.reconciliationRun.deleteMany({ where: { userId: vault.userId, id: { in: stale.map((run) => run.id) } } });
    return decode(vault, row);
  });
}

/** The user's newest run (as-of time, creation time, then id), or null. */
export async function latestReconciliationRun(db: Db, vault: VaultContext): Promise<VaultReconciliationRun | null> {
  const row = await db.reconciliationRun.findFirst({ where: { userId: vault.userId }, orderBy: NEWEST_FIRST, select: SELECT });
  return row ? decode(vault, row) : null;
}

/** All of the user's runs, newest first (at most `RECONCILIATION_RUNS_KEPT`). */
export async function listReconciliationRuns(db: Db, vault: VaultContext): Promise<VaultReconciliationRun[]> {
  const rows = await db.reconciliationRun.findMany({ where: { userId: vault.userId }, orderBy: NEWEST_FIRST, select: SELECT });
  return rows.map((row) => decode(vault, row));
}

/** How many of the user's stored results concern the account, and how many of those compared against broker evidence. */
export async function reconciliationItemCounts(db: Db, vault: VaultContext, accountId: string): Promise<{ items: number; evidenced: number }> {
  let items = 0;
  let evidenced = 0;
  for (const run of await listReconciliationRuns(db, vault)) {
    for (const item of run.items) {
      if (item.accountId !== accountId) continue;
      items += 1;
      if (item.brokerSnapshotSetId !== null) evidenced += 1;
    }
  }
  return { items, evidenced };
}

/**
 * Removes a deleted account's results from every stored run (what the former item table's
 * cascade did), re-sealing each changed run with its status and as-of time unchanged. Refuses,
 * by throwing, when one of them compared against broker evidence: such a result is evidence and
 * is never removed. Run inside the transaction that deletes the account.
 */
export async function removeAccountFromRuns(tx: Prisma.TransactionClient, vault: VaultContext, accountId: string): Promise<number> {
  let removed = 0;
  for (const run of await listReconciliationRuns(tx, vault)) {
    const kept = run.items.filter((item) => item.accountId !== accountId);
    if (kept.length === run.items.length) continue;
    if (run.items.some((item) => item.accountId === accountId && item.brokerSnapshotSetId !== null)) {
      throw Object.assign(new Error("The account has reconciliation results against broker evidence"), { status: 409 });
    }
    const payload: RunPayload = { status: run.status, asOf: run.asOf, tolerance: run.tolerance, items: kept };
    await tx.reconciliationRun.update({ where: { id: run.id }, data: { payload: sealColumn(vault, RECONCILIATION_RUN_PAYLOAD, column(run.id), payload) } });
    removed += run.items.length - kept.length;
  }
  return removed;
}

/**
 * Deletes the user's stored runs that compared against any of these snapshot sets (evidence a
 * rollback has just removed). Runs are derived and rebuildable; a run against evidence that no
 * longer exists would name a set nobody can open. Returns how many were deleted. Run inside the
 * transaction that deletes the sets.
 */
export async function deleteRunsUsingSets(tx: Prisma.TransactionClient, vault: VaultContext, setIds: readonly string[]): Promise<number> {
  if (setIds.length === 0) return 0;
  const removed = new Set(setIds);
  const stale = (await listReconciliationRuns(tx, vault)).filter((run) => run.items.some((item) => item.brokerSnapshotSetId !== null && removed.has(item.brokerSnapshotSetId)));
  if (stale.length === 0) return 0;
  await tx.reconciliationRun.deleteMany({ where: { userId: vault.userId, id: { in: stale.map((run) => run.id) } } });
  return stale.length;
}
