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
import { institutionName, institutionNames } from "@/lib/ledger/institutions";
import type { VaultContext } from "@/lib/vault/context";
import { accountAggregates, accountExists, listAccounts } from "@/lib/vault/repos/accounts";
import { listSnapshotSets, snapshotSetAggregates } from "@/lib/vault/repos/broker-evidence";
import { listClassifications } from "@/lib/vault/repos/classifications";
import { listingChoiceAggregates, listListingChoices, type VaultListingChoice } from "@/lib/vault/repos/listing-choices";
import { latestReconciliationRun } from "@/lib/vault/repos/reconciliation-runs";
import { compareLedgerOrder } from "@/lib/ledger/day-order";
import { firstTradeDates, hasInstrumentTransaction, ledgerInstrumentIds, listLedger, transactionAggregates } from "@/lib/vault/repos/transactions";
import { listTransferDecisions, transferDecisionAggregates, type VaultTransferDecision } from "@/lib/vault/repos/transfer-decisions";

type Db = PrismaClient | Prisma.TransactionClient;

/** A snapshot read's transaction: how long it may wait for a connection and how long it may run. */
export const LEDGER_SNAPSHOT_LIMITS = { maxWaitMs: 10_000, timeoutMs: 120_000 } as const;

/**
 * Runs `read` against one state of the database: a read-only `REPEATABLE READ` transaction, so
 * every query it makes sees the same committed rows, whatever commits or rolls back meanwhile.
 * A caller that compares or fingerprints two reads (a valuation build's fingerprint and its
 * inputs, reconciliation's ledger and evidence) makes both here, then computes outside it.
 * Nothing here writes, and no lock is taken: writers are never blocked by it.
 */
export async function readLedgerSnapshot<T>(prisma: PrismaClient, read: (db: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw(Prisma.sql`SET TRANSACTION READ ONLY`);
      return read(tx);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: LEDGER_SNAPSHOT_LIMITS.maxWaitMs, timeout: LEDGER_SNAPSHOT_LIMITS.timeoutMs }
  );
}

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
  /**
   * The trade price in `currency`, or null. A row whose price is quoted in another currency
   * (`priceQuote.currency` is not `currency`) has none here, exactly as before such prices were
   * kept: cash, cost, and every ledger-price estimate stay as they were.
   */
  price: Decimal | null;
  /**
   * The price as the statement quoted it, in its own currency: the price anchors and the
   * cross-check read this (a foreign share bought in a sterling account is checked in its own
   * currency). Equal to `price` in `currency` for every other priced row; null without a price.
   */
  priceQuote: { price: Decimal; currency: string } | null;
  amount: Decimal;
  fees: Decimal;
  taxes: Decimal;
  fxRate: Decimal | null;
  externalId: string | null;
  /** The row's import identity (with its account, the name a transfer decision gives the row). */
  dedupKey: string;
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
    institution: { slug: account.institutionSlug, name: institutionName(names, account.institutionSlug) }
  }));
}

/**
 * The user's whole ledger in stepper order (`compareLedgerOrder`, `day-order.ts`): the trade
 * instant, then the type's rank within a day, then the import identity, so rows that share an
 * instant replay in the same order whatever order they were inserted or listed in (the plaintext
 * creation time and the row ids are not used). Decrypted through the transaction repository,
 * which checks every row's authenticated copies.
 */
export async function loadTransactions(db: Db, vault: VaultContext): Promise<LoadedTransaction[]> {
  return (await listLedger(db, vault)).sort(compareLedgerOrder).map((tx) => ({
    id: tx.id,
    accountId: tx.accountId,
    instrumentId: tx.instrumentId,
    type: tx.type,
    source: tx.source,
    tradeDate: tx.tradeDate,
    createdAt: tx.createdAt,
    currency: tx.currency,
    quantity: tx.quantity,
    price: tx.priceCurrency && tx.priceCurrency !== tx.currency ? null : tx.price,
    priceQuote: tx.price === null ? null : { price: tx.price, currency: tx.priceCurrency ?? tx.currency },
    amount: tx.amount,
    fees: tx.fees,
    taxes: tx.taxes,
    fxRate: tx.fxRate,
    externalId: tx.externalId,
    dedupKey: tx.dedupKey
  }));
}

/** The user's transfer decisions (links and dismissals), in the order they were made. */
export async function loadTransferDecisions(db: Db, vault: VaultContext): Promise<VaultTransferDecision[]> {
  return listTransferDecisions(db, vault);
}

/** Broker positions that carry a market value: the valuation's price-only evidence. */
export type LoadedPositionEvidence = {
  instrumentId: string;
  quantity: Decimal;
  marketValue: Decimal;
  currency: string | null;
  asOf: Date;
};

/**
 * Every broker position with a market value, with its set's as-of time, from the user's
 * snapshot sets in the order they were stored (creation time, then id; positions in report
 * order). Decrypted through the broker-evidence repository, which checks each set's copies.
 */
export async function loadPositionEvidence(db: Db, vault: VaultContext): Promise<LoadedPositionEvidence[]> {
  const evidence: LoadedPositionEvidence[] = [];
  for (const set of await listSnapshotSets(db, vault)) {
    for (const position of set.positions) {
      if (position.marketValue === null) continue;
      evidence.push({ instrumentId: position.instrumentId, quantity: position.quantity, marketValue: position.marketValue, currency: position.currency, asOf: set.asOf });
    }
  }
  return evidence;
}

/** Per account, the as-of time of its newest complete broker evidence (positions or cash). */
export async function loadLatestEvidence(db: Db, vault: VaultContext, accountIds: string[]): Promise<Map<string, Date>> {
  const latest = new Map<string, Date>();
  for (const set of await listSnapshotSets(db, vault, { accountIds, complete: "any" })) {
    const current = latest.get(set.accountId);
    if (!current || set.asOf.getTime() > current.getTime()) latest.set(set.accountId, set.asOf);
  }
  return latest;
}

export type LoadedReconciliation = { asOf: Date; items: Array<{ accountId: string; status: ReconciliationStatus }> };

/** The user's newest reconciliation run with its items' accounts and statuses. */
export async function loadLatestReconciliation(db: Db, vault: VaultContext): Promise<LoadedReconciliation | null> {
  const run = await latestReconciliationRun(db, vault);
  return run ? { asOf: run.asOf, items: run.items.map((item) => ({ accountId: item.accountId, status: item.status })) } : null;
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

/** The user's classification overrides (all, or for the given instruments), decrypted. */
export async function loadClassificationOverrides(db: Db, vault: VaultContext, instrumentIds?: string[]): Promise<LoadedClassification[]> {
  return (await listClassifications(db, vault, instrumentIds)).map(({ instrumentId, assetClass, vehicle, sector, region, country, updatedAt }) => ({
    instrumentId,
    assetClass,
    vehicle,
    sector,
    region,
    country,
    updatedAt
  }));
}

/**
 * The user's listing choices (all, or for the given instruments), decrypted: how they chose to
 * price an instrument for themselves (docs/ARCHITECTURE.md "Listing Choices").
 */
export async function loadListingChoices(db: Db, vault: VaultContext, instrumentIds?: readonly string[]): Promise<VaultListingChoice[]> {
  return listListingChoices(db, vault, instrumentIds);
}

/**
 * Cheap aggregates of the user's rows for the valuation fingerprint: counts and newest
 * timestamps only, which stay plaintext metadata under encryption. Any insert, update, or
 * delete of a transaction, account, broker snapshot set, transfer decision, or listing choice
 * changes one of them. The user's
 * base currency and valuation time zone are preferences (metadata) and come along.
 */
export type LedgerAggregates = {
  baseCurrency: string | null;
  timeZone: string | null;
  transactions: string;
  accounts: string;
  evidence: string;
  /** Count and a digest of the ids of the user's transfer decisions (links and dismissals). */
  transferDecisions: string;
  /** Count and a digest of the ids and revisions of the user's listing choices. */
  listingChoices: string;
};

/**
 * Metadata only, so it takes the owner's id rather than a vault context: the valuation state
 * a page or the status route reports needs no key.
 */
export async function loadLedgerAggregates(db: Db, owner: { userId: string }): Promise<LedgerAggregates> {
  const userId = owner.userId;
  const [rows, transactions, accounts, evidence, transferDecisions, listingChoices] = await Promise.all([
    db.$queryRaw<Array<Pick<LedgerAggregates, "baseCurrency" | "timeZone">>>(Prisma.sql`
    SELECT
      (SELECT "baseCurrency" FROM "User" WHERE id = ${userId}) AS "baseCurrency",
      (SELECT "timeZone" FROM "UserAnalyticsSettings" WHERE "userId" = ${userId}) AS "timeZone"`),
    transactionAggregates(db, owner),
    accountAggregates(db, owner),
    snapshotSetAggregates(db, owner),
    transferDecisionAggregates(db, owner),
    listingChoiceAggregates(db, owner)
  ]);
  return { ...rows[0], transactions, accounts, evidence, transferDecisions, listingChoices };
}

/** Each account's first trade date (metadata: trade dates stay plaintext). */
export async function loadFirstTradeDates(db: Db, vault: VaultContext): Promise<Map<string, Date | null>> {
  return firstTradeDates(db, vault);
}

/**
 * The instruments the user's ledger has rows in (decrypting one row per instrument, not the whole
 * ledger): the scope of the page-open price top-up (WP30), which only ever sends shared listings'
 * tickers out.
 */
export async function loadLedgerInstrumentIds(db: Db, vault: VaultContext): Promise<string[]> {
  return ledgerInstrumentIds(db, vault);
}

/** Whether the user's ledger has a transaction in the instrument. */
export async function hasInstrumentTransactions(db: Db, vault: VaultContext, instrumentId: string): Promise<boolean> {
  return hasInstrumentTransaction(db, vault, instrumentId);
}

/** Whether the account is the user's. */
export async function ownsAccount(db: Db, vault: VaultContext, accountId: string): Promise<boolean> {
  return accountExists(db, vault, accountId);
}
