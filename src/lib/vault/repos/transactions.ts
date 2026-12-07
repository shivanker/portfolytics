/**
 * Ledger transactions: the only module that reads or writes `Transaction`.
 *
 * Stored layout. Plaintext: `id`, `userId`, `accountId`, `importBatchId`, `rawPayloadId`,
 * `source`, `type`, `tradeDate`, timestamps, `importIdentity` (the import-identity blind index
 * of the dedupe key; unique per user and account, which makes a repeated import add nothing),
 * and `instrumentIndex` (the instrument blind index, null for a cash row). Sealed in
 * `payload`: the instrument id, currency, quantity, price, amount, fees, taxes, FX rate,
 * settle date, external id, description, metadata, the dedupe key, and authenticated copies of
 * `accountId`, `type`, `tradeDate`, and `source`.
 *
 * On every read the copies are compared with the plaintext columns and both blind indexes are
 * recomputed from the decrypted values; any difference throws `VaultIntegrityError`, so an
 * edited plaintext column cannot change the ledger.
 *
 * Money, quantities, prices, and rates are stored as the `numeric(36,12)` columns stored them
 * (`storedNumeric`) and come back as the project's `Decimal`.
 */
import { Prisma, TransactionSource, TransactionType } from "@prisma/client";
import { z } from "zod";
import { Decimal } from "@/lib/decimal";
import { definePayloadCodec, zFiniteDecimal } from "@/lib/vault/codec";
import type { VaultContext } from "@/lib/vault/context";
import { importIdentityIndex, instrumentIndex, instrumentIndexOrNull } from "@/lib/vault/indexes";
import { isPlainJson, zJson, type JsonValue } from "@/lib/vault/repos/json";
import { checkCopies, checkIndex, newRowId, openColumn, sealColumn, storedNumeric, storedNumericOrNull, type Db } from "@/lib/vault/rows";
import { withUserWriteLock } from "@/lib/security/move-lock";

const transactionPayload = z
  .object({
    accountId: z.string(),
    type: z.nativeEnum(TransactionType),
    tradeDate: z.date(),
    source: z.nativeEnum(TransactionSource),
    instrumentId: z.string().nullable(),
    settleDate: z.date().nullable(),
    currency: z.string(),
    quantity: zFiniteDecimal.nullable(),
    price: zFiniteDecimal.nullable(),
    /**
     * The currency `price` is quoted in, present only when it is not `currency` (a Trading 212
     * row's quoted price for a share priced in another currency than its cash). Absent on every
     * other row, so their payloads are unchanged. Only price anchors and the cross-check read a
     * price in another currency (the ledger loader gives every other reader no price for such a row).
     */
    priceCurrency: z.string().optional(),
    amount: zFiniteDecimal,
    fees: zFiniteDecimal,
    taxes: zFiniteDecimal,
    fxRate: zFiniteDecimal.nullable(),
    externalId: z.string().nullable(),
    description: z.string().nullable(),
    metadata: zJson.nullable(),
    dedupKey: z.string()
  })
  .strict();
type TransactionPayload = z.infer<typeof transactionPayload>;

/** The schema itself, for the test that the hand-written check agrees with it. */
export const TRANSACTION_PAYLOAD_SCHEMA = transactionPayload;

const TRANSACTION_KEYS: ReadonlySet<string> = new Set(Object.keys(transactionPayload.shape));
/** Keys a payload may omit. */
const OPTIONAL_TRANSACTION_KEYS: ReadonlySet<string> = new Set(["priceCurrency"]);
const REQUIRED_TRANSACTION_KEY_COUNT = TRANSACTION_KEYS.size - OPTIONAL_TRANSACTION_KEYS.size;
const TRANSACTION_TYPES: ReadonlySet<unknown> = new Set(Object.values(TransactionType));
const TRANSACTION_SOURCES: ReadonlySet<unknown> = new Set(Object.values(TransactionSource));

const isString = (value: unknown): value is string => typeof value === "string";
const isStringOrNull = (value: unknown) => value === null || typeof value === "string";
const isValidDate = (value: unknown) => value instanceof Date && !Number.isNaN(value.getTime());
const isFiniteDecimal = (value: unknown) => Decimal.isDecimal(value) && (value as Decimal).isFinite();
const isFiniteDecimalOrNull = (value: unknown) => value === null || isFiniteDecimal(value);

/**
 * Exactly the checks of `transactionPayload` (a strict object: these keys and no other, each of
 * its type), written out by hand because the ledger decodes thousands of these per request.
 * `vault-repositories` and the codec tests check that it agrees with the schema.
 */
export function isTransactionPayload(value: unknown): value is TransactionPayload {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v);
  let optional = 0;
  for (const key of keys) {
    if (!TRANSACTION_KEYS.has(key)) return false;
    if (OPTIONAL_TRANSACTION_KEYS.has(key)) optional += 1;
  }
  if (keys.length - optional !== REQUIRED_TRANSACTION_KEY_COUNT) return false;
  if ("priceCurrency" in v && !isString(v.priceCurrency)) return false;
  return (
    isString(v.accountId) &&
    TRANSACTION_TYPES.has(v.type) &&
    isValidDate(v.tradeDate) &&
    TRANSACTION_SOURCES.has(v.source) &&
    isStringOrNull(v.instrumentId) &&
    (v.settleDate === null || isValidDate(v.settleDate)) &&
    isString(v.currency) &&
    isFiniteDecimalOrNull(v.quantity) &&
    isFiniteDecimalOrNull(v.price) &&
    isFiniteDecimal(v.amount) &&
    isFiniteDecimal(v.fees) &&
    isFiniteDecimal(v.taxes) &&
    isFiniteDecimalOrNull(v.fxRate) &&
    isStringOrNull(v.externalId) &&
    isStringOrNull(v.description) &&
    (v.metadata === null || isPlainJson(v.metadata)) &&
    isString(v.dedupKey)
  );
}

export const TRANSACTION_PAYLOAD = definePayloadCodec<TransactionPayload>("vault.transaction", transactionPayload, { accept: isTransactionPayload });

export type VaultTransaction = {
  id: string;
  userId: string;
  accountId: string;
  importBatchId: string | null;
  rawPayloadId: string | null;
  source: TransactionSource;
  type: TransactionType;
  tradeDate: Date;
  createdAt: Date;
  updatedAt: Date;
  instrumentId: string | null;
  settleDate: Date | null;
  currency: string;
  quantity: Decimal | null;
  price: Decimal | null;
  /** The currency `price` is quoted in when it is not `currency`; null otherwise. */
  priceCurrency: string | null;
  amount: Decimal;
  fees: Decimal;
  taxes: Decimal;
  fxRate: Decimal | null;
  externalId: string | null;
  description: string | null;
  metadata: JsonValue | null;
  dedupKey: string;
};

/** A transaction to insert. Decimal-like values are stored as `numeric(36,12)` stored them. */
export type NewTransaction = {
  accountId: string;
  importBatchId?: string | null;
  rawPayloadId?: string | null;
  source: TransactionSource;
  type: TransactionType;
  tradeDate: Date;
  settleDate?: Date | null;
  currency: string;
  instrumentId?: string | null;
  quantity?: Decimal.Value | null;
  price?: Decimal.Value | null;
  /** The currency `price` is quoted in, when it is not `currency`. */
  priceCurrency?: string | null;
  amount: Decimal.Value;
  fees?: Decimal.Value | null;
  taxes?: Decimal.Value | null;
  fxRate?: Decimal.Value | null;
  externalId?: string | null;
  description?: string | null;
  /** Kept exactly as a JSON column kept it. */
  metadata?: Record<string, unknown> | null;
  dedupKey: string;
};

const SELECT = {
  id: true,
  userId: true,
  accountId: true,
  importBatchId: true,
  rawPayloadId: true,
  source: true,
  type: true,
  tradeDate: true,
  importIdentity: true,
  instrumentIndex: true,
  payload: true,
  createdAt: true,
  updatedAt: true
} as const;
type StoredTransaction = Prisma.TransactionGetPayload<{ select: typeof SELECT }>;

const column = (rowId: string) => ({ table: "Transaction", column: "payload", rowId }) as const;

/** Recomputes instrument blind indexes, each distinct instrument once (for one read only). */
type IndexMemo = Map<string, string>;

function decode(vault: VaultContext, row: StoredTransaction, instrumentIndexes?: IndexMemo): VaultTransaction {
  const payload = openColumn(vault, TRANSACTION_PAYLOAD, column(row.id), row.payload);
  checkCopies("Transaction", row.id, {
    accountId: [row.accountId, payload.accountId],
    type: [row.type, payload.type],
    tradeDate: [row.tradeDate, payload.tradeDate],
    source: [row.source, payload.source]
  });
  checkIndex("Transaction", row.id, "importIdentity", row.importIdentity, importIdentityIndex(vault, payload.dedupKey));
  let expectedInstrumentIndex: string | null = null;
  if (payload.instrumentId !== null) {
    expectedInstrumentIndex = instrumentIndexes?.get(payload.instrumentId) ?? instrumentIndex(vault, payload.instrumentId);
    instrumentIndexes?.set(payload.instrumentId, expectedInstrumentIndex);
  }
  checkIndex("Transaction", row.id, "instrumentIndex", row.instrumentIndex, expectedInstrumentIndex);
  return {
    id: row.id,
    userId: row.userId,
    accountId: row.accountId,
    importBatchId: row.importBatchId,
    rawPayloadId: row.rawPayloadId,
    source: row.source,
    type: row.type,
    tradeDate: row.tradeDate,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    instrumentId: payload.instrumentId,
    settleDate: payload.settleDate,
    currency: payload.currency,
    quantity: payload.quantity,
    price: payload.price,
    priceCurrency: payload.priceCurrency ?? null,
    amount: payload.amount,
    fees: payload.fees,
    taxes: payload.taxes,
    fxRate: payload.fxRate,
    externalId: payload.externalId,
    description: payload.description,
    metadata: payload.metadata,
    dedupKey: payload.dedupKey
  };
}

function rowData(vault: VaultContext, input: NewTransaction): Prisma.TransactionCreateManyInput {
  const id = newRowId();
  const payload: TransactionPayload = {
    accountId: input.accountId,
    type: input.type,
    tradeDate: input.tradeDate,
    source: input.source,
    instrumentId: input.instrumentId ?? null,
    settleDate: input.settleDate ?? null,
    currency: input.currency,
    quantity: storedNumericOrNull(input.quantity, "quantity"),
    price: storedNumericOrNull(input.price, "price"),
    ...(input.priceCurrency && input.priceCurrency !== input.currency ? { priceCurrency: input.priceCurrency } : {}),
    amount: storedNumeric(input.amount, "amount"),
    fees: storedNumeric(input.fees ?? 0, "fees"),
    taxes: storedNumeric(input.taxes ?? 0, "taxes"),
    fxRate: storedNumericOrNull(input.fxRate, "fxRate"),
    externalId: input.externalId ?? null,
    description: input.description ?? null,
    metadata: input.metadata === undefined || input.metadata === null ? null : (JSON.parse(JSON.stringify(input.metadata)) as JsonValue),
    dedupKey: input.dedupKey
  };
  return {
    id,
    userId: vault.userId,
    accountId: input.accountId,
    importBatchId: input.importBatchId ?? null,
    rawPayloadId: input.rawPayloadId ?? null,
    source: input.source,
    type: input.type,
    tradeDate: input.tradeDate,
    importIdentity: importIdentityIndex(vault, input.dedupKey),
    instrumentIndex: instrumentIndexOrNull(vault, payload.instrumentId),
    payload: sealColumn(vault, TRANSACTION_PAYLOAD, column(id), payload)
  };
}

/**
 * Inserts one transaction unless the account already has one with the same import identity
 * (the unique index decides, inside the caller's transaction). Returns the stored row, or null
 * when it already existed.
 */
export async function insertTransactionIfNew(db: Db, vault: VaultContext, input: NewTransaction): Promise<VaultTransaction | null> {
  return withUserWriteLock(db, vault.userId, async (tx) => {
    const [row] = await tx.transaction.createManyAndReturn({ data: [rowData(vault, input)], skipDuplicates: true, select: SELECT });
    return row ? decode(vault, row) : null;
  });
}

/**
 * Inserts transactions in the given order (ids sort in that order), each unless the account
 * already has one with the same import identity, in statements of 1,000. Returns, aligned with
 * `inputs`, the stored row or null where one already existed.
 */
export async function insertTransactionsIfNew(db: Db, vault: VaultContext, inputs: readonly NewTransaction[]): Promise<Array<VaultTransaction | null>> {
  return withUserWriteLock(db, vault.userId, async (tx) => {
    const rows = inputs.map((input) => rowData(vault, input));
    const stored = new Map<string, VaultTransaction>();
    for (let i = 0; i < rows.length; i += 1000) {
      const created = await tx.transaction.createManyAndReturn({ data: rows.slice(i, i + 1000), skipDuplicates: true, select: SELECT });
      for (const row of created) stored.set(row.id, decode(vault, row));
    }
    return rows.map((row) => stored.get(row.id as string) ?? null);
  });
}

/** Inserts transactions in the given order (ids sort in that order) and returns their ids. */
export async function insertTransactions(db: Db, vault: VaultContext, inputs: NewTransaction[]): Promise<string[]> {
  return withUserWriteLock(db, vault.userId, async (tx) => {
    const rows = inputs.map((input) => rowData(vault, input));
    for (let i = 0; i < rows.length; i += 2000) await tx.transaction.createMany({ data: rows.slice(i, i + 2000) });
    return rows.map((row) => row.id as string);
  });
}

/** The account's transaction with this dedupe key, or null. */
export async function findByImportIdentity(db: Db, vault: VaultContext, accountId: string, dedupKey: string): Promise<VaultTransaction | null> {
  const row = await db.transaction.findUnique({
    where: { userId_accountId_importIdentity: { userId: vault.userId, accountId, importIdentity: importIdentityIndex(vault, dedupKey) } },
    select: SELECT
  });
  return row ? decode(vault, row) : null;
}

/**
 * The account's transactions with any of these dedupe keys, by dedupe key (one query per 5,000
 * keys on the import-identity blind index). A commit classifies a whole batch against it.
 */
export async function findByImportIdentities(db: Db, vault: VaultContext, accountId: string, dedupKeys: readonly string[]): Promise<Map<string, VaultTransaction>> {
  const found = new Map<string, VaultTransaction>();
  const unique = [...new Set(dedupKeys)];
  for (let i = 0; i < unique.length; i += 5000) {
    const rows = await db.transaction.findMany({
      where: { userId: vault.userId, accountId, importIdentity: { in: unique.slice(i, i + 5000).map((key) => importIdentityIndex(vault, key)) } },
      select: SELECT
    });
    for (const row of rows) {
      const transaction = decode(vault, row);
      found.set(transaction.dedupKey, transaction);
    }
  }
  return found;
}

/**
 * The user's whole ledger in ledger order: trade date, then id. One raw query (noticeably faster
 * than `findMany` for a whole ledger); same columns, same values. Rows that share a trade instant
 * keep the order they were made in, because row ids are monotonic by creation (`newRowId`), and
 * the id is bound to the row's ciphertext by the additional authenticated data. The plaintext
 * `createdAt`, which a database writer could swap between two rows, plays no part (review
 * finding 10).
 */
export async function listLedger(db: Db, vault: VaultContext): Promise<VaultTransaction[]> {
  const rows = await db.$queryRaw<StoredTransaction[]>(Prisma.sql`
    SELECT id, "userId", "accountId", "importBatchId", "rawPayloadId", source::text AS source, type::text AS type, "tradeDate",
      "importIdentity", "instrumentIndex", payload, "createdAt", "updatedAt"
    FROM "Transaction"
    WHERE "userId" = ${vault.userId}
    ORDER BY "tradeDate" ASC, id ASC`);
  const instrumentIndexes: IndexMemo = new Map();
  return rows.map((row) => decode(vault, row, instrumentIndexes));
}

/** A position in ledger order: the last row of the previous page. */
export type LedgerCursor = { tradeDate: Date; id: string };

/**
 * One page of the user's ledger in ledger order (trade date, then id), after `cursor`, for a
 * reader that must not hold the whole ledger at once (the streamed export). Paging through it
 * gives exactly `listLedger`'s rows in `listLedger`'s order. Pass the same `instrumentIndexes`
 * map to every page so each distinct instrument's index is recomputed once. The cursor's time
 * is compared as UTC text, so the result does not depend on the session's time zone.
 */
export async function pageLedger(db: Db, vault: VaultContext, cursor: LedgerCursor | null, take: number, instrumentIndexes: Map<string, string> = new Map()): Promise<VaultTransaction[]> {
  if (!Number.isInteger(take) || take < 1) throw new RangeError("A ledger page needs a positive whole size");
  const after = cursor
    ? Prisma.sql`AND ("tradeDate", id) > ((${cursor.tradeDate.toISOString()}::timestamptz AT TIME ZONE 'UTC'), ${cursor.id})`
    : Prisma.empty;
  const rows = await db.$queryRaw<StoredTransaction[]>(Prisma.sql`
    SELECT id, "userId", "accountId", "importBatchId", "rawPayloadId", source::text AS source, type::text AS type, "tradeDate",
      "importIdentity", "instrumentIndex", payload, "createdAt", "updatedAt"
    FROM "Transaction"
    WHERE "userId" = ${vault.userId} ${after}
    ORDER BY "tradeDate" ASC, id ASC
    LIMIT ${take}`);
  return rows.map((row) => decode(vault, row, instrumentIndexes));
}

/**
 * The newest of the user's transactions, optionally in one account and one instrument (the
 * instrument through its blind index): trade date, then id, both descending.
 */
export async function listNewestTransactions(
  db: Db,
  vault: VaultContext,
  options: { accountId?: string | null; instrumentId?: string | null; instrumentToken?: string | null; take: number }
): Promise<VaultTransaction[]> {
  // An instrument token is the instrument's blind index (src/lib/ledger/instrument-token.ts).
  const index = options.instrumentId ? instrumentIndex(vault, options.instrumentId) : options.instrumentToken ?? null;
  const rows = await db.transaction.findMany({
    where: {
      userId: vault.userId,
      ...(options.accountId ? { accountId: options.accountId } : {}),
      ...(index ? { instrumentIndex: index } : {})
    },
    select: SELECT,
    orderBy: [{ tradeDate: "desc" }, { id: "desc" }],
    take: options.take
  });
  return rows.map((row) => decode(vault, row));
}

/**
 * How many of these dedupe keys each of the user's accounts other than `exceptAccountId` already
 * holds (through the import-identity blind index; metadata only). The upload preview uses it to
 * say when a file's rows already sit in a different account, so choosing the wrong account never
 * doubles a ledger silently.
 */
export async function accountsHoldingIdentities(db: Db, vault: VaultContext, dedupKeys: readonly string[], exceptAccountId: string | null): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const indexes = [...new Set(dedupKeys)].map((key) => importIdentityIndex(vault, key));
  for (let i = 0; i < indexes.length; i += 5000) {
    const rows = await db.transaction.groupBy({
      by: ["accountId"],
      where: { userId: vault.userId, importIdentity: { in: indexes.slice(i, i + 5000) }, ...(exceptAccountId ? { accountId: { not: exceptAccountId } } : {}) },
      _count: { _all: true }
    });
    for (const row of rows) counts.set(row.accountId, (counts.get(row.accountId) ?? 0) + row._count._all);
  }
  return counts;
}

/** One of the user's transactions, or null when unknown or another user's. */
export async function getTransaction(db: Db, vault: VaultContext, id: string): Promise<VaultTransaction | null> {
  const row = await db.transaction.findFirst({ where: { id, userId: vault.userId }, select: SELECT });
  return row ? decode(vault, row) : null;
}

/** The user's transactions with these ids (another user's or an unknown id is left out), by id. */
export async function getTransactions(db: Db, vault: VaultContext, ids: readonly string[]): Promise<Map<string, VaultTransaction>> {
  if (ids.length === 0) return new Map();
  const rows = await db.transaction.findMany({ where: { id: { in: [...new Set(ids)] }, userId: vault.userId }, select: SELECT });
  return new Map(rows.map((row) => [row.id, decode(vault, row)]));
}

/** Whether the user has a transaction in the instrument (through its blind index). */
export async function hasInstrumentTransaction(db: Db, vault: VaultContext, instrumentId: string): Promise<boolean> {
  return (await db.transaction.findFirst({ where: { userId: vault.userId, instrumentIndex: instrumentIndex(vault, instrumentId) }, select: { id: true } })) !== null;
}

/**
 * The instrument behind one of the user's instrument tokens (its blind index), read from a
 * transaction that carries it, or null when no transaction of the user's does. The decoded row's
 * index is checked against the token, so a tampered index column cannot name another instrument.
 */
export async function instrumentIdForIndex(db: Db, vault: VaultContext, index: string): Promise<string | null> {
  const row = await db.transaction.findFirst({ where: { userId: vault.userId, instrumentIndex: index }, select: SELECT });
  if (!row) return null;
  const decoded = decode(vault, row);
  return decoded.instrumentId !== null && instrumentIndex(vault, decoded.instrumentId) === index ? decoded.instrumentId : null;
}

/**
 * Which of these instruments the user has a transaction in (one query on the blind index).
 * `exceptBatchIds` leaves those import batches' rows out: a commit asks what the ledger held before it.
 */
export async function instrumentsWithTransactions(db: Db, vault: VaultContext, instrumentIds: readonly string[], options: { exceptBatchIds?: readonly string[] } = {}): Promise<Set<string>> {
  const byIndex = new Map([...new Set(instrumentIds)].map((id) => [instrumentIndex(vault, id), id]));
  if (byIndex.size === 0) return new Set();
  const rows = await db.transaction.findMany({
    where: {
      userId: vault.userId,
      instrumentIndex: { in: [...byIndex.keys()] },
      ...(options.exceptBatchIds?.length ? { OR: [{ importBatchId: null }, { importBatchId: { notIn: [...options.exceptBatchIds] } }] } : {})
    },
    select: { instrumentIndex: true },
    distinct: ["instrumentIndex"]
  });
  return new Set(rows.map((row) => byIndex.get(row.instrumentIndex as string) as string));
}

/**
 * The instruments of the user's ledger: one transaction per distinct instrument blind index is
 * decrypted (its index is checked against its instrument, as every read does), so a ledger of many
 * rows and few instruments costs one decryption per instrument, not per row.
 */
export async function ledgerInstrumentIds(db: Db, vault: VaultContext): Promise<string[]> {
  const rows = await db.$queryRaw<StoredTransaction[]>(Prisma.sql`
    SELECT DISTINCT ON ("instrumentIndex") id, "userId", "accountId", "importBatchId", "rawPayloadId", source::text AS source, type::text AS type,
      "tradeDate", "importIdentity", "instrumentIndex", payload, "createdAt", "updatedAt"
    FROM "Transaction"
    WHERE "userId" = ${vault.userId} AND "instrumentIndex" IS NOT NULL
    ORDER BY "instrumentIndex", id`);
  const ids = new Set<string>();
  for (const row of rows) {
    const decoded = decode(vault, row);
    if (decoded.instrumentId !== null) ids.add(decoded.instrumentId);
  }
  return [...ids].sort();
}

/** Each account's first trade date (metadata). */
export async function firstTradeDates(db: Db, vault: VaultContext): Promise<Map<string, Date | null>> {
  const rows = await db.transaction.groupBy({ by: ["accountId"], where: { userId: vault.userId }, _min: { tradeDate: true } });
  return new Map(rows.map((row) => [row.accountId, row._min.tradeDate]));
}

/** How many of the user's transactions there are, optionally in one batch (metadata). */
export async function countTransactions(db: Db, owner: { userId: string }, where: { importBatchId?: string } = {}): Promise<number> {
  return db.transaction.count({ where: { userId: owner.userId, ...where } });
}

/** Ids of the batch's transactions (metadata). */
export async function transactionIdsOfBatch(db: Db, vault: VaultContext, importBatchId: string): Promise<string[]> {
  const rows = await db.transaction.findMany({ where: { userId: vault.userId, importBatchId }, select: { id: true } });
  return rows.map((row) => row.id);
}

/** Deletes the batch's transactions (a rollback); the import rows' links clear through the foreign key. */
export async function deleteTransactionsOfBatch(db: Db, vault: VaultContext, importBatchId: string): Promise<number> {
  return withUserWriteLock(db, vault.userId, async (tx) => {
    return (await tx.transaction.deleteMany({ where: { userId: vault.userId, importBatchId } })).count;
  });
}

/** Count and newest `updatedAt` of the user's transactions, for the valuation fingerprint (metadata only). */
export async function transactionAggregates(db: Db, owner: { userId: string }): Promise<string> {
  const rows = await db.$queryRaw<Array<{ value: string }>>(Prisma.sql`
    SELECT count(*)::text || ':' || coalesce(extract(epoch FROM max("updatedAt"))::text, '') AS value
    FROM "Transaction" WHERE "userId" = ${owner.userId}`);
  return rows[0].value;
}
