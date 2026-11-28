/**
 * The ledger loader: the one module through which valuation, analytics, and the market-data
 * callers read a user's private rows (accounts, transactions, broker snapshot sets,
 * reconciliation results, and classification overrides), so its callers never touch a
 * private table themselves.
 *
 * Every function takes the signed-in user's vault context (docs/PRIVACY_MODEL.md "Session")
 * and reads only that user's rows. Accounts and transactions are decrypted through the
 * repositories in `src/lib/vault/repos/`; broker evidence, reconciliation, and classification
 * overrides are still plaintext until WP5b converts them. Money and quantities come back as
 * the project's `Decimal` (`src/lib/decimal.ts`, 40 significant digits), copied exactly from
 * the stored value, so the valuation engine and the analytics compute with one arithmetic, the
 * same one vault payloads decode to (see docs/ARCHITECTURE.md "Ledger Loader").
 */
import { Decimal } from "@/lib/decimal";
import { Prisma, type AccountType, type PrismaClient, type ReconciliationStatus, type TransactionSource, type TransactionType } from "@prisma/client";
import { institutionNames } from "@/lib/ledger/institutions";
import type { VaultContext } from "@/lib/vault/context";
import { accountAggregates, accountExists, listAccounts } from "@/lib/vault/repos/accounts";
import { firstTradeDates, hasInstrumentTransaction, listLedger, transactionAggregates } from "@/lib/vault/repos/transactions";

type Db = PrismaClient | Prisma.TransactionClient;

export type LoadedAccount = {
  id: string;
  name: string;
  accountType: AccountType;
  currency: string | null;
  isActive: boolean;
  createdAt: Date;
  institution: { slug: string; name: string };
};

export type LoadedTransaction = {
  id: string;
  accountId: string;
  instrumentId: string | null;
  type: TransactionType;
  source: TransactionSource;
  tradeDate: Date;
  createdAt: Date;
  currency: string;
  quantity: Decimal | null;
  price: Decimal | null;
  amount: Decimal;
  fees: Decimal;
  taxes: Decimal;
  fxRate: Decimal | null;
  externalId: string | null;
};

/** The user's accounts, oldest first, with their institution's name from the shared catalogue. */
export async function loadAccounts(db: Db, vault: VaultContext): Promise<LoadedAccount[]> {
  const accounts = await listAccounts(db, vault);
  const names = await institutionNames(db, accounts.map((account) => account.institutionSlug));
  return accounts.map((account) => ({
    id: account.id,
    name: account.name,
    accountType: account.accountType,
    currency: account.currency,
    isActive: account.isActive,
    createdAt: account.createdAt,
    institution: { slug: account.institutionSlug, name: names.get(account.institutionSlug) ?? account.institutionSlug }
  }));
}

/**
 * The user's whole ledger in stepper order: trade date, then creation time, then id (rows
 * created by one statement share a creation time; ids are generated in insertion order).
 * Decrypted through the transaction repository, which checks every row's authenticated copies.
 */
export async function loadTransactions(db: Db, vault: VaultContext): Promise<LoadedTransaction[]> {
  return (await listLedger(db, vault)).map((tx) => ({
    id: tx.id,
    accountId: tx.accountId,
    instrumentId: tx.instrumentId,
    type: tx.type,
    source: tx.source,
    tradeDate: tx.tradeDate,
    createdAt: tx.createdAt,
    currency: tx.currency,
    quantity: tx.quantity,
    price: tx.price,
    amount: tx.amount,
    fees: tx.fees,
    taxes: tx.taxes,
    fxRate: tx.fxRate,
    externalId: tx.externalId
  }));
}

/** An exact copy of a stored numeric in the project's Decimal (the constructor never rounds). */
function exact(value: Prisma.Decimal): Decimal {
  return new Decimal(value.toString());
}

/** Broker positions that carry a market value: the valuation's price-only evidence. */
export type LoadedPositionEvidence = {
  instrumentId: string;
  quantity: Decimal;
  marketValue: Decimal;
  currency: string | null;
  asOf: Date;
};

export async function loadPositionEvidence(db: Db, vault: VaultContext): Promise<LoadedPositionEvidence[]> {
  const rows = await db.positionSnapshot.findMany({
    where: { marketValue: { not: null }, snapshotSet: { userId: vault.userId } },
    select: { instrumentId: true, quantity: true, marketValue: true, currency: true, snapshotSet: { select: { asOf: true } } }
  });
  return rows.map((row) => ({ instrumentId: row.instrumentId, quantity: exact(row.quantity), marketValue: exact(row.marketValue as Prisma.Decimal), currency: row.currency, asOf: row.snapshotSet.asOf }));
}

/** Per account, the as-of time of its newest complete broker evidence (positions or cash). */
export async function loadLatestEvidence(db: Db, vault: VaultContext, accountIds: string[]): Promise<Map<string, Date>> {
  if (accountIds.length === 0) return new Map();
  const rows = await db.brokerSnapshotSet.findMany({
    where: { userId: vault.userId, accountId: { in: accountIds }, OR: [{ positionsComplete: true }, { cashComplete: true }] },
    orderBy: [{ accountId: "asc" }, { asOf: "desc" }],
    distinct: ["accountId"],
    select: { accountId: true, asOf: true }
  });
  return new Map(rows.map((row) => [row.accountId, row.asOf]));
}

export type LoadedReconciliation = { asOf: Date; items: Array<{ accountId: string; status: ReconciliationStatus }> };

/** The user's newest reconciliation run with its items' accounts and statuses. */
export async function loadLatestReconciliation(db: Db, vault: VaultContext): Promise<LoadedReconciliation | null> {
  return db.reconciliationRun.findFirst({
    where: { userId: vault.userId },
    orderBy: [{ asOf: "desc" }, { createdAt: "desc" }],
    select: { asOf: true, items: { select: { accountId: true, status: true } } }
  });
}

export type LoadedClassification = {
  instrumentId: string;
  assetClass: string | null;
  vehicle: string | null;
  sector: string | null;
  region: string | null;
  country: string | null;
  updatedAt: Date;
};

/** The user's classification overrides (all, or for the given instruments). */
export async function loadClassificationOverrides(db: Db, vault: VaultContext, instrumentIds?: string[]): Promise<LoadedClassification[]> {
  if (instrumentIds && instrumentIds.length === 0) return [];
  return db.userInstrumentClassification.findMany({
    where: { userId: vault.userId, ...(instrumentIds ? { instrumentId: { in: instrumentIds } } : {}) },
    select: { instrumentId: true, assetClass: true, vehicle: true, sector: true, region: true, country: true, updatedAt: true }
  });
}

/**
 * Cheap aggregates of the user's rows for the valuation fingerprint: counts and newest
 * timestamps only, which stay plaintext metadata under encryption. Any insert, update, or
 * delete of a transaction, account, or broker snapshot set changes one of them. The user's
 * base currency and valuation time zone are preferences (metadata) and come along.
 */
export type LedgerAggregates = {
  baseCurrency: string | null;
  timeZone: string | null;
  transactions: string;
  accounts: string;
  evidence: string;
};

/**
 * Metadata only, so it takes the owner's id rather than a vault context: the valuation state
 * a page or the status route reports needs no key.
 */
export async function loadLedgerAggregates(db: Db, owner: { userId: string }): Promise<LedgerAggregates> {
  const userId = owner.userId;
  const [rows, transactions, accounts] = await Promise.all([
    db.$queryRaw<Array<Omit<LedgerAggregates, "accounts" | "transactions">>>(Prisma.sql`
    SELECT
      (SELECT "baseCurrency" FROM "User" WHERE id = ${userId}) AS "baseCurrency",
      (SELECT "timeZone" FROM "UserAnalyticsSettings" WHERE "userId" = ${userId}) AS "timeZone",
      (SELECT count(*)::text || ':' || coalesce(extract(epoch FROM max("createdAt"))::text, '')
         FROM "BrokerSnapshotSet" WHERE "userId" = ${userId}) AS "evidence"`),
    transactionAggregates(db, owner),
    accountAggregates(db, owner)
  ]);
  return { ...rows[0], transactions, accounts };
}

/** Each account's first trade date (metadata: trade dates stay plaintext). */
export async function loadFirstTradeDates(db: Db, vault: VaultContext): Promise<Map<string, Date | null>> {
  return firstTradeDates(db, vault);
}

/** Whether the user's ledger has a transaction in the instrument. */
export async function hasInstrumentTransactions(db: Db, vault: VaultContext, instrumentId: string): Promise<boolean> {
  return hasInstrumentTransaction(db, vault, instrumentId);
}

/** Whether the account is the user's. */
export async function ownsAccount(db: Db, vault: VaultContext, accountId: string): Promise<boolean> {
  return accountExists(db, vault, accountId);
}
