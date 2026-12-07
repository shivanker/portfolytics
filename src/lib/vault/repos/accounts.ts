/**
 * Accounts: the only module that reads or writes `Account` (docs/PRIVACY_MODEL.md "Rules for
 * code" 1).
 *
 * Stored layout: plaintext `id`, `userId`, `isActive`, timestamps, and `identityIndex` (the
 * account-identity blind index of the ledger account key, unique per user); everything else
 * (institution slug, name, wrapper type, currency, ledger account key, external ids) is sealed
 * in `payload`. On every read the identity index is recomputed from the decrypted key and
 * compared with the stored one, so a row moved to another identity is detected.
 */
import { AccountType, Prisma } from "@prisma/client";
import { z } from "zod";
import { definePayloadCodec } from "@/lib/vault/codec";
import type { VaultContext } from "@/lib/vault/context";
import { accountIdentityIndex } from "@/lib/vault/indexes";
import { reconciliationItemCounts, removeAccountFromRuns } from "@/lib/vault/repos/reconciliation-runs";
import { deleteTransferDecisionsOfAccount, lockUserTransferDecisions } from "@/lib/vault/repos/transfer-decisions";
import { checkIndex, newRowId, openColumn, sealColumn, type Db } from "@/lib/vault/rows";
import { withUserWriteLock } from "@/lib/security/move-lock";

export type VaultAccount = {
  id: string;
  userId: string;
  institutionSlug: string;
  name: string;
  accountType: AccountType;
  currency: string | null;
  /** The ledger account key, `<institution slug>:<durable key>`. */
  durableKey: string;
  externalId: string | null;
  brokerAccountRef: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
};

const accountPayload = z
  .object({
    institutionSlug: z.string(),
    name: z.string(),
    accountType: z.nativeEnum(AccountType),
    currency: z.string().nullable(),
    durableKey: z.string(),
    externalId: z.string().nullable(),
    brokerAccountRef: z.string().nullable()
  })
  .strict();

type AccountPayload = z.infer<typeof accountPayload>;

export const ACCOUNT_PAYLOAD = definePayloadCodec<AccountPayload>("vault.account", accountPayload);

const SELECT = { id: true, userId: true, identityIndex: true, payload: true, isActive: true, createdAt: true, updatedAt: true } as const;
type StoredAccount = Prisma.AccountGetPayload<{ select: typeof SELECT }>;

function binding(rowId: string) {
  return { table: "Account", column: "payload", rowId } as const;
}

function decode(vault: VaultContext, row: StoredAccount): VaultAccount {
  const payload = openColumn(vault, ACCOUNT_PAYLOAD, binding(row.id), row.payload);
  checkIndex("Account", row.id, "identityIndex", row.identityIndex, accountIdentityIndex(vault, payload.durableKey));
  return { id: row.id, userId: row.userId, ...payload, isActive: row.isActive, createdAt: row.createdAt, updatedAt: row.updatedAt };
}

/** The user's accounts, oldest first (creation time, then id). */
export async function listAccounts(db: Db, vault: VaultContext): Promise<VaultAccount[]> {
  const rows = await db.account.findMany({ where: { userId: vault.userId }, select: SELECT, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  return rows.map((row) => decode(vault, row));
}

/** The user's accounts with the given ids (unknown and foreign ids are absent), oldest first. */
export async function getAccounts(db: Db, vault: VaultContext, ids: readonly string[]): Promise<VaultAccount[]> {
  if (ids.length === 0) return [];
  const rows = await db.account.findMany({ where: { userId: vault.userId, id: { in: [...new Set(ids)] } }, select: SELECT, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  return rows.map((row) => decode(vault, row));
}

/** One of the user's accounts, or null when the id is unknown or another user's. */
export async function getAccount(db: Db, vault: VaultContext, id: string): Promise<VaultAccount | null> {
  const row = await db.account.findFirst({ where: { id, userId: vault.userId }, select: SELECT });
  return row ? decode(vault, row) : null;
}

/** Whether the account is the user's (no decryption). */
export async function accountExists(db: Db, vault: VaultContext, id: string): Promise<boolean> {
  return (await db.account.findFirst({ where: { id, userId: vault.userId }, select: { id: true } })) !== null;
}

/** The user's account with this ledger account key (`<institution slug>:<durable key>`), or null. */
export async function findAccountByKey(db: Db, vault: VaultContext, ledgerKey: string): Promise<VaultAccount | null> {
  const row = await db.account.findUnique({
    where: { userId_identityIndex: { userId: vault.userId, identityIndex: accountIdentityIndex(vault, ledgerKey) } },
    select: SELECT
  });
  return row ? decode(vault, row) : null;
}

/** What an import knows about an account. `undefined` means "the source does not say". */
export type ImportedAccount = {
  institutionSlug: string;
  /** The ledger account key, `<institution slug>:<durable key>`. */
  durableKey: string;
  name: string;
  accountType?: AccountType;
  currency?: string;
  externalId?: string;
  brokerAccountRef?: string;
};

function retryableIdentityRace(): Error {
  return Object.assign(new Error("Account identity changed during import commit"), { retryableLedgerTransaction: true });
}

/**
 * Creates the user's account for an import, or updates its descriptive fields. Never re-keys
 * an account. A field the import does not carry (`undefined`) keeps its stored value, so a
 * source without a wrapper type never resets the label; a new account without one is `OTHER`.
 * The account becomes active again. Run inside the import's serializable transaction; a
 * concurrent creation of the same account is reported as retryable.
 */
export async function upsertImportedAccount(db: Prisma.TransactionClient, vault: VaultContext, input: ImportedAccount): Promise<VaultAccount> {
  return withUserWriteLock(db, vault.userId, async (tx) => {
    const existing = await findAccountByKey(tx, vault, input.durableKey);
    if (existing) {
      const next: AccountPayload = {
        institutionSlug: existing.institutionSlug,
        name: input.name,
        accountType: input.accountType ?? existing.accountType,
        currency: input.currency === undefined ? existing.currency : input.currency,
        durableKey: existing.durableKey,
        externalId: input.externalId === undefined ? existing.externalId : input.externalId,
        brokerAccountRef: input.brokerAccountRef === undefined ? existing.brokerAccountRef : input.brokerAccountRef
      };
      const row = await tx.account.update({
        where: { id: existing.id },
        data: { payload: sealColumn(vault, ACCOUNT_PAYLOAD, binding(existing.id), next), isActive: true },
        select: SELECT
      });
      return decode(vault, row);
    }

    const id = newRowId();
    const payload: AccountPayload = {
      institutionSlug: input.institutionSlug,
      name: input.name,
      accountType: input.accountType ?? AccountType.OTHER,
      currency: input.currency ?? null,
      durableKey: input.durableKey,
      externalId: input.externalId ?? null,
      brokerAccountRef: input.brokerAccountRef ?? null
    };
    try {
      const row = await tx.account.create({
        data: {
          id,
          userId: vault.userId,
          identityIndex: accountIdentityIndex(vault, input.durableKey),
          payload: sealColumn(vault, ACCOUNT_PAYLOAD, binding(id), payload)
        },
        select: SELECT
      });
      return decode(vault, row);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw retryableIdentityRace();
      throw error;
    }
  });
}

/**
 * Sets the account's wrapper label. Returns false when the account is not the user's. The
 * payload is re-sealed under a row lock so a concurrent update cannot be lost.
 */
export async function setAccountType(db: Db, vault: VaultContext, id: string, accountType: AccountType): Promise<boolean> {
  const run = async (tx: Prisma.TransactionClient) => {
    // The user's decision lock before the account's, in the order every decision writer takes
    // them: the cleanup below deletes decisions and their end rows.
    await lockUserTransferDecisions(tx, vault);
    const locked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT id FROM "Account" WHERE id = ${id} AND "userId" = ${vault.userId} FOR UPDATE`);
    if (locked.length !== 1) return false;
    const current = await getAccount(tx, vault, id);
    if (!current) return false;
    const { id: _id, userId: _userId, isActive: _active, createdAt: _created, updatedAt: _updated, ...payload } = current;
    void _id, _userId, _active, _created, _updated;
    await tx.account.update({ where: { id }, data: { payload: sealColumn(vault, ACCOUNT_PAYLOAD, binding(id), { ...payload, accountType }) } });
    return true;
  };
  return withUserWriteLock(db, vault.userId, run);
}

/** Count and newest `updatedAt` of the user's accounts, for the valuation fingerprint (metadata only). */
export async function accountAggregates(db: Db, owner: { userId: string }): Promise<string> {
  const rows = await db.$queryRaw<Array<{ value: string }>>(Prisma.sql`
    SELECT count(*)::text || ':' || coalesce(extract(epoch FROM max("updatedAt"))::text, '') AS value
    FROM "Account" WHERE "userId" = ${owner.userId}`);
  return rows[0].value;
}

/**
 * Deletes one of the user's accounts only if nothing references it any more: no transactions,
 * no broker snapshot sets, and no reconciliation result that compared against broker evidence
 * (all checked inside the transaction that deletes it). The account's other reconciliation
 * results (those that only said no evidence existed) are removed from the stored runs, as the
 * former item table's cascade removed them, and so are the transfer decisions that name it.
 * Returns whether it was deleted.
 */
export async function deleteAccountIfEmpty(db: Db, vault: VaultContext, id: string): Promise<boolean> {
  const run = async (tx: Prisma.TransactionClient) => {
    // The user's decision lock before the account's, in the order every decision writer takes
    // them: the cleanup below deletes decisions and their end rows.
    await lockUserTransferDecisions(tx, vault);
    const locked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT id FROM "Account" WHERE id = ${id} AND "userId" = ${vault.userId} FOR UPDATE`);
    if (locked.length !== 1) return false;
    if ((await reconciliationItemCounts(tx, vault, id)).evidenced > 0) return false;
    const deleted = await tx.account.deleteMany({ where: { id, userId: vault.userId, transactions: { none: {} }, brokerSnapshotSets: { none: {} } } });
    if (deleted.count !== 1) return false;
    await removeAccountFromRuns(tx, vault, id);
    // The user's transfer decisions that name the account go with it.
    await deleteTransferDecisionsOfAccount(tx, vault, id);
    return true;
  };
  return withUserWriteLock(db, vault.userId, run);
}

/** What references an account, for the empty-account script's report. */
export async function accountReferenceCounts(db: Db, vault: VaultContext, id: string) {
  const row = await db.account.findFirst({
    where: { id, userId: vault.userId },
    select: { _count: { select: { transactions: true, brokerSnapshotSets: true } } }
  });
  if (!row) return null;
  const results = await reconciliationItemCounts(db, vault, id);
  return { ...row._count, reconciliationItems: results.items, evidencedReconciliationItems: results.evidenced };
}
