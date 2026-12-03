/**
 * Transfer decisions: the only module that reads or writes `TransferDecision`, the user's own
 * record of which deposits and withdrawals are money moved between two of their accounts
 * (docs/ARCHITECTURE.md "Transfers Between The User's Own Accounts").
 *
 * Two kinds. A `LINK` says a withdrawal and a deposit are the two ends of one movement; the
 * analytics then leave the pair out of money in and out when both accounts are in scope. A
 * `DISMISSAL` says a suggested pair is not one; that pair is not suggested again, and either row
 * may still be linked to another.
 *
 * **How a row is named.** By its account id and its dedupe key (the import identity), never by
 * its row id: a rollback deletes the row and a re-import makes a new row with a new id but the
 * same account and dedupe key, so a decision survives both. The pair is checked against the
 * ledger whenever it is read (`src/lib/ledger/transfer-links.ts`), so a decision whose row is
 * gone or no longer the same money is reported and ignored, never applied.
 *
 * Stored layout. Plaintext: `id`, `userId`, `kind`, `createdAt`, and blind indexes: for a link,
 * `outEndIndex` and `inEndIndex` (the "transfer-end" index of each row's name, each unique per
 * user, so the database itself refuses a row as an end of two links); for a dismissal,
 * `pairIndex` (the "transfer-pair" index of both names, unique per user). A check constraint
 * makes a link carry both end indexes and a dismissal only its pair index. Sealed in `payload`:
 * the kind (an authenticated copy) and, for each end, its name and the trade date, currency, and
 * amount it had when the decision was made (so a decision whose row is gone can still be shown).
 * On every read the kind copy is compared and every index is recomputed from the decrypted names.
 */
import { createHash } from "node:crypto";
import { Prisma, TransferDecisionKind } from "@prisma/client";
import { z } from "zod";
import { Decimal } from "@/lib/decimal";
import { definePayloadCodec, zFiniteDecimal } from "@/lib/vault/codec";
import type { VaultContext } from "@/lib/vault/context";
import { transferEndIndex, transferPairIndex, type TransferRowName } from "@/lib/vault/indexes";
import { checkCopies, checkIndex, newRowId, openColumn, sealColumn, storedNumeric, type Db } from "@/lib/vault/rows";

export type { TransferRowName } from "@/lib/vault/indexes";

/** One end of a decision: the row's name and what it was when the decision was made. */
export type TransferEnd = TransferRowName & { tradeDate: Date; currency: string; amount: Decimal };

export type VaultTransferDecision = {
  id: string;
  userId: string;
  kind: TransferDecisionKind;
  createdAt: Date;
  out: TransferEnd;
  in: TransferEnd;
};

const zEnd = z.object({ accountId: z.string(), dedupKey: z.string(), tradeDate: z.date(), currency: z.string(), amount: zFiniteDecimal }).strict();

const decisionPayload = z.object({ kind: z.nativeEnum(TransferDecisionKind), out: zEnd, in: zEnd }).strict();
type DecisionPayload = z.infer<typeof decisionPayload>;

export const TRANSFER_DECISION_PAYLOAD = definePayloadCodec<DecisionPayload>("vault.transferDecision", decisionPayload);

const SELECT = { id: true, userId: true, kind: true, outEndIndex: true, inEndIndex: true, pairIndex: true, payload: true, createdAt: true } as const;
type StoredDecision = Prisma.TransferDecisionGetPayload<{ select: typeof SELECT }>;

const column = (rowId: string) => ({ table: "TransferDecision", column: "payload", rowId }) as const;

/** The indexes a decision of this kind between these rows carries. */
function indexesOf(vault: VaultContext, kind: TransferDecisionKind, out: TransferRowName, arrived: TransferRowName) {
  return kind === TransferDecisionKind.LINK
    ? { outEndIndex: transferEndIndex(vault, out), inEndIndex: transferEndIndex(vault, arrived), pairIndex: null }
    : { outEndIndex: null, inEndIndex: null, pairIndex: transferPairIndex(vault, out, arrived) };
}

function decode(vault: VaultContext, row: StoredDecision): VaultTransferDecision {
  const payload = openColumn(vault, TRANSFER_DECISION_PAYLOAD, column(row.id), row.payload);
  checkCopies("TransferDecision", row.id, { kind: [row.kind, payload.kind] });
  const expected = indexesOf(vault, payload.kind, payload.out, payload.in);
  checkIndex("TransferDecision", row.id, "outEndIndex", row.outEndIndex, expected.outEndIndex);
  checkIndex("TransferDecision", row.id, "inEndIndex", row.inEndIndex, expected.inEndIndex);
  checkIndex("TransferDecision", row.id, "pairIndex", row.pairIndex, expected.pairIndex);
  return { id: row.id, userId: row.userId, kind: payload.kind, createdAt: row.createdAt, out: payload.out, in: payload.in };
}

function endOf(end: TransferEnd, field: string): TransferEnd {
  return { accountId: end.accountId, dedupKey: end.dedupKey, tradeDate: end.tradeDate, currency: end.currency, amount: storedNumeric(end.amount, field) };
}

/** The user's decisions, in the order they were made (ids are made in creation order). */
export async function listTransferDecisions(db: Db, vault: VaultContext, kind?: TransferDecisionKind): Promise<VaultTransferDecision[]> {
  const rows = await db.transferDecision.findMany({ where: { userId: vault.userId, ...(kind ? { kind } : {}) }, select: SELECT, orderBy: [{ id: "asc" }] });
  return rows.map((row) => decode(vault, row));
}

/** A row is already an end of another link: the database's unique index refused it. */
export class TransferRowTakenError extends Error {
  readonly status = 409;
  constructor() {
    super("A row is already part of a recorded transfer");
    this.name = "TransferRowTakenError";
  }
}

async function insert(db: Db, vault: VaultContext, kind: TransferDecisionKind, pairs: ReadonlyArray<{ out: TransferEnd; in: TransferEnd }>): Promise<string[]> {
  const ids: string[] = [];
  for (const pair of pairs) {
    const id = newRowId();
    const payload: DecisionPayload = { kind, out: endOf(pair.out, "out.amount"), in: endOf(pair.in, "in.amount") };
    const data = { id, userId: vault.userId, kind, ...indexesOf(vault, kind, pair.out, pair.in), payload: sealColumn(vault, TRANSFER_DECISION_PAYLOAD, column(id), payload) };
    if (kind === TransferDecisionKind.LINK) {
      try {
        await db.transferDecision.create({ data, select: { id: true } });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw new TransferRowTakenError();
        throw error;
      }
      ids.push(id);
    } else {
      // A pair dismissed before stays dismissed once: the unique pair index skips the repeat.
      const created = await db.transferDecision.createMany({ data: [data], skipDuplicates: true });
      if (created.count === 1) ids.push(id);
    }
  }
  return ids;
}

/**
 * Records links. The caller checks each pair against the ledger first
 * (`recordTransferDecisions` in `src/lib/ledger/transfer-links.ts`); a row that is already an
 * end of a link is refused by the database (`TransferRowTakenError`, 409). Run it inside a
 * transaction to record several all or none. Returns the new ids.
 */
export function insertTransferLinks(db: Db, vault: VaultContext, pairs: ReadonlyArray<{ out: TransferEnd; in: TransferEnd }>): Promise<string[]> {
  return insert(db, vault, TransferDecisionKind.LINK, pairs);
}

/** Records dismissals; a pair already dismissed is skipped. Returns the ids of the new rows. */
export function insertTransferDismissals(db: Db, vault: VaultContext, pairs: ReadonlyArray<{ out: TransferEnd; in: TransferEnd }>): Promise<string[]> {
  return insert(db, vault, TransferDecisionKind.DISMISSAL, pairs);
}

/** Deletes the user's decisions of this kind with these ids; returns how many were deleted. */
export async function deleteTransferDecisions(db: Db, vault: VaultContext, kind: TransferDecisionKind, ids: readonly string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const deleted = await db.transferDecision.deleteMany({ where: { userId: vault.userId, kind, id: { in: [...new Set(ids)] } } });
  return deleted.count;
}

/**
 * Deletes every decision that names the account at either end (the account is being deleted).
 * The account id is sealed, so the user's decisions are read and the matching ones deleted.
 */
export async function deleteTransferDecisionsOfAccount(db: Db, vault: VaultContext, accountId: string): Promise<number> {
  const ids = (await listTransferDecisions(db, vault)).filter((d) => d.out.accountId === accountId || d.in.accountId === accountId).map((d) => d.id);
  if (ids.length === 0) return 0;
  const deleted = await db.transferDecision.deleteMany({ where: { userId: vault.userId, id: { in: ids } } });
  return deleted.count;
}

/**
 * The fingerprint form of a set of decisions: their number and an MD5 digest of their ids in
 * code-unit order. Decisions are never updated, so any insert or delete changes it. A valuation
 * build computes it from the very decisions it applied (`loadValuationInputs`), so the
 * fingerprint it stores describes them, whatever was recorded or deleted while it ran.
 */
export function transferDecisionDigest(ids: readonly string[]): string {
  const sorted = [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `${sorted.length}:${createHash("md5").update(sorted.join(",")).digest("hex")}`;
}

/** For the valuation fingerprint: `transferDecisionDigest` of the user's decisions (ids only, metadata). */
export async function transferDecisionAggregates(db: Db, owner: { userId: string }): Promise<string> {
  const rows = await db.transferDecision.findMany({ where: { userId: owner.userId }, select: { id: true } });
  return transferDecisionDigest(rows.map((row) => row.id));
}
