/**
 * The Transactions page's optional filter (`/transactions?instrumentId=…&accountId=…`), used by
 * the holding detail's "Open in Transactions" link, and its optional `event=<id>`, which names
 * one ledger event to show on arrival even when it is older than the newest 500 rows listed
 * (UX review item 10). Ids are validated before any query, and every query keeps `userId`, so
 * a foreign or unknown id matches nothing and reveals no name.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import type { VaultContext } from "@/lib/vault/context";
import { getAccount, getAccounts } from "@/lib/vault/repos/accounts";

const ID = /^[A-Za-z0-9_-]{1,64}$/;

export type TransactionFilterInput = { instrumentId: string | null; accountId: string | null };

type ParamValue = string | string[] | undefined;

function single(value: ParamValue): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return ID.test(trimmed) ? trimmed : null;
}

/** Reads the two optional ids; anything malformed is ignored. */
export function parseTransactionFilter(params: Record<string, ParamValue>): TransactionFilterInput {
  return { instrumentId: single(params.instrumentId), accountId: single(params.accountId) };
}

/** The filter as a Prisma `where`, always scoped to the signed-in user. */
export function transactionWhere(userId: string, filter: TransactionFilterInput): Prisma.TransactionWhereInput {
  return {
    userId,
    ...(filter.instrumentId ? { instrumentId: filter.instrumentId } : {}),
    ...(filter.accountId ? { accountId: filter.accountId } : {})
  };
}

export type ResolvedTransactionFilter = {
  active: boolean;
  instrument: { id: string; label: string } | null;
  account: { id: string; label: string } | null;
};

/**
 * Labels for the filter chip, read only from the user's own data: an instrument is named only
 * when the user has a transaction in it, an account only when the user owns it.
 */
export async function resolveTransactionFilter(prisma: PrismaClient, vault: VaultContext, filter: TransactionFilterInput): Promise<ResolvedTransactionFilter> {
  const userId = vault.userId;
  const [instrumentRow, accountRow] = await Promise.all([
    filter.instrumentId
      ? prisma.transaction.findFirst({ where: { userId, instrumentId: filter.instrumentId }, select: { instrument: { select: { name: true, symbol: true } } } })
      : Promise.resolve(null),
    filter.accountId ? getAccount(prisma, vault, filter.accountId) : Promise.resolve(null)
  ]);
  const instrumentName = instrumentRow?.instrument ? `${instrumentRow.instrument.name}${instrumentRow.instrument.symbol ? ` (${instrumentRow.instrument.symbol})` : ""}` : null;
  return {
    active: filter.instrumentId !== null || filter.accountId !== null,
    instrument: filter.instrumentId ? { id: filter.instrumentId, label: instrumentName ?? "An instrument you have no transactions in" } : null,
    account: filter.accountId ? { id: filter.accountId, label: accountRow?.name ?? "An account that is not yours" } : null
  };
}

/** The link to this page filtered to one holding (and one account when the view is narrowed to it). */
export function transactionsHref(instrumentId: string, accountId?: string | null, eventId?: string | null): string {
  const params = new URLSearchParams({ instrumentId });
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

const ROW_INCLUDE = { instrument: { select: { name: true, symbol: true } } } as const;

type LedgerRow = Prisma.TransactionGetPayload<{ include: typeof ROW_INCLUDE }> & { account: { name: string } };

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

/** Everything the Transactions page shows, scoped to `userId`. */
export async function loadTransactionsView(
  prisma: PrismaClient,
  vault: VaultContext,
  filter: TransactionFilterInput,
  eventId: string | null = null
): Promise<TransactionsView> {
  const userId = vault.userId;
  const [resolved, rows, eventRow] = await Promise.all([
    resolveTransactionFilter(prisma, vault, filter),
    prisma.transaction.findMany({
      where: transactionWhere(userId, filter),
      include: ROW_INCLUDE,
      orderBy: [{ tradeDate: "desc" }, { createdAt: "desc" }],
      take: TRANSACTIONS_PAGE_LIMIT
    }),
    eventId ? prisma.transaction.findFirst({ where: { id: eventId, userId }, include: ROW_INCLUDE }) : Promise.resolve(null)
  ]);
  const accounts = new Map((await getAccounts(prisma, vault, [...rows, ...(eventRow ? [eventRow] : [])].map((row) => row.accountId))).map((account) => [account.id, account]));
  const withAccount = <T extends { accountId: string }>(row: T) => ({ ...row, account: { name: accounts.get(row.accountId)?.name ?? "" } });
  const transactions = rows.map(withAccount);
  const event = eventRow ? withAccount(eventRow) : null;
  return {
    filter: resolved,
    transactions,
    event,
    eventListed: event !== null && transactions.some((t) => t.id === event.id),
    eventMissing: eventId !== null && event === null
  };
}
