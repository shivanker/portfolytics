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
 * `outEndIndex` and `inEndIndex` (the "transfer-end" index of each row's name); for a dismissal,
 * `pairIndex` (the "transfer-pair" index of both names, unique per user). A check constraint
 * makes a link carry both end indexes and a dismissal only its pair index. Each link also holds
 * one `TransferLinkEnd` row per end, keyed by user and end index, so the database itself refuses
 * a row as an end of two links whether it is the withdrawal of one and the deposit of the other
 * or the same end twice. Sealed in `payload`:
 * the kind (an authenticated copy) and, for each end, its name and the trade date, currency, and
 * amount it had when the decision was made (so a decision whose row is gone can still be shown).
 * On every read the kind copy is compared and every index is recomputed from the decrypted names.
 *
 * Writers first take the user's decision lock (`lockUserTransferDecisions`), which deleting an
 * account takes too, so one user's writers run one at a time: an unlink, the repair of the end
 * rows, and an account's cleanup never interleave with another's (each rewrites end rows across
 * the user's links). They then lock the accounts the decision names (`lockTransferAccounts`), as
 * deleting an account does, so a decision is never recorded for an account being deleted. Before
 * relying on the end rows a writer brings them up to date (`ensureTransferLinkEnds`): links
 * recorded before the end rows existed, or by code that did not write them, and an end freed by
 * an unlink are reserved again there.
 */
import { createHash } from "node:crypto";
import { Prisma, TransferDecisionKind } from "@prisma/client";
import { z } from "zod";
import { Decimal } from "@/lib/decimal";
import { definePayloadCodec, zFiniteDecimal } from "@/lib/vault/codec";
import type { VaultContext } from "@/lib/vault/context";
import { transferEndIndex, transferPairIndex, type TransferRowName } from "@/lib/vault/indexes";
import { checkCopies, checkIndex, newRowId, openColumn, sealColumn, storedNumeric, type Db } from "@/lib/vault/rows";
import { withUserWriteLock } from "@/lib/security/move-lock";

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
  return withUserWriteLock(db, vault.userId, async (tx) => {
    const ids: string[] = [];
    for (const pair of pairs) {
      const id = newRowId();
      const payload: DecisionPayload = { kind, out: endOf(pair.out, "out.amount"), in: endOf(pair.in, "in.amount") };
      const indexes = indexesOf(vault, kind, pair.out, pair.in);
      const data = { id, userId: vault.userId, kind, ...indexes, payload: sealColumn(vault, TRANSFER_DECISION_PAYLOAD, column(id), payload) };
      if (kind === TransferDecisionKind.LINK) {
        try {
          await tx.transferDecision.create({
            data: { ...data, ends: { create: [{ userId: vault.userId, endIndex: indexes.outEndIndex! }, { userId: vault.userId, endIndex: indexes.inEndIndex! }] } },
            select: { id: true }
          });
        } catch (error) {
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw new TransferRowTakenError();
          throw error;
        }
        ids.push(id);
      } else {
        // A pair dismissed before stays dismissed once: the unique pair index skips the repeat.
        const created = await tx.transferDecision.createMany({ data: [data], skipDuplicates: true });
        if (created.count === 1) ids.push(id);
      }
    }
    return ids;
  });
}

/**
 * Records links. The caller checks each pair against the ledger first
 * (`recordTransferDecisions` in `src/lib/ledger/transfer-links.ts`); a row that is already an
 * end of a link, in either role, is refused by the database (`TransferRowTakenError`, 409). Run
 * it inside a transaction to record several all or none. Returns the new ids.
 */
export function insertTransferLinks(db: Db, vault: VaultContext, pairs: ReadonlyArray<{ out: TransferEnd; in: TransferEnd }>): Promise<string[]> {
  return insert(db, vault, TransferDecisionKind.LINK, pairs);
}

/** Records dismissals; a pair already dismissed is skipped. Returns the ids of the new rows. */
export function insertTransferDismissals(db: Db, vault: VaultContext, pairs: ReadonlyArray<{ out: TransferEnd; in: TransferEnd }>): Promise<string[]> {
  return insert(db, vault, TransferDecisionKind.DISMISSAL, pairs);
}

/**
 * Makes the user's `TransferLinkEnd` rows say what their links say, and returns how many it
 * wrote: every row named by a link is reserved for the oldest link naming it, in either role
 * (link ids are made in creation order). Writers call it inside their transaction, after taking
 * the account lock and deleting any links they unlink, and before inserting new links, so the
 * reservations they rely on are whole:
 *
 * - a link recorded without end rows (by code that predates them, while a deployment is under
 *   way) gets them, so a later link cannot take its rows in the other role;
 * - where two links stored before the rule share a row, the older holds it, as the review does:
 *   the newer is ignored with `ROW_IN_ANOTHER_LINK` (`reviewTransfers`) until one is unlinked;
 * - when the link holding an end is deleted, the next oldest link naming that row takes it.
 *
 * Plaintext indexes and ids only: one statement, no decryption. Two writers running it at once
 * compute the same assignment, so they agree.
 */
export async function ensureTransferLinkEnds(db: Db, vault: VaultContext): Promise<number> {
  return withUserWriteLock(db, vault.userId, async (tx) => {
    return tx.$executeRaw(Prisma.sql`
      INSERT INTO "TransferLinkEnd" ("userId", "endIndex", "decisionId")
      SELECT DISTINCT ON ("endIndex") ${vault.userId}, "endIndex", "decisionId" FROM (
        SELECT "outEndIndex" AS "endIndex", id AS "decisionId", 0 AS "role"
          FROM "TransferDecision" WHERE "userId" = ${vault.userId} AND "kind" = 'LINK' AND "outEndIndex" IS NOT NULL
        UNION ALL
        SELECT "inEndIndex", id, 1
          FROM "TransferDecision" WHERE "userId" = ${vault.userId} AND "kind" = 'LINK' AND "inEndIndex" IS NOT NULL
      ) AS ends
      ORDER BY "endIndex", "decisionId" COLLATE "C", "role"
      ON CONFLICT ("userId", "endIndex") DO UPDATE SET "decisionId" = EXCLUDED."decisionId"
        WHERE "TransferLinkEnd"."decisionId" IS DISTINCT FROM EXCLUDED."decisionId"`);
  });
}

/** The first key of the user's decision lock (an advisory lock's namespace: "trns"). */
const TRANSFER_DECISION_LOCK_SPACE = 0x74726e73;

/**
 * Takes the user's transfer-decision lock until the transaction ends: a transaction-scoped
 * advisory lock keyed by the user. Every writer of the user's decisions takes it first, before
 * any other lock (`recordTransferDecisions`, and `deleteAccountIfEmpty`, which deletes the
 * decisions naming its account), so two of them never wait on each other's rows in a cycle: the
 * second waits here until the first commits. The key is a hash of the user's id; two users
 * whose hashes collide only wait for each other, never see each other's rows.
 */
export async function lockUserTransferDecisions(db: Db, vault: VaultContext): Promise<void> {
  await db.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(${TRANSFER_DECISION_LOCK_SPACE}::int4, hashtext(${vault.userId}))`);
}

/**
 * Locks the user's accounts with these ids until the transaction ends (in id order, so two
 * writers never wait on each other in a cycle) and returns the ids that exist. Recording a
 * decision takes it for the accounts the decision names; deleting an account takes a stronger
 * lock on its row (`deleteAccountIfEmpty`), so the two never interleave: either the decision is
 * recorded first and the deletion removes it, or the account is gone and the decision refused.
 * Two requests deciding about the same pair wait for each other too. Imports, which only
 * reference the account, are not blocked.
 */
export async function lockTransferAccounts(db: Db, vault: VaultContext, accountIds: readonly string[]): Promise<Set<string>> {
  const ids = [...new Set(accountIds)].sort();
  if (ids.length === 0) return new Set();
  const rows = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT id FROM "Account" WHERE "userId" = ${vault.userId} AND id IN (${Prisma.join(ids)})
    ORDER BY id COLLATE "C" FOR NO KEY UPDATE`);
  return new Set(rows.map((row) => row.id));
}

/**
 * What the user has recorded about one pair: the link joining exactly these two rows, and the
 * dismissal of the pair, each by id or null. Found by blind index, without decrypting.
 */
export async function findPairDecisions(db: Db, vault: VaultContext, out: TransferRowName, arrived: TransferRowName): Promise<{ linkId: string | null; dismissalId: string | null }> {
  const link = indexesOf(vault, TransferDecisionKind.LINK, out, arrived);
  const dismissal = indexesOf(vault, TransferDecisionKind.DISMISSAL, out, arrived);
  const rows = await db.transferDecision.findMany({
    where: {
      userId: vault.userId,
      OR: [
        { kind: TransferDecisionKind.LINK, outEndIndex: link.outEndIndex, inEndIndex: link.inEndIndex },
        { kind: TransferDecisionKind.DISMISSAL, pairIndex: dismissal.pairIndex }
      ]
    },
    select: { id: true, kind: true }
  });
  return {
    linkId: rows.find((row) => row.kind === TransferDecisionKind.LINK)?.id ?? null,
    dismissalId: rows.find((row) => row.kind === TransferDecisionKind.DISMISSAL)?.id ?? null
  };
}

/** One of the user's links, by id, or null (another user's id is null too). */
export async function getTransferLink(db: Db, vault: VaultContext, id: string): Promise<VaultTransferDecision | null> {
  const row = await db.transferDecision.findFirst({ where: { id, userId: vault.userId, kind: TransferDecisionKind.LINK }, select: SELECT });
  return row ? decode(vault, row) : null;
}

/** Deletes the user's decisions of this kind with these ids; returns how many were deleted. */
export async function deleteTransferDecisions(db: Db, vault: VaultContext, kind: TransferDecisionKind, ids: readonly string[]): Promise<number> {
  return withUserWriteLock(db, vault.userId, async (tx) => {
    if (ids.length === 0) return 0;
    const deleted = await tx.transferDecision.deleteMany({ where: { userId: vault.userId, kind, id: { in: [...new Set(ids)] } } });
    return deleted.count;
  });
}

/**
 * Deletes every decision that names the account at either end (the account is being deleted).
 * The account id is sealed, so the user's decisions are read and the matching ones deleted.
 */
export async function deleteTransferDecisionsOfAccount(db: Db, vault: VaultContext, accountId: string): Promise<number> {
  return withUserWriteLock(db, vault.userId, async (tx) => {
    const ids = (await listTransferDecisions(tx, vault)).filter((d) => d.out.accountId === accountId || d.in.accountId === accountId).map((d) => d.id);
    if (ids.length === 0) return 0;
    const deleted = await tx.transferDecision.deleteMany({ where: { userId: vault.userId, id: { in: ids } } });
    return deleted.count;
  });
}

/**
 * The fingerprint form of a set of decisions: their number and an MD5 digest of their ids in
 * code-unit order. Decisions are never updated, so any insert or delete changes it. A valuation
 * build reads it in the same database snapshot as the decisions it applies
 * (`readLedgerSnapshot`), so the fingerprint it stores describes them, whatever was recorded or
 * deleted while it ran.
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
