/**
 * The Transactions page's optional filter (`/transactions?instrument=<token>&accountId=…`), used
 * by the holding detail's "Open in Transactions" link, and its optional `event=<id>`, which names
 * one ledger event to show on arrival even when it is older than the newest 500 rows listed
 * (UX review item 10). The instrument is named by the user's instrument token, never its catalogue
 * id (review finding 12; src/lib/ledger/instrument-token.ts). Values are validated before any
 * query, and every query keeps `userId`, so a foreign or unknown token or id matches nothing and
 * reveals no name.
 */
import type { PrismaClient, TransactionSource, TransactionType } from "@prisma/client";
import type { Decimal } from "@/lib/decimal";
import type { VaultContext } from "@/lib/vault/context";
import { getAccount, getAccounts } from "@/lib/vault/repos/accounts";
import { INSTRUMENT_TOKEN_PATTERN, resolveInstrumentToken } from "@/lib/ledger/instrument-token";
import { getTransaction, listNewestTransactions, type VaultTransaction } from "@/lib/vault/repos/transactions";

const ID = /^[A-Za-z0-9_-]{1,64}$/;

export type TransactionFilterInput = { instrumentToken: string | null; accountId: string | null };

type ParamValue = string | string[] | undefined;

function single(value: ParamValue): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return ID.test(trimmed) ? trimmed : null;
}

/** Reads the instrument token and the account id; anything malformed is ignored. */
export function parseTransactionFilter(params: Record<string, ParamValue>): TransactionFilterInput {
  const token = single(params.instrument);
  return { instrumentToken: token && INSTRUMENT_TOKEN_PATTERN.test(token) ? token : null, accountId: single(params.accountId) };
}

export type ResolvedTransactionFilter = {
  active: boolean;
  instrument: { token: string; label: string } | null;
  account: { id: string; label: string } | null;
};

/**
 * Labels for the filter chip, read only from the user's own data: an instrument is named only
 * when the user has a transaction in it, an account only when the user owns it.
 */
export async function resolveTransactionFilter(prisma: PrismaClient, vault: VaultContext, filter: TransactionFilterInput): Promise<ResolvedTransactionFilter> {
  const instrumentId = filter.instrumentToken ? await resolveInstrumentToken(prisma, vault, filter.instrumentToken) : null;
  const [instrument, accountRow] = await Promise.all([
    instrumentId ? prisma.instrument.findUnique({ where: { id: instrumentId }, select: { name: true, symbol: true } }) : Promise.resolve(null),
    filter.accountId ? getAccount(prisma, vault, filter.accountId) : Promise.resolve(null)
  ]);
  const instrumentName = instrument ? `${instrument.name}${instrument.symbol ? ` (${instrument.symbol})` : ""}` : null;
  return {
    active: filter.instrumentToken !== null || filter.accountId !== null,
    instrument: filter.instrumentToken ? { token: filter.instrumentToken, label: instrumentName ?? "An instrument you have no transactions in" } : null,
    account: filter.accountId ? { id: filter.accountId, label: accountRow?.name ?? "An account that is not yours" } : null
  };
}

/**
 * The link to this page filtered to one holding, by the user's instrument token (and one account
 * when the view is narrowed to it).
 */
export function transactionsHref(instrumentToken: string, accountId?: string | null, eventId?: string | null): string {
  const params = new URLSearchParams({ instrument: instrumentToken });
  if (accountId) params.set("accountId", accountId);
  if (eventId) params.set("event", eventId);
  return `/transactions?${params.toString()}`;
}

/** `href` (a /transactions link) with `event=<id>` added or replaced. */
export function withLedgerEvent(href: string, eventId: string): string {
  const [path, query = ""] = href.split("?");
  const params = new URLSearchParams(query);
  params.set("event", eventId);
  return `${path}?${params.toString()}`;
}

/** The `event` parameter: one ledger event id, or null when absent or malformed. */
export function parseLedgerEvent(params: Record<string, ParamValue>): string | null {
  return single(params.event);
}

/** Rows the Transactions page lists: the newest first, at most this many. */
export const TRANSACTIONS_PAGE_LIMIT = 500;

/** One row of the register: the decrypted transaction with its account and instrument names. */
export type LedgerRow = {
  id: string;
  accountId: string;
  instrumentId: string | null;
  type: TransactionType;
  source: TransactionSource;
  tradeDate: Date;
  createdAt: Date;
  currency: string;
  amount: Decimal;
  externalId: string | null;
  account: { name: string };
  instrument: { name: string; symbol: string | null } | null;
};

/** Joins account names (the user's accounts) and instrument names (the shared catalogue). */
async function toLedgerRows(prisma: PrismaClient, vault: VaultContext, rows: VaultTransaction[]): Promise<LedgerRow[]> {
  const instrumentIds = [...new Set(rows.map((row) => row.instrumentId).filter((id): id is string => id !== null))];
  const [accounts, instruments] = await Promise.all([
    getAccounts(prisma, vault, rows.map((row) => row.accountId)),
    instrumentIds.length ? prisma.instrument.findMany({ where: { id: { in: instrumentIds } }, select: { id: true, name: true, symbol: true } }) : Promise.resolve([])
  ]);
  const accountName = new Map(accounts.map((account) => [account.id, account.name]));
  const instrumentById = new Map(instruments.map((instrument) => [instrument.id, { name: instrument.name, symbol: instrument.symbol }]));
  return rows.map((row) => ({
    id: row.id,
    accountId: row.accountId,
    instrumentId: row.instrumentId,
    type: row.type,
    source: row.source,
    tradeDate: row.tradeDate,
    createdAt: row.createdAt,
    currency: row.currency,
    amount: row.amount,
    externalId: row.externalId,
    account: { name: accountName.get(row.accountId) ?? "" },
    instrument: row.instrumentId ? instrumentById.get(row.instrumentId) ?? null : null
  }));
}

export type TransactionsView = {
  filter: ResolvedTransactionFilter;
  transactions: LedgerRow[];
  /** The event named by `event`, read under the signed-in user; null when absent, unknown or another user's. */
  event: LedgerRow | null;
  /** Whether that event is among the rows listed (it may be older than the newest 500, or outside the filter). */
  eventListed: boolean;
  /** The `event` parameter was given (and well formed) but matched nothing of the user's. */
  eventMissing: boolean;
};

/**
 * Everything the Transactions page shows, scoped to the signed-in user. The database pages and
 * filters on plaintext metadata and the instrument blind index (newest first: trade date,
 * creation time, id); only the rows listed are decrypted.
 */
export async function loadTransactionsView(
  prisma: PrismaClient,
  vault: VaultContext,
  filter: TransactionFilterInput,
  eventId: string | null = null
): Promise<TransactionsView> {
  const [resolved, rows, eventRow] = await Promise.all([
    resolveTransactionFilter(prisma, vault, filter),
    listNewestTransactions(prisma, vault, { accountId: filter.accountId, instrumentToken: filter.instrumentToken, take: TRANSACTIONS_PAGE_LIMIT }),
    eventId ? getTransaction(prisma, vault, eventId) : Promise.resolve(null)
  ]);
  const [transactions, events] = await Promise.all([toLedgerRows(prisma, vault, rows), toLedgerRows(prisma, vault, eventRow ? [eventRow] : [])]);
  const event = events[0] ?? null;
  return {
    filter: resolved,
    transactions,
    event,
    eventListed: event !== null && transactions.some((t) => t.id === event.id),
    eventMissing: eventId !== null && event === null
  };
}

/** The newest rows of the user's ledger with names joined (the transactions API). */
export async function loadNewestLedgerRows(prisma: PrismaClient, vault: VaultContext, take = TRANSACTIONS_PAGE_LIMIT): Promise<LedgerRow[]> {
  return toLedgerRows(prisma, vault, await listNewestTransactions(prisma, vault, { take }));
}
