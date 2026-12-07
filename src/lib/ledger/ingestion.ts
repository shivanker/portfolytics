import { lockUserForWrite } from "@/lib/security/move-lock";
import type { PrismaClient } from "@prisma/client";
import {
  ImportRowDisposition,
  ImportBatchStatus,
  Prisma,
  RawPayloadKind,
  ReplayStatus,
  TransactionSource
} from "@prisma/client";
import { D } from "@/lib/decimal";
import { computeDedupKey } from "@/lib/ledger/dedup";
import { ledgerAccountKey, resolveAccount } from "@/lib/ledger/accounts";
import type { VaultContext } from "@/lib/vault/context";
import { findAccountByKey } from "@/lib/vault/repos/accounts";
import { claimRawPayload, deleteRawPayloadIfUnreferenced, getRawPayload, getRawPayloadForClaim, listCommittedBatchPayloads } from "@/lib/vault/repos/raw-payloads";
import {
  countConfirmingDuplicates,
  storingRowOfTransaction,
  createImportBatch,
  deleteStagedImportBatch,
  getImportBatch,
  getImportBatchWithRows,
  markImportCommitted,
  markImportRolledBack,
  updateImportRows,
  type ImportRowUpdate
} from "@/lib/vault/repos/import-batches";
import { asJson } from "@/lib/vault/repos/json";
import {
  deleteTransactionsOfBatch,
  findByImportIdentities,
  findByImportIdentity,
  insertTransactionsIfNew,
  type NewTransaction,
  transactionIdsOfBatch,
  type VaultTransaction
} from "@/lib/vault/repos/transactions";
import { addNeeds, emptyNeeds, recordMarketDataNeeds } from "@/lib/market-data/needs";
import {
  assertIdentityStillResolves,
  findInstrumentByIdentity,
  isRetryableInstrumentResolutionError,
  noteTentativeTickers,
  noteTickersNotHeldBy,
  resolveInstrument,
  type InstrumentLookupOptions,
  type OwnInstruments,
} from "@/lib/ledger/instruments";
import { ownInstruments } from "@/lib/ledger/own-instruments";
import type { CanonicalTransaction, ClassifiedTransaction, IngestionCounts } from "@/lib/ledger/types";
import { UNFINISHED_UPLOAD_MINUTES } from "@/lib/import/limits";
import { recheckStatementPreview } from "@/lib/import/statement-commit";
import { readStatementSummary } from "@/lib/import/statement-summary";
import { commitStagedEvidence, rollbackStatementEvidence } from "@/lib/ledger/statement-evidence";
import type { JsonValue } from "@/lib/vault/repos/json";

type DbClient = PrismaClient | Prisma.TransactionClient;

function dateKey(value: Date | undefined | null) {
  return value ? value.toISOString() : "";
}

function nullableDecimalKey(value: unknown) {
  if (value === null || value === undefined || value === "") return "";
  return D(value as never).toString();
}

/** A price currency as compared: empty when it is the row's own currency (or absent). */
function priceCurrencyKey(priceCurrency: string | null | undefined, currency: string) {
  return priceCurrency && priceCurrency !== currency ? priceCurrency : "";
}

function compareEconomicFields(
  existing: VaultTransaction,
  tx: CanonicalTransaction,
): string[] {
  return economicDifferences(existing, tx).map((difference) => difference.field);
}

/**
 * The economic fields on which a staged row differs from the ledger row with its identity,
 * with both values as text (decimals exact, dates ISO), for the reviewer of a conflict.
 */
export type EconomicFields = Pick<VaultTransaction, "type" | "tradeDate" | "settleDate" | "currency"> & {
  priceCurrency?: string | null;
  quantity: unknown;
  price: unknown;
  amount: unknown;
  fees: unknown;
  taxes: unknown;
  fxRate: unknown;
};

export function economicDifferences(
  existing: EconomicFields,
  tx: CanonicalTransaction,
): Array<{ field: string; ledger: string; file: string }> {
  const conflicts: Array<{ field: string; ledger: string; file: string }> = [];
  const checks: Array<[string, string, string]> = [
    ["type", existing.type, tx.type],
    ["tradeDate", dateKey(existing.tradeDate), dateKey(tx.tradeDate)],
    ["settleDate", dateKey(existing.settleDate), dateKey(tx.settleDate)],
    ["currency", existing.currency, tx.currency],
    ["quantity", nullableDecimalKey(existing.quantity), nullableDecimalKey(tx.quantity)],
    ["price", nullableDecimalKey(existing.price), nullableDecimalKey(tx.price)],
    ["priceCurrency", priceCurrencyKey(existing.priceCurrency, existing.currency), priceCurrencyKey(tx.priceCurrency, tx.currency)],
    ["amount", nullableDecimalKey(existing.amount), nullableDecimalKey(tx.amount)],
    ["fees", nullableDecimalKey(existing.fees), nullableDecimalKey(tx.fees ?? 0)],
    ["taxes", nullableDecimalKey(existing.taxes), nullableDecimalKey(tx.taxes ?? 0)],
    ["fxRate", nullableDecimalKey(existing.fxRate), nullableDecimalKey(tx.fxRate)]
  ];

  for (const [field, left, right] of checks) {
    if (left !== right) conflicts.push({ field, ledger: left, file: right });
  }
  return conflicts;
}

/**
 * Whether a row of this type says what currency its instrument's line trades in. Only a trade
 * does: its price is quoted in that currency. What a dividend, a tax, or a transfer row states is
 * the currency paid or valued in, which need not be the line's.
 */
function establishesLine(tx: Pick<CanonicalTransaction, "type">): boolean {
  return tx.type === "BUY" || tx.type === "SELL";
}

/**
 * How a row's instrument is looked up in the catalogue: by the user's own ledger for ties, and by
 * what the row can say about its line. A row that states no line is also taken to be of a line
 * the commit's own trades name (`commitLines`); a trade's tie is never settled by another row of
 * its commit.
 */
export function lookupOptions(own: OwnInstruments, tx: Pick<CanonicalTransaction, "type">, commitLines?: ReadonlySet<string>): InstrumentLookupOptions {
  return establishesLine(tx) ? { own } : { own, lineCurrency: null, ...(commitLines ? { commitLines } : {}) };
}

/** The memo key of a row's instrument: its identity and whether the row establishes the line's currency (the two are looked up differently). */
function instrumentMemoKeyOf(tx: CanonicalTransaction): string {
  return tx.instrument ? `${establishesLine(tx) ? "trade" : "other"}:${JSON.stringify(tx.instrument)}` : "none";
}

async function compareInstrumentIdentity(
  prisma: DbClient,
  vault: VaultContext,
  existing: VaultTransaction,
  tx: CanonicalTransaction,
  memo?: CommitMemo,
) {
  if (!tx.instrument) {
    return existing.instrumentId === null ? [] : ["instrumentId"];
  }

  const key = instrumentMemoKeyOf(tx);
  let lookup = memo?.lookups.get(key);
  if (!lookup) {
    lookup = await findInstrumentByIdentity(prisma, tx.instrument, lookupOptions(memo?.own ?? ownInstruments(prisma, vault), tx, memo?.commitLines));
    memo?.lookups.set(key, lookup);
  }
  // A ticker named alone that names several instruments cannot say which the row is, but the
  // stored row with this row's import identity can: it is one of them, so this is that row again.
  // Only an instrument every ticker of the row names: two tickers that name no instrument in
  // common are a changed identity, not this row again.
  if (lookup.status === "AMBIGUOUS" && lookup.sharedTicker && existing.instrumentId !== null && lookup.compatibleIds?.includes(existing.instrumentId)) {
    return [];
  }
  if (lookup.status === "RESOLVED" && lookup.instrumentId === existing.instrumentId) {
    // The row is in the ledger already, on an instrument that does not hold a ticker the row
    // gives with its identifier: a later row of this commit that names the ticker alone must not
    // go elsewhere (the commit's last check).
    noteTentativeTickers(tx.instrument, lookup, memo?.tentativeTickers);
    return [];
  }
  // The catalogue would not put this row on the stored row's instrument today. That is a changed
  // row only if the file changed: when it names its instrument exactly as the row that was stored
  // did, the catalogue's answer is what moved (the user holds another line by now, a ticker was
  // attached or became shared), and the stored row is this row again, where it was stored.
  if (existing.instrumentId === null || !(await statesStoredInstrument(prisma, vault, existing, tx.instrument, memo))) return ["instrumentId"];
  await noteTickersNotHeldBy(prisma, tx.instrument, existing.instrumentId, memo?.tentativeTickers);
  return [];
}

/** An instrument identity as a file stated it, in one spelling: keys in order, aliases in order, nothing empty. */
function statedInstrumentKey(instrument: unknown): string {
  const order = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(order).map((item) => JSON.stringify(item)).sort();
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .filter(([, item]) => item !== undefined && item !== null && !(Array.isArray(item) && item.length === 0))
          .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
          .map(([key, item]) => [key, order(item)])
      );
    }
    return value;
  };
  return JSON.stringify(order(instrument ?? null));
}

/** Whether the import row that stored `existing` named its instrument exactly as `instrument` does. */
async function statesStoredInstrument(prisma: DbClient, vault: VaultContext, existing: VaultTransaction, instrument: NonNullable<CanonicalTransaction["instrument"]>, memo?: CommitMemo): Promise<boolean> {
  let stated = memo?.statedInstruments.get(existing.id);
  if (stated === undefined) {
    const row = await storingRowOfTransaction(prisma, vault, existing.id);
    stated = row ? statedInstrumentKey((row.canonical as { instrument?: unknown } | null)?.instrument) : null;
    memo?.statedInstruments.set(existing.id, stated);
  }
  return stated !== null && stated === statedInstrumentKey(instrument);
}

/**
 * Lookups a preview or a commit repeats for every row, remembered for that one call (for a
 * commit, the length of its serializable transaction, where their answers cannot change
 * underneath it): the ledger account by key, the account's transactions by import identity
 * (fetched once per account, then kept current as the commit inserts), an imported account's
 * resolution, and instrument lookups and resolutions. Never shared between calls or requests.
 */
type CommitMemo = {
  accounts: Map<string, Awaited<ReturnType<typeof findAccountByKey>>>;
  /** Per account id: dedupe key → stored transaction, for the dedupe keys of this batch. */
  identities: Map<string, Map<string, VaultTransaction>>;
  resolvedAccounts: Map<string, Awaited<ReturnType<typeof resolveAccount>>>;
  instruments: Map<string, Awaited<ReturnType<typeof resolveInstrument>>>;
  lookups: Map<string, Awaited<ReturnType<typeof findInstrumentByIdentity>>>;
  /** Which instruments the user's ledger already holds, for the catalogue's ties (`ownInstruments`); a commit leaves its own batches out. */
  own: OwnInstruments;
  /** Per stored transaction: how the import row that stored it named its instrument (`statesStoredInstrument`); null when no row did. */
  statedInstruments: Map<string, string | null>;
  /** A commit's `CommitGroup.tradedLines` and `tentativeTickers`; absent in a preview. */
  commitLines?: ReadonlySet<string>;
  tentativeTickers?: Map<string, string>;
};

/**
 * What the batches committed in one transaction share: the user's holdings before any of them
 * (`own`), the instruments their rows resolved (resolved once, and looked at again when all is
 * written: `recheckResolutions`), and the tickers that became shared inside the commit.
 */
export type CommitGroup = {
  batchIds: readonly string[];
  own: OwnInstruments;
  instruments: CommitMemo["instruments"];
  /**
   * Every identity the commit resolved to an instrument, by memo key, with how it was looked up:
   * for a ledger row (`row`) or for a position of the statement's evidence.
   */
  resolved: Map<string, { identity: NonNullable<CanonicalTransaction["instrument"]>; options: InstrumentLookupOptions; instrumentId: string; row: boolean }>;
  /** Tickers the commit stored a row past without attaching them (`InstrumentLookupOptions.tentativeTickers`). */
  tentativeTickers: Map<string, string>;
  /** The import identities (account and dedupe key) already seen by the pass that resolves traded lines, across the commit's batches. */
  seen: Set<string>;
  /** The instruments that pass resolved: the lines this commit's new trades name by ISIN (`InstrumentLookupOptions.commitLines`). */
  tradedLines: Set<string>;
  /** The caller may not add an instrument to the catalogue (`CommitOptions.noNewInstruments`). */
  noNewInstruments: boolean;
};

function newCommitGroup(tx: Prisma.TransactionClient, vault: VaultContext, batchIds: readonly string[], options: Pick<CommitOptions, "noNewInstruments">): CommitGroup {
  return {
    batchIds,
    own: ownInstruments(tx, vault, { exceptBatchIds: batchIds }),
    instruments: new Map(),
    resolved: new Map(),
    tentativeTickers: new Map(),
    seen: new Set(),
    tradedLines: new Set(),
    noNewInstruments: options.noNewInstruments === true
  };
}

function newCommitMemo(prisma: DbClient, vault: VaultContext, group?: CommitGroup): CommitMemo {
  return {
    accounts: new Map(),
    identities: new Map(),
    resolvedAccounts: new Map(),
    instruments: group?.instruments ?? new Map(),
    lookups: new Map(),
    statedInstruments: new Map(),
    own: group?.own ?? ownInstruments(prisma, vault),
    ...(group ? { commitLines: group.tradedLines, tentativeTickers: group.tentativeTickers } : {})
  };
}

/** Resolves a row's instrument once per commit, creating it in the catalogue when it is new, and remembers it for the last check. */
async function resolveRowInstrument(tx: Prisma.TransactionClient, row: CanonicalTransaction, memo: CommitMemo, group: CommitGroup) {
  const key = instrumentMemoKeyOf(row);
  let instrument = memo.instruments.get(key);
  if (instrument === undefined) {
    const options: InstrumentLookupOptions = {
      ...lookupOptions(group.own, row, group.tradedLines),
      tentativeTickers: group.tentativeTickers,
      ...(group.noNewInstruments ? { create: false as const } : {})
    };
    instrument = await resolveInstrument(tx, row.instrument, options);
    memo.instruments.set(key, instrument);
    if (row.instrument && instrument) group.resolved.set(key, { identity: row.instrument, options, instrumentId: instrument.id, row: true });
    // Resolution can create the instrument, attach aliases, or state a line's currency: every later lookup sees it.
    memo.lookups.clear();
  }
  return instrument;
}

/**
 * Before any row of the commit is stored: the instruments its trades name by ISIN are resolved
 * first, in row order. A trade says which line of a security it is (its price currency); a
 * dividend or a transfer of the same security does not, and one that comes earlier in the file
 * would otherwise be matched before its own line is in the catalogue.
 */
async function resolveTradedLines(tx: Prisma.TransactionClient, vault: VaultContext, importBatchId: string, group: CommitGroup) {
  const batch = await getImportBatchWithRows(tx, vault, importBatchId);
  if (!batch || batch.status !== ImportBatchStatus.STAGED) return;
  const memo = newCommitMemo(tx, vault, group);
  const rows = [...batch.rows]
    .sort((a, b) => a.rowNumber - b.rowNumber)
    .filter((row) => row.disposition !== ImportRowDisposition.INVALID)
    .map((row) => reviveCanonical(row.canonical));
  // Every row's import identity is noted even when this file has no such trade: a later file of
  // the commit may repeat one of its rows.
  if (rows.some((canonical) => canonical.instrument?.isin && establishesLine(canonical))) await prefetchIdentities(tx, vault, memo, rows);
  // Only a row the commit will store: one the ledger already has, or that repeats the import
  // identity of an earlier row of the commit (any row, in any of its files), is never resolved
  // by the commit either, so it must not reach the catalogue from here.
  for (const canonical of rows) {
    const { errors, dedupKey } = validateCanonical(canonical);
    if (errors.length || !dedupKey) continue;
    const identity = `${ledgerAccountKey(canonical.account)}|${dedupKey}`;
    const repeat = group.seen.has(identity);
    group.seen.add(identity);
    if (repeat || !canonical.instrument?.isin || !establishesLine(canonical)) continue;
    const classified = await classifyCanonicalTransaction(tx, vault, canonical, memo);
    if (classified.disposition !== "NEW") continue;
    const line = await resolveRowInstrument(tx, canonical, memo, group);
    if (line) group.tradedLines.add(line.id);
  }
}

/**
 * The commit's last step: every identity it resolved is looked up once more against the catalogue
 * as the commit leaves it (`assertIdentityStillResolves`). Throwing rolls back everything.
 */
async function recheckResolutions(tx: Prisma.TransactionClient, group: CommitGroup) {
  // The instruments the commit stored ledger rows on: with what the ledger held before, what it holds after.
  const stored = new Set([...group.resolved.values()].filter((entry) => entry.row).map((entry) => entry.instrumentId));
  for (const { identity, options, instrumentId } of group.resolved.values()) {
    await assertIdentityStillResolves(tx, identity, { instrumentId, stored, tentativeTickers: group.tentativeTickers }, { own: options.own, lineCurrency: options.lineCurrency, commitLines: options.commitLines });
  }
}

async function memoAccountByKey(prisma: DbClient, vault: VaultContext, key: string, memo?: CommitMemo) {
  if (!memo) return findAccountByKey(prisma, vault, key);
  if (!memo.accounts.has(key)) memo.accounts.set(key, await findAccountByKey(prisma, vault, key));
  return memo.accounts.get(key)!;
}

/** The structural checks and the dedupe key of a canonical row. */
function validateCanonical(tx: CanonicalTransaction): { errors: string[]; dedupKey?: string } {
  const errors: string[] = [];
  if (!tx.account?.durableKey) errors.push("Missing account durable key");
  if (!tx.account?.institutionSlug) errors.push("Missing institution");
  if (!tx.tradeDate || Number.isNaN(tx.tradeDate.getTime())) errors.push("Invalid trade date");
  if (!tx.currency) errors.push("Missing currency");
  if (tx.amount === undefined || tx.amount === null) errors.push("Missing amount");

  let dedupKey: string | undefined;
  try {
    dedupKey = computeDedupKey(tx);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : "Could not compute dedupe key");
  }
  return { errors, dedupKey };
}

/**
 * Fetches, once per account, the account's transactions with any of `dedupKeys` into the memo,
 * so classifying many rows of one batch costs one query per account instead of one per row.
 */
async function prefetchIdentities(prisma: DbClient, vault: VaultContext, memo: CommitMemo, rows: CanonicalTransaction[]) {
  const keysByAccount = new Map<string, Set<string>>();
  for (const tx of rows) {
    const { errors, dedupKey } = validateCanonical(tx);
    if (errors.length || !dedupKey) continue;
    const key = ledgerAccountKey(tx.account);
    const set = keysByAccount.get(key) ?? new Set<string>();
    set.add(dedupKey);
    keysByAccount.set(key, set);
  }
  for (const [key, dedupKeys] of keysByAccount) {
    const account = await memoAccountByKey(prisma, vault, key, memo);
    if (!account || memo.identities.has(account.id)) continue;
    memo.identities.set(account.id, await findByImportIdentities(prisma, vault, account.id, [...dedupKeys]));
  }
}

/** The stored transaction with this identity in the account: from the memo when it was prefetched. */
async function storedByIdentity(prisma: DbClient, vault: VaultContext, accountId: string, dedupKey: string, memo?: CommitMemo) {
  const known = memo?.identities.get(accountId);
  if (known) return known.get(dedupKey) ?? null;
  return findByImportIdentity(prisma, vault, accountId, dedupKey);
}

export async function classifyCanonicalTransaction(
  prisma: DbClient,
  vault: VaultContext,
  tx: CanonicalTransaction,
  memo?: CommitMemo
): Promise<ClassifiedTransaction> {
  const { errors, dedupKey } = validateCanonical(tx);
  if (errors.length || !dedupKey) {
    return { disposition: "INVALID", transaction: tx, dedupKey, errors };
  }

  const account = await memoAccountByKey(prisma, vault, ledgerAccountKey(tx.account), memo);

  if (!account) {
    return { disposition: "NEW", transaction: tx, dedupKey };
  }

  const existing = await storedByIdentity(prisma, vault, account.id, dedupKey, memo);

  if (!existing) return { disposition: "NEW", transaction: tx, dedupKey };

  const conflicts = [
    ...compareEconomicFields(existing, tx),
    ...(await compareInstrumentIdentity(prisma, vault, existing, tx, memo)),
  ];
  if (conflicts.length) {
    return {
      disposition: "CONFLICT",
      transaction: tx,
      dedupKey,
      transactionId: existing.id,
      conflicts
    };
  }

  return {
    disposition: "DUPLICATE",
    transaction: tx,
    dedupKey,
    transactionId: existing.id
  };
}

/**
 * A row whose identity repeats an earlier NEW row of the same batch is classified against that
 * row, as the commit will once the earlier row is inserted: DUPLICATE when nothing economic
 * differs, otherwise CONFLICT with the differing fields. Neither names a ledger row (there is
 * none yet). So a preview never promises a row the commit will refuse (review 2, finding 4).
 */
async function classifyWithinBatch(prisma: DbClient, classified: ClassifiedTransaction[], memo: CommitMemo) {
  const firstNew = new Map<string, CanonicalTransaction>();
  for (const [index, row] of classified.entries()) {
    if (row.disposition !== "NEW") continue;
    const key = `${ledgerAccountKey(row.transaction.account)}|${row.dedupKey}`;
    const earlier = firstNew.get(key);
    if (!earlier) {
      firstNew.set(key, row.transaction);
      continue;
    }
    const conflicts = economicDifferences(storedView(earlier), row.transaction).map((difference) => difference.field);
    if (!(await sameInstrument(prisma, earlier, row.transaction, memo))) conflicts.push("instrumentId");
    classified[index] = conflicts.length
      ? { disposition: "CONFLICT", transaction: row.transaction, dedupKey: row.dedupKey, transactionId: null, conflicts }
      : { disposition: "DUPLICATE", transaction: row.transaction, dedupKey: row.dedupKey, transactionId: null };
  }
}

/** The economic fields a canonical row would have once stored (fees and taxes default to zero). */
function storedView(tx: CanonicalTransaction): EconomicFields {
  return {
    type: tx.type,
    tradeDate: tx.tradeDate,
    settleDate: tx.settleDate ?? null,
    currency: tx.currency,
    quantity: tx.quantity ?? null,
    price: tx.price ?? null,
    priceCurrency: tx.priceCurrency ?? null,
    amount: tx.amount,
    fees: tx.fees ?? 0,
    taxes: tx.taxes ?? 0,
    fxRate: tx.fxRate ?? null
  };
}

/** Whether two rows of one batch name the same instrument: the same identity, or two identities that resolve to one instrument. */
async function sameInstrument(prisma: DbClient, a: CanonicalTransaction, b: CanonicalTransaction, memo: CommitMemo): Promise<boolean> {
  if (!a.instrument || !b.instrument) return !a.instrument && !b.instrument;
  if (JSON.stringify(a.instrument) === JSON.stringify(b.instrument)) return true;
  const lookup = async (row: CanonicalTransaction) => {
    const key = instrumentMemoKeyOf(row);
    let found = memo.lookups.get(key);
    if (!found) {
      found = await findInstrumentByIdentity(prisma, row.instrument!, lookupOptions(memo.own, row));
      memo.lookups.set(key, found);
    }
    return found;
  };
  const [left, right] = [await lookup(a), await lookup(b)];
  return left.status === "RESOLVED" && right.status === "RESOLVED" && left.instrumentId === right.instrumentId;
}

/**
 * Classifies rows as a preview of one batch made of them would, and as its commit would at this
 * moment: against the ledger (one identity lookup per account), and a row that repeats an earlier
 * row of the same list against that row. Reads only.
 */
export async function classifyTransactions(prisma: DbClient, vault: VaultContext, transactions: CanonicalTransaction[]): Promise<ClassifiedTransaction[]> {
  const memo = newCommitMemo(prisma, vault);
  await prefetchIdentities(prisma, vault, memo, transactions);
  const classified: ClassifiedTransaction[] = [];
  for (const tx of transactions) classified.push(await classifyCanonicalTransaction(prisma, vault, tx, memo));
  await classifyWithinBatch(prisma, classified, memo);
  return classified;
}

/**
 * The raw payload kind each transaction source must be backed by. A future live connection
 * adds its own source here (backed by `API_JSON`); nothing below assumes a file upload.
 */
export const SOURCE_PAYLOAD_KIND: Record<TransactionSource, RawPayloadKind> = {
  [TransactionSource.CSV]: RawPayloadKind.CSV_TEXT,
  [TransactionSource.MANUAL]: RawPayloadKind.MANUAL_JSON
};

export async function createImportPreview(params: {
  prisma: PrismaClient;
  vault: VaultContext;
  filename?: string;
  rawPayloadId: string;
  provider: string;
  source: TransactionSource;
  transactions: CanonicalTransaction[];
  /** An uploaded statement's summary (src/lib/import/statement-summary.ts), sealed with the batch. */
  statement?: JsonValue;
  /** Rows of the file held out by its parser (recorded, with reasons, in `statement`). */
  heldOutCount?: number;
}) {
  const { prisma, vault, filename, rawPayloadId, provider, source, transactions, statement, heldOutCount } = params;
  const userId = vault.userId;

  const rawPayload = await getRawPayloadForClaim(prisma, vault, rawPayloadId);
  if (!rawPayload) {
    throw Object.assign(new Error("Raw payload not found"), { status: 404 });
  }
  if (rawPayload.importBatchId) {
    throw Object.assign(new Error("Raw payload is already attached to an import batch"), {
      status: 409
    });
  }
  if (rawPayload.replayStatus !== ReplayStatus.PENDING) {
    throw Object.assign(new Error("Raw payload has already been processed"), { status: 409 });
  }
  if (rawPayload.provider !== provider) {
    throw Object.assign(new Error("Raw payload provider does not match the import"), {
      status: 400
    });
  }
  const expectedKind = SOURCE_PAYLOAD_KIND[source];
  if (rawPayload.kind !== expectedKind) {
    throw Object.assign(new Error("Raw payload kind does not match the import source"), {
      status: 400
    });
  }
  if (filename && rawPayload.sourceRef && filename !== rawPayload.sourceRef) {
    throw Object.assign(new Error("Import filename does not match the raw payload"), {
      status: 400
    });
  }
  if (transactions.some((transaction) => transaction.source !== source)) {
    throw Object.assign(new Error("Transaction source does not match the import batch"), {
      status: 400
    });
  }
  const classified = await classifyTransactions(prisma, vault, transactions);

  const counts = countClassified(classified);

  const batch = await prisma
    .$transaction(async (tx) => {
      await lockUserForWrite(tx, vault.userId);
      if (!(await claimRawPayload(tx, vault, rawPayloadId))) {
        throw Object.assign(new Error("Raw payload has already been processed"), { status: 409 });
      }

      return createImportBatch(tx, vault, {
        rawPayloadId,
        filename: filename ?? rawPayload.sourceRef,
        source,
        statement,
        counts: {
          rowCount: classified.length,
          insertedCount: counts.inserted,
          duplicateCount: counts.duplicate,
          conflictCount: counts.conflict,
          errorCount: counts.error,
          heldOutCount: heldOutCount ?? 0
        },
        rows: classified.map((row, index) => ({
          rowNumber: index + 1,
          disposition: row.disposition as ImportRowDisposition,
          canonical: asJson(canonicalToJson(row.transaction)),
          errors:
            row.disposition === "INVALID"
              ? asJson(row.errors)
              : row.disposition === "CONFLICT"
                ? asJson(row.conflicts)
                : null,
          dedupKey: "dedupKey" in row && row.dedupKey !== undefined ? row.dedupKey : null,
          transactionId:
            row.disposition === "DUPLICATE" || row.disposition === "CONFLICT"
              ? row.transactionId
              : null
        }))
      });
    }, { maxWait: LEDGER_TRANSACTION_LIMITS.maxWaitMs, timeout: LEDGER_TRANSACTION_LIMITS.timeoutMs })
    .catch((error: unknown) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw Object.assign(new Error("Raw payload is already attached to an import batch"), {
          status: 409
        });
      }
      throw error;
    });

  return batch;
}

function requireAmount(tx: CanonicalTransaction) {
  // Classification stages amount-less rows INVALID, so a NEW row always has one.
  if (tx.amount === null || tx.amount === undefined) {
    throw Object.assign(new Error("Cannot commit a transaction without an amount"), {
      status: 409
    });
  }
  return tx.amount;
}

function decimalLikeToJson(value: unknown) {
  if (value === undefined || value === null || value === "") return undefined;
  return D(value as never).toString();
}

function canonicalToJson(tx: CanonicalTransaction) {
  return {
    ...tx,
    tradeDate: tx.tradeDate.toISOString(),
    settleDate: tx.settleDate?.toISOString(),
    quantity: decimalLikeToJson(tx.quantity),
    price: decimalLikeToJson(tx.price),
    amount: decimalLikeToJson(tx.amount),
    fees: decimalLikeToJson(tx.fees ?? 0),
    taxes: decimalLikeToJson(tx.taxes ?? 0),
    fxRate: decimalLikeToJson(tx.fxRate)
  };
}

function countClassified(classified: ClassifiedTransaction[]): IngestionCounts {
  return classified.reduce(
    (counts, row) => {
      if (row.disposition === "NEW") counts.inserted += 1;
      if (row.disposition === "DUPLICATE") counts.duplicate += 1;
      if (row.disposition === "CONFLICT") counts.conflict += 1;
      if (row.disposition === "INVALID") counts.error += 1;
      return counts;
    },
    { inserted: 0, skipped: 0, duplicate: 0, conflict: 0, error: 0 }
  );
}

function reviveCanonical(input: unknown): CanonicalTransaction {
  const tx = input as CanonicalTransaction;
  return {
    ...tx,
    tradeDate: new Date(tx.tradeDate),
    settleDate: tx.settleDate ? new Date(tx.settleDate) : undefined
  };
}

/**
 * The ledger transactions' limits: the staging transaction of a preview, and each attempt of
 * the serializable commit, rollback, and discard (retried on a serialization failure). A request
 * that runs one of them can take up to `attempts × (maxWaitMs + timeoutMs)` in them; the routes'
 * platform durations are set above that (docs/DEPLOYMENT.md "Function durations").
 */
export const LEDGER_TRANSACTION_LIMITS = { attempts: 4, maxWaitMs: 5_000, timeoutMs: 30_000 } as const;
const serializableAttempts = LEDGER_TRANSACTION_LIMITS.attempts;
/** NEW rows inserted per statement at commit. */
const INSERT_CHUNK = 1000;

/**
 * A serializable transaction that lost to a concurrent one. A typed query reports it as P2034; a
 * raw statement reports P2010 with the database's own code (40001) in `meta.code`.
 */
export function isSerializationFailure(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code === "P2034") return true;
  return error.code === "P2010" && (error.meta as { code?: unknown } | undefined)?.code === "40001";
}

export async function withSerializableRetry<T>(
  prisma: PrismaClient,
  owner: { userId: string },
  operation: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  // The user's row lock is each attempt's first statement (src/lib/security/move-lock.ts): an
  // attempt whose snapshot predates a move fails it with a serialization error and retries into
  // `UserMoved`, which is not retried.
  const locked = async (tx: Prisma.TransactionClient) => {
    await lockUserForWrite(tx, owner.userId);
    return operation(tx);
  };
  for (let attempt = 1; attempt <= serializableAttempts; attempt += 1) {
    try {
      return await prisma.$transaction(locked, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: LEDGER_TRANSACTION_LIMITS.maxWaitMs,
        timeout: LEDGER_TRANSACTION_LIMITS.timeoutMs,
      });
    } catch (error) {
      const retryable =
        isSerializationFailure(error) || isRetryableInstrumentResolutionError(error);
      if (!retryable) throw error;
      if (attempt === serializableAttempts) {
        throw Object.assign(
          new Error("Ledger changed while the import was committing; retry the commit"),
          { status: 409 },
        );
      }
    }
  }

  throw new Error("Serializable transaction retry loop exited unexpectedly");
}

/**
 * What a caller that decided from its own reading of the ledger requires of every row at commit,
 * where the rows are classified again inside the serializable transaction:
 *
 * - `ALL_NEW`: every row is inserted; none is already in the ledger.
 * - `NEW_OR_DUPLICATE`: every row is inserted or is an exact duplicate of a stored row, so once
 *   committed the ledger holds every row of the batch exactly as staged.
 *
 * A row classified otherwise (a conflict, an invalid row, or for `ALL_NEW` a duplicate) refuses
 * the commit with `CommitRefused`, and the transaction rolls back: nothing is written and the
 * batch stays staged.
 */
export type CommitExpectation = "ALL_NEW" | "NEW_OR_DUPLICATE";

export type CommitOptions = {
  /**
   * The user has seen which of the statement's own figures its rows do not reproduce and commits
   * anyway. Without it, a batch whose statement fails its self-check is refused.
   */
  acceptSelfCheckFailure?: boolean;
  /** Without it, every row is committed as it classifies at commit (the Imports page's commit). */
  expect?: CommitExpectation;
  /**
   * The caller checked that every instrument its rows name is in the catalogue and may not add
   * one: a row whose instrument would have to be created refuses the commit (a correction file
   * without leave to add instruments).
   */
  noNewInstruments?: boolean;
};

/**
 * A strict commit refused: a row did not classify at commit as the caller expected, or a check
 * the caller runs inside the transaction found a problem. Nothing was written. `problems` name
 * rows by number, disposition, and differing field names only, never their values.
 */
export class CommitRefused extends Error {
  readonly status = 409;
  readonly code = "COMMIT_REFUSED";
  constructor(readonly problems: string[]) {
    super(`The commit was refused and nothing was written: ${problems.length} ${problems.length === 1 ? "problem" : "problems"} (${problems.slice(0, 3).join("; ")}${problems.length > 3 ? "; ..." : ""})`);
    this.name = "CommitRefused";
  }
}

export type CommittedBatch = NonNullable<Awaited<ReturnType<typeof getImportBatchWithRows>>>;

function expectationProblem(expect: CommitExpectation | undefined, rowNumber: number, disposition: ImportRowDisposition | ClassifiedTransaction["disposition"], fields?: string[]): string | null {
  if (!expect || disposition === "NEW") return null;
  if (disposition === "DUPLICATE" && expect === "NEW_OR_DUPLICATE") return null;
  const detail = disposition === "CONFLICT" && fields?.length ? ` (${fields.join(", ")})` : "";
  return `row ${rowNumber} is ${disposition}${detail} at commit, where ${expect === "ALL_NEW" ? "every row must be new" : "every row must be new or an exact duplicate"}`;
}

export async function commitImportBatch(prisma: PrismaClient, vault: VaultContext, importBatchId: string, options: CommitOptions = {}) {
  return withSerializableRetry(prisma, vault, async (tx) => {
    await requireLoaderGroup(tx, vault, importBatchId, undefined);
    const group = newCommitGroup(tx, vault, [importBatchId], options);
    await resolveTradedLines(tx, vault, importBatchId, group);
    const committed = await commitStagedBatch(tx, vault, importBatchId, options, group);
    await recheckResolutions(tx, group);
    return committed;
  });
}

/**
 * The key, in a staged batch's raw payload metadata (sealed), that names the command-line loader
 * run which staged it (`stageAndCommit` in src/lib/import/loader-commit.ts). A loader stages each
 * of its files as a batch and then commits them all together after its own check runs again in
 * the transaction; one of those batches committed on its own would skip both. So a batch that
 * names a run commits only through `commitImportBatches` given that run, and that call commits
 * only that run's batches. Discarding one is unaffected.
 */
export const LOADER_GROUP_KEY = "loaderGroup";

/**
 * The raw payload providers only the command-line loaders write (Schwab, Hargreaves Lansdown,
 * Aviva statements, confirmations and history, Snowball, manual corrections); no upload format
 * uses them. A batch of one of these that names no run was staged before runs were recorded, and
 * is refused at the single-batch commit like one that names a run. Each loader's provider
 * constant is held to this list by a test (`loader-providers.test.ts`).
 */
export const LOADER_PROVIDERS: ReadonlySet<string> = new Set([
  "schwab-export",
  "hargreaves-history",
  "aviva-statement",
  "aviva-contract-note",
  "aviva-transaction-history",
  "snowball",
  "manual-correction"
]);

/** The loader run a batch was staged by (null for none), and whether a command-line loader staged it. */
async function loaderGroupOf(tx: Prisma.TransactionClient, vault: VaultContext, importBatchId: string): Promise<{ group: string | null; loader: boolean }> {
  const batch = await getImportBatch(tx, vault, importBatchId);
  if (!batch) return { group: null, loader: false };
  const raw = await getRawPayload(tx, vault, batch.rawPayloadId);
  const metadata = raw?.metadata;
  const group = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata[LOADER_GROUP_KEY] : undefined;
  return { group: typeof group === "string" ? group : null, loader: raw ? LOADER_PROVIDERS.has(raw.provider) : false };
}

/**
 * Refuses (409) a batch that does not belong to `group` (undefined: to no loader run). With no
 * group, a command-line loader's batch that names no run (staged before runs were recorded) is
 * refused too: the loader's own checks never ran on it inside a commit.
 */
async function requireLoaderGroup(tx: Prisma.TransactionClient, vault: VaultContext, importBatchId: string, group: string | undefined): Promise<void> {
  const owner = await loaderGroupOf(tx, vault, importBatchId);
  if ((owner.group ?? undefined) === group && !(group === undefined && owner.loader)) return;
  throw Object.assign(
    new Error(
      owner.group !== null
        ? "This import was staged by a command-line loader run and commits only together with the rest of that run. Discard it, or run the loader again."
        : owner.loader && group === undefined
          ? "This import was staged by a command-line loader and commits only through that loader. Discard it, then run the loader again."
          : "This import is not one of the batches this loader run staged."
    ),
    { status: 409, code: "LOADER_GROUP" }
  );
}

export type StrictCommitOptions = Omit<CommitOptions, "expect"> & {
  expect: CommitExpectation;
  /** Run inside the transaction before any row is written; a problem it returns refuses the commit. */
  before?: (tx: Prisma.TransactionClient) => Promise<string[]>;
  /** Run inside the transaction after every batch's rows are written; a problem it returns refuses the commit (rolls it back). */
  after?: (tx: Prisma.TransactionClient) => Promise<string[]>;
  /** The loader run whose batches these are (`LOADER_GROUP_KEY`); every batch must belong to it, or to none when absent. */
  loaderGroup?: string;
};

/**
 * Commits several staged batches in one serializable transaction, in the order given, each under
 * `expect`: either every batch commits or none does (`CommitRefused`, nothing written, every
 * batch still staged).
 */
export async function commitImportBatches(prisma: PrismaClient, vault: VaultContext, importBatchIds: string[], options: StrictCommitOptions): Promise<CommittedBatch[]> {
  const { before, after, loaderGroup, ...commitOptions } = options;
  return withSerializableRetry(prisma, vault, async (tx) => {
    for (const id of importBatchIds) await requireLoaderGroup(tx, vault, id, loaderGroup);
    const problems = before ? await before(tx) : [];
    if (problems.length) throw new CommitRefused(problems);
    // One group for all of them: a tie in one file is never settled by a row another file of the
    // same commit has just written, and the last check covers every file's resolutions.
    const group = newCommitGroup(tx, vault, importBatchIds, commitOptions);
    for (const id of importBatchIds) await resolveTradedLines(tx, vault, id, group);
    const committed: CommittedBatch[] = [];
    for (const id of importBatchIds) committed.push(await commitStagedBatch(tx, vault, id, commitOptions, group));
    await recheckResolutions(tx, group);
    const later = after ? await after(tx) : [];
    if (later.length) throw new CommitRefused(later);
    return committed;
  });
}

async function commitStagedBatch(tx: Prisma.TransactionClient, vault: VaultContext, importBatchId: string, options: CommitOptions, group: CommitGroup): Promise<CommittedBatch> {
  const userId = vault.userId;
  const batch = await getImportBatchWithRows(tx, vault, importBatchId);
  if (!batch) throw Object.assign(new Error("Import batch not found"), { status: 404 });
  if (batch.status !== ImportBatchStatus.STAGED) {
    throw Object.assign(new Error("Only staged batches can be committed"), { status: 409 });
  }
  const summary = readStatementSummary(batch.statement);
  if (summary?.selfCheck && !summary.selfCheck.passed && !options.acceptSelfCheckFailure) {
    throw Object.assign(
      new Error("The statement's rows do not reproduce its own totals. Review the figures that disagree, then confirm to commit anyway."),
      { status: 409, code: "SELF_CHECK_FAILED" }
    );
  }
  // The preview's checks against other committed imports (identity rules, overlapping period
  // totals), asked again where the answer cannot change underneath: a refusal writes nothing.
  if (summary) await recheckStatementPreview(tx, vault, batch, summary);
  const counts: IngestionCounts = { inserted: 0, skipped: 0, duplicate: 0, conflict: 0, error: 0 };
  // Shared market-data needs of the inserted rows (instrument and currency, by year), so the
  // market-data refresh can plan without reading anyone's ledger.
  const needs = emptyNeeds();
  const owner = await tx.user.findUnique({ where: { id: userId }, select: { baseCurrency: true } });
  const memo = newCommitMemo(tx, vault, group);
  const staged = [...batch.rows].sort((a, b) => a.rowNumber - b.rowNumber);
  await prefetchIdentities(tx, vault, memo, staged.filter((row) => row.disposition !== ImportRowDisposition.INVALID).map((row) => reviveCanonical(row.canonical)));
  // Every row's commit-time classification, written in bulk after the loop.
  const rowUpdates: ImportRowUpdate[] = [];
  // NEW rows are inserted in chunks (ON CONFLICT DO NOTHING on the import identity). A row whose
  // identity is still pending flushes them first, so it is classified against the inserted row
  // exactly as if every row had been inserted one by one.
  type Pending = { row: (typeof staged)[number]; canonical: CanonicalTransaction; dedupKey: string; accountId: string; accountCurrency: string | null; instrumentId: string | null; input: NewTransaction };
  const pending: Pending[] = [];
  const pendingKeys = new Set<string>();
  const flush = async () => {
    if (pending.length === 0) return;
    const results = await insertTransactionsIfNew(tx, vault, pending.map((entry) => entry.input));
    for (const [index, entry] of pending.entries()) {
      const inserted = results[index];
      if (inserted) {
        counts.inserted += 1;
        memo.identities.get(entry.accountId)?.set(entry.dedupKey, inserted);
        addNeeds(needs, { instrumentId: entry.instrumentId, tradeDate: entry.canonical.tradeDate, currencies: [entry.canonical.currency, entry.accountCurrency, owner?.baseCurrency] });
        rowUpdates.push({ row: entry.row, change: { disposition: ImportRowDisposition.NEW, dedupKey: entry.dedupKey, transactionId: inserted.id, errors: null } });
        continue;
      }
      // Lost a race to a concurrent commit: re-read the stored row by its identity and compare.
      const winner = await findByImportIdentity(tx, vault, entry.accountId, entry.dedupKey);
      if (!winner) throw new Error("A skipped duplicate has no stored transaction");
      const conflicts = compareEconomicFields(winner, entry.canonical);
      if ((winner.instrumentId ?? null) !== entry.instrumentId) conflicts.push("instrumentId");
      if (conflicts.length) counts.conflict += 1;
      else counts.duplicate += 1;
      memo.identities.get(entry.accountId)?.set(entry.dedupKey, winner);
      rowUpdates.push({
        row: entry.row,
        change: { disposition: conflicts.length ? ImportRowDisposition.CONFLICT : ImportRowDisposition.DUPLICATE, dedupKey: entry.dedupKey, transactionId: winner.id, errors: conflicts.length ? asJson(conflicts) : null }
      });
    }
    pending.length = 0;
    pendingKeys.clear();
  };

  for (const row of staged) {
    if (row.disposition === ImportRowDisposition.INVALID) {
      counts.error += 1;
      continue;
    }

    const canonical = reviveCanonical(row.canonical);
    const identity = validateCanonical(canonical).dedupKey;
    if (identity && pendingKeys.has(`${ledgerAccountKey(canonical.account)}|${identity}`)) await flush();
    const classified = await classifyCanonicalTransaction(tx, vault, canonical, memo);
    if (classified.disposition === "INVALID") {
      counts.error += 1;
      rowUpdates.push({ row, change: {
        disposition: ImportRowDisposition.INVALID,
        dedupKey: classified.dedupKey ?? null,
        transactionId: null,
        errors: asJson(classified.errors)
      } });
      continue;
    }

    const dedupKey = classified.dedupKey;
    if (classified.disposition === "DUPLICATE") {
      counts.duplicate += 1;
      rowUpdates.push({ row, change: {
        disposition: ImportRowDisposition.DUPLICATE,
        dedupKey,
        transactionId: classified.transactionId,
        errors: null
      } });
      continue;
    }
    if (classified.disposition === "CONFLICT") {
      counts.conflict += 1;
      rowUpdates.push({ row, change: {
        disposition: ImportRowDisposition.CONFLICT,
        dedupKey,
        transactionId: classified.transactionId,
        errors: asJson(classified.conflicts)
      } });
      continue;
    }

    // The same account (by key and descriptive fields) and instrument (by identity) resolve once.
    const accountMemoKey = JSON.stringify(canonical.account);
    let account = memo.resolvedAccounts.get(accountMemoKey);
    if (!account) {
      account = await resolveAccount(tx, vault, canonical.account);
      memo.resolvedAccounts.set(accountMemoKey, account);
      memo.accounts.set(ledgerAccountKey(canonical.account), account);
      if (!memo.identities.has(account.id)) memo.identities.set(account.id, new Map());
    }
    const instrument = await resolveRowInstrument(tx, canonical, memo, group);

    pending.push({
      row,
      canonical,
      dedupKey,
      accountId: account.id,
      accountCurrency: account.currency,
      instrumentId: instrument?.id ?? null,
      input: {
        accountId: account.id,
        instrumentId: instrument?.id ?? null,
        importBatchId: batch.id,
        rawPayloadId: batch.rawPayloadId,
        source: canonical.source,
        type: canonical.type,
        tradeDate: canonical.tradeDate,
        settleDate: canonical.settleDate ?? null,
        currency: canonical.currency,
        quantity: canonical.quantity === undefined || canonical.quantity === null ? null : D(canonical.quantity),
        price: canonical.price === undefined || canonical.price === null ? null : D(canonical.price),
        priceCurrency: canonical.priceCurrency ?? null,
        amount: D(requireAmount(canonical)),
        fees: D(canonical.fees ?? 0),
        taxes: D(canonical.taxes ?? 0),
        fxRate: canonical.fxRate === undefined || canonical.fxRate === null ? null : D(canonical.fxRate),
        externalId: canonical.externalId ?? null,
        description: canonical.description ?? null,
        metadata: canonical.metadata ?? null,
        dedupKey
      }
    });
    pendingKeys.add(`${ledgerAccountKey(canonical.account)}|${dedupKey}`);
    if (pending.length >= INSERT_CHUNK) await flush();
  }
  await flush();

  if (options.expect) {
    // Throwing here rolls back the inserts above with the rest of the transaction.
    const outcomes = [
      ...staged.filter((row) => row.disposition === ImportRowDisposition.INVALID).map((row) => ({ rowNumber: row.rowNumber, disposition: row.disposition, fields: undefined })),
      ...rowUpdates.map((update) => ({
        rowNumber: update.row.rowNumber,
        disposition: update.change.disposition,
        fields: update.change.disposition === ImportRowDisposition.CONFLICT && Array.isArray(update.change.errors) ? update.change.errors.map(String) : undefined
      }))
    ].sort((a, b) => a.rowNumber - b.rowNumber);
    const problems = outcomes.flatMap((outcome) => expectationProblem(options.expect, outcome.rowNumber, outcome.disposition, outcome.fields) ?? []);
    if (problems.length) throw new CommitRefused(problems);
  }

  await updateImportRows(tx, vault, rowUpdates);

  await recordMarketDataNeeds(tx, needs);

  // The statement's evidence is stored with the batch, from the batch's own raw payload.
  const committedSummary = summary ? await commitStagedEvidence(tx, vault, batch, summary, group) : null;

  await markImportCommitted(
    tx,
    vault,
    importBatchId,
    {
      insertedCount: counts.inserted,
      skippedCount: counts.skipped,
      duplicateCount: counts.duplicate,
      conflictCount: counts.conflict,
      errorCount: counts.error
    },
    committedSummary ? { batch, value: committedSummary as unknown as JsonValue } : undefined
  );
  const committed = await getImportBatchWithRows(tx, vault, importBatchId);
  if (!committed) throw new Error("A committed batch could not be read back");
  return committed;
}

/**
 * The key, in a committed batch's raw payload metadata (sealed), of its match record: the ledger
 * rows of other batches that answer for trades the batch's evidence confirms, as
 * `{ orderReference, transactionId, dedupKey, source, printed? }` (the Aviva trade-confirmation
 * loader, src/lib/import/aviva-contract-note-load.ts). A later run relies on the record, so the
 * batch a recorded row belongs to is not rolled back while the record stands.
 */
export const MATCH_RECORD_KEY = "alreadyInLedger";

/**
 * Sources (an external id's prefix) whose rows name in their own identity the order they answer
 * for. A record naming such a row adds nothing a later run relies on, so it does not hold the
 * row's batch.
 */
const SELF_NAMING_SOURCES = new Set(["aviva-note", "aviva-history"]);

/**
 * The committed batches whose match record names one of `transactionIds` (rows of another
 * source). It opens every other committed batch's raw payload metadata, never content: a rollback
 * is rare and a user's batches number in the hundreds at most.
 */
async function batchesRecordingMatchesTo(tx: Prisma.TransactionClient, vault: VaultContext, transactionIds: Set<string>, exceptBatchId: string): Promise<string[]> {
  if (!transactionIds.size) return [];
  const found: string[] = [];
  for (const raw of await listCommittedBatchPayloads(tx, vault, exceptBatchId)) {
    const metadata = raw.metadata;
    const record = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata[MATCH_RECORD_KEY] : undefined;
    if (!Array.isArray(record)) continue;
    const names = record.some((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
      const { transactionId, source } = entry as { transactionId?: unknown; source?: unknown };
      return typeof transactionId === "string" && transactionIds.has(transactionId) && !(typeof source === "string" && SELF_NAMING_SOURCES.has(source));
    });
    if (names) found.push(raw.importBatchId);
  }
  return found;
}

export async function rollbackImportBatch(prisma: PrismaClient, vault: VaultContext, importBatchId: string) {
  return withSerializableRetry(prisma, vault, async (tx) => {
    const batch = await getImportBatch(tx, vault, importBatchId);
    if (!batch) throw Object.assign(new Error("Import batch not found"), { status: 404 });
    if (batch.status === ImportBatchStatus.ROLLED_BACK) return batch;
    // A preview never committed added nothing to roll back; marking it rolled back would leave its
    // rows and file where discard can no longer reach them (review 2, finding 8).
    if (batch.status !== ImportBatchStatus.COMMITTED) {
      throw Object.assign(new Error("Only a committed import can be rolled back. A preview that was never committed is discarded instead."), { status: 409 });
    }

    const transactionIds = await transactionIdsOfBatch(tx, vault, importBatchId);
    const committedDuplicateReferences = await countConfirmingDuplicates(tx, vault, transactionIds, importBatchId);
    if (committedDuplicateReferences) {
      throw Object.assign(
        new Error(
          "This batch cannot be rolled back while another committed batch confirms its transactions"
        ),
        { status: 409 }
      );
    }

    const recordedBy = await batchesRecordingMatchesTo(tx, vault, new Set(transactionIds), importBatchId);
    if (recordedBy.length) {
      throw Object.assign(
        new Error(
          `This batch cannot be rolled back while committed batch(es) ${recordedBy.join(", ")} record one of its rows as answering for a trade they confirm; roll back ${recordedBy.length === 1 ? "that batch" : "those batches"} first`
        ),
        { status: 409, code: "MATCH_RECORDED" }
      );
    }

    await rollbackStatementEvidence(tx, vault, batch);
    await deleteTransactionsOfBatch(tx, vault, importBatchId);
    await markImportRolledBack(tx, vault, importBatchId);
    const rolledBack = await getImportBatch(tx, vault, importBatchId);
    if (!rolledBack) throw new Error("A rolled-back batch could not be read back");
    return rolledBack;
  });
}

/**
 * Deletes one of the user's uploads that no import uses (review 2, finding 8): a file that failed
 * to parse, or one whose staging never finished (older than `UNFINISHED_UPLOAD_MINUTES`). 404 for
 * an upload that is not the user's; 409 for one an import or evidence uses (discard or roll back
 * that import instead) or one still being staged. The ledger is unchanged.
 */
export async function deleteUnimportedUpload(prisma: PrismaClient, vault: VaultContext, rawPayloadId: string, now = new Date()): Promise<{ id: string; status: "DELETED" }> {
  return withSerializableRetry(prisma, vault, async (tx) => {
    const payload = await getRawPayloadForClaim(tx, vault, rawPayloadId);
    if (!payload) throw Object.assign(new Error("Upload not found"), { status: 404 });
    if (payload.importBatchId || payload.snapshotSetCount > 0 || payload.replayStatus === ReplayStatus.PARSED) {
      throw Object.assign(new Error("This upload belongs to an import. Discard the preview, or roll back the import, instead."), { status: 409 });
    }
    if (payload.replayStatus === ReplayStatus.PENDING && now.getTime() - payload.createdAt.getTime() < UNFINISHED_UPLOAD_MINUTES * 60_000) {
      throw Object.assign(new Error("This upload is still being read. Try again in a few minutes."), { status: 409 });
    }
    if (!(await deleteRawPayloadIfUnreferenced(tx, vault, rawPayloadId))) {
      throw Object.assign(new Error("This upload belongs to an import. Discard the preview, or roll back the import, instead."), { status: 409 });
    }
    return { id: rawPayloadId, status: "DELETED" as const };
  });
}

/**
 * Discards one of the user's staged imports (a preview that was never committed): its rows, the
 * batch (with the statement summary and staged evidence it holds), and its raw payload when
 * nothing else references it. Nothing in the ledger changes, so there is nothing to rebuild.
 * A committed or rolled-back batch is refused with 409: a committed import is removed by rolling
 * it back. Nothing expires on its own; only its user discards a preview.
 */
export async function discardStagedImportBatch(prisma: PrismaClient, vault: VaultContext, importBatchId: string): Promise<{ id: string; status: "DISCARDED"; rawPayloadDeleted: boolean }> {
  return withSerializableRetry(prisma, vault, async (tx) => {
    const batch = await getImportBatch(tx, vault, importBatchId);
    if (!batch) throw Object.assign(new Error("Import batch not found"), { status: 404 });
    if (batch.status !== ImportBatchStatus.STAGED) {
      const reason = batch.status === ImportBatchStatus.COMMITTED ? "A committed import is removed by rolling it back." : "Only a staged import can be discarded.";
      throw Object.assign(new Error(reason), { status: 409 });
    }
    if (!(await deleteStagedImportBatch(tx, vault, importBatchId))) {
      throw Object.assign(new Error("Only a staged import can be discarded."), { status: 409 });
    }
    const rawPayloadDeleted = await deleteRawPayloadIfUnreferenced(tx, vault, batch.rawPayloadId);
    return { id: importBatchId, status: "DISCARDED" as const, rawPayloadDeleted };
  });
}
