/**
 * Transfers between the user's own accounts (docs/ARCHITECTURE.md "Transfers Between The
 * User's Own Accounts").
 *
 * Moving money from one of the user's accounts to another is a WITHDRAWAL in the first and a
 * DEPOSIT in the second, and each is right for its own account. With both accounts in view it is
 * neither money in nor money out. The user records that two ledger
 * rows are the two ends of one movement (a link, `src/lib/vault/repos/transfer-decisions.ts`);
 * no ledger row changes. The valuation reports each applied link's legs and the analytics leave
 * the pair out of deposits and withdrawals when both accounts are in scope
 * (`applyOwnTransfers` in `src/lib/analytics/services/load.ts`).
 *
 * Detection is automatic and approval is the user's: `suggestTransferPairs` finds likely pairs
 * whenever the valuation is rebuilt after a ledger change, and they are offered on the
 * Reconciliation page. Two unrelated rows can share an amount, so a suggestion is never applied
 * without the user's approval.
 *
 * The pure functions here take the decrypted ledger; `recordTransferDecisions` is the one writer.
 */
import { TransferDecisionKind, type PrismaClient } from "@prisma/client";
import { addDays, daysBetween, toLocalDate } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import type { Decimal } from "@/lib/decimal";
import type { VaultContext } from "@/lib/vault/context";
import {
  deleteTransferDecisions,
  findPairDecisions,
  insertTransferDismissals,
  insertTransferLinks,
  lockTransferAccounts,
  type TransferEnd,
  type TransferRowName,
  type VaultTransferDecision
} from "@/lib/vault/repos/transfer-decisions";
import { getTransactions, type VaultTransaction } from "@/lib/vault/repos/transactions";

/** How many days after a withdrawal a deposit may be dated and still be suggested as its other end. */
export const TRANSFER_SUGGESTION_MAX_DAYS = 4;

/**
 * A ledger row as transfer review reads it. Detection pairs only deposits and withdrawals; a
 * link is checked against whatever row now carries its name, so a row corrected to another type
 * reads as "no longer a withdrawal" (or deposit), not as gone.
 */
export type CashRow = {
  id: string;
  accountId: string;
  type: string;
  /** The row's trade date as a calendar day in the user's time zone. */
  date: LocalDate;
  tradeDate: Date;
  currency: string;
  /** As the ledger holds it: positive for a deposit, negative for a withdrawal. */
  amount: Decimal;
  dedupKey: string;
};

type LedgerRow = { id: string; accountId: string; type: string; tradeDate: Date; currency: string; amount: Decimal; dedupKey: string };

/** The ledger's rows as transfer review reads them, in ledger order. */
export function cashRowsOf(rows: readonly LedgerRow[], timeZone: string): CashRow[] {
  const out: CashRow[] = [];
  for (const row of rows) {
    out.push({
      id: row.id,
      accountId: row.accountId,
      type: row.type,
      date: toLocalDate(row.tradeDate, timeZone),
      tradeDate: row.tradeDate,
      currency: row.currency,
      amount: row.amount,
      dedupKey: row.dedupKey
    });
  }
  return out;
}

const rowKey = (row: TransferRowName) => JSON.stringify([row.accountId, row.dedupKey]);
const pairKey = (out: TransferRowName, arrived: TransferRowName) => `${rowKey(out)}>${rowKey(arrived)}`;

// ---------------------------------------------------------------------------
// Checking a pair
// ---------------------------------------------------------------------------

/** Why a pair is not (or no longer) one movement of money. */
export const TRANSFER_PROBLEMS = [
  "OUT_ROW_MISSING",
  "IN_ROW_MISSING",
  "NOT_A_WITHDRAWAL",
  "NOT_A_DEPOSIT",
  "SAME_ACCOUNT",
  "CURRENCIES_DIFFER",
  "AMOUNTS_DIFFER",
  "ROW_IN_ANOTHER_LINK",
  "NOT_VALUED"
] as const;
export type TransferProblem = (typeof TRANSFER_PROBLEMS)[number];

/** What the app says about a link that is not applied. */
export const TRANSFER_PROBLEM_TEXT: Record<TransferProblem, string> = {
  OUT_ROW_MISSING: "The withdrawal is no longer in the ledger (its import was rolled back).",
  IN_ROW_MISSING: "The deposit is no longer in the ledger (its import was rolled back).",
  NOT_A_WITHDRAWAL: "The money-out row is no longer a withdrawal.",
  NOT_A_DEPOSIT: "The money-in row is no longer a deposit.",
  SAME_ACCOUNT: "Both rows are in the same account.",
  CURRENCIES_DIFFER: "The two rows are in different currencies.",
  AMOUNTS_DIFFER: "The amounts no longer match.",
  ROW_IN_ANOTHER_LINK: "One of its rows is an end of another recorded transfer.",
  NOT_VALUED: "The valuation could not value one of its rows in your base currency."
};

type PairSide = { type: string; accountId: string; currency: string; amount: Decimal };

/**
 * Why two rows are not the two ends of one transfer, or null when they are: a withdrawal and a
 * deposit of the same amount in the same currency in two different accounts. The dates are the
 * user's call (a broker may date the arrival first). Checked when a link is recorded and again
 * every time the valuation is built: a row keeps its name when it is rolled back and
 * re-imported, so a link can outlive a correction to its amount.
 */
export function transferPairProblem(out: PairSide, arrived: PairSide): TransferProblem | null {
  if (out.type !== "WITHDRAWAL" || !out.amount.lt(0)) return "NOT_A_WITHDRAWAL";
  if (arrived.type !== "DEPOSIT" || !arrived.amount.gt(0)) return "NOT_A_DEPOSIT";
  if (out.accountId === arrived.accountId) return "SAME_ACCOUNT";
  if (out.currency !== arrived.currency) return "CURRENCIES_DIFFER";
  if (!arrived.amount.eq(out.amount.negated())) return "AMOUNTS_DIFFER";
  return null;
}

// ---------------------------------------------------------------------------
// Suggestions
// ---------------------------------------------------------------------------

export type TransferSuggestion = {
  out: CashRow;
  in: CashRow;
  daysApart: number;
  /**
   * The pair a one-to-one matching would choose: withdrawals oldest first, each taking the
   * oldest deposit still free, so equal amounts sent in a row pair up in order. When a row has
   * several candidates every one is listed and the user chooses; this is only the default.
   */
  preferred: boolean;
  /** Other suggestions that share a row with this one (approving this one removes them). */
  alternatives: number;
};

/** At most this many suggestions are kept by default; the counts are always whole. */
export const TRANSFER_SUGGESTION_LIMIT = 500;

/** Suggestions with their exact counts: `listed` holds at most the limit asked for. */
export type TransferSuggestions = {
  listed: TransferSuggestion[];
  /** Every candidate pair. */
  total: number;
  /** The pairs the one-to-one matching chooses: the count to review. */
  toReview: number;
};

export type SuggestionOptions = {
  maxDays?: number;
  /** Row names (`rowKey`) that are an end of a recorded link. */
  linked?: ReadonlySet<string>;
  /** Dismissed pairs, each as the withdrawal's and the deposit's names. */
  dismissed?: ReadonlyArray<readonly [TransferRowName, TransferRowName]>;
  /** At most this many suggestions are listed (default: all). */
  limit?: number;
  /** List only the preferred pairs. */
  preferredOnly?: boolean;
};

const byDateThenId = (a: CashRow, b: CashRow) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Same currency and the same magnitude: the rows that can be two ends of one transfer. */
const amountKey = (row: CashRow) => `${row.currency}|${row.amount.abs().toFixed()}`;

/** One side's rows of one currency and magnitude, by date then id, with each account's dates. */
type Side = { rows: CashRow[]; dates: LocalDate[]; byAccount: Map<string, LocalDate[]> };

function sides(rows: CashRow[]): Map<string, Side> {
  const out = new Map<string, Side>();
  for (const row of [...rows].sort(byDateThenId)) {
    const key = amountKey(row);
    let side = out.get(key);
    if (!side) out.set(key, (side = { rows: [], dates: [], byAccount: new Map() }));
    side.rows.push(row);
    side.dates.push(row.date);
    const own = side.byAccount.get(row.accountId);
    if (own) own.push(row.date);
    else side.byAccount.set(row.accountId, [row.date]);
  }
  return out;
}

/** The first index whose date is on or after `date` (`after`: strictly after). */
function bound(dates: readonly LocalDate[], date: LocalDate, after = false): number {
  let lo = 0;
  let hi = dates.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (dates[mid] < date || (after && dates[mid] === date)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const countBetween = (dates: readonly LocalDate[] | undefined, from: LocalDate, to: LocalDate) => (dates ? bound(dates, to, true) - bound(dates, from) : 0);

/**
 * Pairs that look like one movement of money: a withdrawal, and a deposit of the same amount in
 * the same currency into a different account, dated from the withdrawal's day to `maxDays`
 * after it. Rows that are already an end of a recorded link are left out, and so is every pair
 * the user dismissed (each row may still pair with another). Listed in order of the withdrawal
 * (date, then id) and then the deposit, at most `limit` of them.
 *
 * The candidates are never all built: deposits are indexed by currency, amount, and date, each
 * row's number of candidates is counted from the index (less those in its own account and those
 * dismissed), and the one-to-one matching walks each withdrawal's window skipping deposits
 * already taken. Memory is linear in the rows plus the limit, however many rows share an amount.
 */
export function findTransferPairs(rows: readonly CashRow[], opts: SuggestionOptions = {}): TransferSuggestions {
  const maxDays = opts.maxDays ?? TRANSFER_SUGGESTION_MAX_DAYS;
  const limit = opts.limit ?? Number.POSITIVE_INFINITY;
  const free = rows.filter((row) => !opts.linked?.has(rowKey(row)));
  const withdrawals = free.filter((row) => row.type === "WITHDRAWAL" && row.amount.lt(0)).sort(byDateThenId);
  const depositRows = free.filter((row) => row.type === "DEPOSIT" && row.amount.gt(0));
  const deposits = sides(depositRows);
  const withdrawalSides = sides(withdrawals);

  // Dismissed pairs that would otherwise be candidates, counted against each of their rows.
  const dismissedOf = new Map<string, Set<string>>();
  const dismissedCount = new Map<string, number>();
  if (opts.dismissed?.length) {
    const depositByKey = new Map(depositRows.map((row) => [rowKey(row), row]));
    const withdrawalByKey = new Map(withdrawals.map((row) => [rowKey(row), row]));
    for (const [outName, inName] of opts.dismissed) {
      const out = withdrawalByKey.get(rowKey(outName));
      const arrived = depositByKey.get(rowKey(inName));
      if (!out || !arrived || !isCandidate(out, arrived, maxDays)) continue;
      if (dismissedOf.get(out.id)?.has(arrived.id)) continue;
      const set = dismissedOf.get(out.id) ?? new Set<string>();
      set.add(arrived.id);
      dismissedOf.set(out.id, set);
      for (const id of [out.id, arrived.id]) dismissedCount.set(id, (dismissedCount.get(id) ?? 0) + 1);
    }
  }
  const isDismissed = (out: CashRow, arrived: CashRow) => dismissedOf.get(out.id)?.has(arrived.id) ?? false;

  // Each row's number of candidates, from the index.
  const uses = new Map<string, number>();
  let total = 0;
  const windows = new Map<string, { side: Side; lo: number; hi: number }>();
  for (const out of withdrawals) {
    const side = deposits.get(amountKey(out));
    if (!side) continue;
    const latest = addDays(out.date, maxDays);
    const lo = bound(side.dates, out.date);
    const hi = bound(side.dates, latest, true);
    const count = hi - lo - countBetween(side.byAccount.get(out.accountId), out.date, latest) - (dismissedCount.get(out.id) ?? 0);
    if (count <= 0) continue;
    uses.set(out.id, count);
    total += count;
    windows.set(out.id, { side, lo, hi });
  }
  for (const [key, side] of deposits) {
    const senders = withdrawalSides.get(key);
    if (!senders) continue;
    for (const arrived of side.rows) {
      const earliest = addDays(arrived.date, -maxDays);
      const count = countBetween(senders.dates, earliest, arrived.date) - countBetween(senders.byAccount.get(arrived.accountId), earliest, arrived.date) - (dismissedCount.get(arrived.id) ?? 0);
      if (count > 0) uses.set(arrived.id, count);
    }
  }

  // The default choice: each withdrawal, oldest first, takes the oldest deposit still free.
  // `next` skips taken deposits (union-find with path halving), per side.
  const nextFree = new Map<Side, Int32Array>();
  const find = (next: Int32Array, i: number) => {
    while (next[i] !== i) {
      next[i] = next[next[i]];
      i = next[i];
    }
    return i;
  };
  const preferredOf = new Map<string, string>();
  for (const out of withdrawals) {
    const window = windows.get(out.id);
    if (!window) continue;
    const { side, lo, hi } = window;
    let next = nextFree.get(side);
    if (!next) {
      next = Int32Array.from({ length: side.rows.length + 1 }, (_, i) => i);
      nextFree.set(side, next);
    }
    for (let i = find(next, lo); i < hi; i = find(next, i + 1)) {
      const arrived = side.rows[i];
      if (arrived.accountId === out.accountId || isDismissed(out, arrived)) continue;
      preferredOf.set(out.id, arrived.id);
      next[i] = i + 1;
      break;
    }
  }

  const listed: TransferSuggestion[] = [];
  const suggestion = (out: CashRow, arrived: CashRow): TransferSuggestion => ({
    out,
    in: arrived,
    daysApart: daysBetween(out.date, arrived.date),
    preferred: preferredOf.get(out.id) === arrived.id,
    alternatives: (uses.get(out.id) ?? 1) - 1 + (uses.get(arrived.id) ?? 1) - 1
  });
  for (const out of withdrawals) {
    if (listed.length >= limit) break;
    const window = windows.get(out.id);
    if (!window) continue;
    if (opts.preferredOnly) {
      const id = preferredOf.get(out.id);
      const arrived = id === undefined ? undefined : window.side.rows.slice(window.lo, window.hi).find((row) => row.id === id);
      if (arrived) listed.push(suggestion(out, arrived));
      continue;
    }
    for (let i = window.lo; i < window.hi && listed.length < limit; i++) {
      const arrived = window.side.rows[i];
      if (arrived.accountId === out.accountId || isDismissed(out, arrived)) continue;
      listed.push(suggestion(out, arrived));
    }
  }
  return { listed, total, toReview: preferredOf.size };
}

/** Whether a withdrawal and a deposit are a candidate pair (before dismissals and links). */
function isCandidate(out: CashRow, arrived: CashRow, maxDays: number): boolean {
  return (
    arrived.accountId !== out.accountId &&
    amountKey(arrived) === amountKey(out) &&
    arrived.date >= out.date &&
    arrived.date <= addDays(out.date, maxDays)
  );
}

/** Every suggestion, as `findTransferPairs` lists them (for small inputs and tests). */
export function suggestTransferPairs(rows: readonly CashRow[], opts: Omit<SuggestionOptions, "limit" | "preferredOnly"> = {}): TransferSuggestion[] {
  return findTransferPairs(rows, opts).listed;
}

// ---------------------------------------------------------------------------
// Review: the user's decisions against the ledger
// ---------------------------------------------------------------------------

type DecisionLike = Pick<VaultTransferDecision, "id" | "kind" | "createdAt" | "out" | "in">;

export type LinkReview = {
  decision: DecisionLike;
  /** Null when the ledger no longer holds the row (rolled back and not re-imported). */
  out: CashRow | null;
  in: CashRow | null;
  /** Why the valuation ignores the link, or null when its rows are one movement. */
  problem: TransferProblem | null;
};

export type TransferReview = {
  /** Every recorded link, in the order recorded, with its rows and whether it can apply. */
  links: LinkReview[];
  /** At most the limit asked for (`TRANSFER_SUGGESTION_LIMIT` by default). */
  suggestions: TransferSuggestion[];
  /** Every candidate pair, listed or not. */
  suggestionTotal: number;
  /** The preferred pairs: the count to review. */
  toReview: number;
  dismissed: number;
};

/**
 * The user's links checked against the ledger, and the suggestions left once linked rows and
 * dismissed pairs are taken out. A link applies only when both its rows are in the ledger and
 * still one movement (`transferPairProblem`); otherwise it is ignored, and the pair counts as
 * money out and in again until it is fixed or unlinked.
 */
export function reviewTransfers(
  rows: readonly CashRow[],
  decisions: readonly DecisionLike[],
  opts: { maxDays?: number; limit?: number; preferredOnly?: boolean } = {}
): TransferReview {
  const byKey = new Map(rows.map((row) => [rowKey(row), row]));
  const linked = new Set<string>();
  const dismissed = new Map<string, readonly [TransferRowName, TransferRowName]>();
  const links: LinkReview[] = [];
  for (const decision of decisions) {
    if (decision.kind === TransferDecisionKind.DISMISSAL) {
      dismissed.set(pairKey(decision.out, decision.in), [decision.out, decision.in]);
      continue;
    }
    const out = byKey.get(rowKey(decision.out)) ?? null;
    const arrived = byKey.get(rowKey(decision.in)) ?? null;
    let problem: TransferProblem | null = !out ? "OUT_ROW_MISSING" : !arrived ? "IN_ROW_MISSING" : transferPairProblem(out, arrived);
    // The database refuses a row as an end of two links; checked here too, first link wins.
    if (!problem && (linked.has(rowKey(decision.out)) || linked.has(rowKey(decision.in)))) problem = "ROW_IN_ANOTHER_LINK";
    linked.add(rowKey(decision.out));
    linked.add(rowKey(decision.in));
    links.push({ decision, out, in: arrived, problem });
  }
  const found = findTransferPairs(rows, { maxDays: opts.maxDays, linked, dismissed: [...dismissed.values()], limit: opts.limit ?? TRANSFER_SUGGESTION_LIMIT, preferredOnly: opts.preferredOnly });
  return { links, suggestions: found.listed, suggestionTotal: found.total, toReview: found.toReview, dismissed: dismissed.size };
}

/** The links the valuation may apply, by transaction id (the engine's input). */
export function applicableLinks(review: TransferReview): Array<{ linkId: string; outTransactionId: string; inTransactionId: string }> {
  return review.links
    .filter((link): link is LinkReview & { out: CashRow; in: CashRow } => link.problem === null && link.out !== null && link.in !== null)
    .map((link) => ({ linkId: link.decision.id, outTransactionId: link.out.id, inTransactionId: link.in.id }));
}

// ---------------------------------------------------------------------------
// Recording decisions
// ---------------------------------------------------------------------------

/** At most this many pairs or links in each list of one request. */
export const MAX_TRANSFER_DECISIONS_PER_REQUEST = 100;

/** The one transaction that records a request's decisions: as long as one ledger transaction may wait and run. */
export const TRANSFER_TRANSACTION_LIMITS = { maxWaitMs: 5_000, timeoutMs: 30_000 } as const;

export type TransferPairRequest = { outTransactionId: string; inTransactionId: string };
export type TransferDecisionRequest = { approve: TransferPairRequest[]; dismiss: TransferPairRequest[]; unlink: string[] };
/** What was recorded; `undismissed` counts approved pairs whose earlier dismissal the link replaced. */
export type TransferDecisionOutcome = { linked: number; dismissed: number; unlinked: number; undismissed: number };

/** Test seams: `afterRead` runs once the named rows are read, `afterLock` once their accounts are locked. */
export type TransferRecordHooks = { afterRead?: () => Promise<void> | void; afterLock?: () => Promise<void> | void };

function statusError(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

function endOf(row: VaultTransaction): TransferEnd {
  return { accountId: row.accountId, dedupKey: row.dedupKey, tradeDate: row.tradeDate, currency: row.currency, amount: row.amount };
}

/**
 * Records the user's decisions in one transaction, all or none: unlinks first (so a pair can be
 * unlinked and another linked, or the same pair unlinked and dismissed, in one request), then
 * links, then dismissals. Only the ids are taken from the caller: each row is read back for this
 * user and checked, and the decision is written from what the database holds. A row of another
 * user is "not found" (404); a pair that is not one movement, or a row that is already an end of
 * a link, is refused (409).
 *
 * One decision per pair. Approving a pair the user dismissed replaces the dismissal: the later
 * decision is the user's word, and it is how a dismissal is undone. Dismissing a pair that is a
 * recorded link is refused (409): a linked pair is never offered for review, so such a request
 * comes from a page that is out of date, and it must not silently undo a link. Unlink it first.
 *
 * The rows' accounts are locked before the rows are read again and anything is written
 * (`lockTransferAccounts`), so this never interleaves with deleting one of those accounts, nor
 * with another request deciding about the same pair. The caller rebuilds the valuation
 * afterwards (`rebuildAfterLedgerChange`).
 */
export async function recordTransferDecisions(
  prisma: PrismaClient,
  vault: VaultContext,
  request: TransferDecisionRequest,
  hooks: TransferRecordHooks = {}
): Promise<TransferDecisionOutcome> {
  for (const list of [request.approve, request.dismiss, request.unlink]) {
    if (list.length > MAX_TRANSFER_DECISIONS_PER_REQUEST) throw statusError(`At most ${MAX_TRANSFER_DECISIONS_PER_REQUEST} decisions of each kind per request`, 400);
  }
  const approvedRows = request.approve.flatMap((pair) => [pair.outTransactionId, pair.inTransactionId]);
  if (new Set(approvedRows).size !== approvedRows.length) throw statusError("A row can be an end of one transfer only", 409);
  const approvedPairs = new Set(request.approve.map((pair) => `${pair.outTransactionId}>${pair.inTransactionId}`));
  if (request.dismiss.some((pair) => approvedPairs.has(`${pair.outTransactionId}>${pair.inTransactionId}`))) {
    throw statusError("A pair cannot be approved and dismissed at once", 400);
  }
  const named = [...approvedRows, ...request.dismiss.flatMap((pair) => [pair.outTransactionId, pair.inTransactionId])];

  return prisma.$transaction(async (tx) => {
    const notFound = () => statusError("A row of this pair was not found", 404);
    const first = await getTransactions(tx, vault, named);
    if (named.some((id) => !first.has(id))) throw notFound();
    await hooks.afterRead?.();
    // Lock the accounts, then read the rows again: a rollback or an account deletion that
    // committed meanwhile is seen, and none can commit until this transaction does.
    const accountIds = [...new Set([...first.values()].map((row) => row.accountId))];
    const locked = await lockTransferAccounts(tx, vault, accountIds);
    if (accountIds.some((id) => !locked.has(id))) throw notFound();
    await hooks.afterLock?.();
    const rows = await getTransactions(tx, vault, named);
    if (named.some((id) => rows.get(id)?.accountId !== first.get(id)!.accountId)) throw notFound();

    const checked = (pairs: TransferPairRequest[]) =>
      pairs.map((pair) => {
        const out = rows.get(pair.outTransactionId)!;
        const arrived = rows.get(pair.inTransactionId)!;
        const problem = transferPairProblem(out, arrived);
        if (problem) throw statusError(`These rows are not one transfer: ${TRANSFER_PROBLEM_TEXT[problem]}`, 409);
        return { out: endOf(out), in: endOf(arrived) };
      });
    const links = checked(request.approve);
    const dismissals = checked(request.dismiss);
    const unlinked = await deleteTransferDecisions(tx, vault, TransferDecisionKind.LINK, request.unlink);
    if (unlinked !== new Set(request.unlink).size) throw statusError("A recorded transfer to unlink was not found", 404);

    const replaced: string[] = [];
    for (const pair of links) {
      const { dismissalId } = await findPairDecisions(tx, vault, pair.out, pair.in);
      if (dismissalId) replaced.push(dismissalId);
    }
    const undismissed = await deleteTransferDecisions(tx, vault, TransferDecisionKind.DISMISSAL, replaced);
    const linked = await insertTransferLinks(tx, vault, links);
    for (const pair of dismissals) {
      if ((await findPairDecisions(tx, vault, pair.out, pair.in)).linkId) {
        throw statusError("This pair is a recorded transfer; unlink it before marking it as not a transfer", 409);
      }
    }
    const dismissed = await insertTransferDismissals(tx, vault, dismissals);
    return { linked: linked.length, dismissed: dismissed.length, unlinked, undismissed };
  }, { maxWait: TRANSFER_TRANSACTION_LIMITS.maxWaitMs, timeout: TRANSFER_TRANSACTION_LIMITS.timeoutMs });
}

/**
 * Links every preferred suggestion (one per row), however many: the review is made without a
 * limit, and the pairs are recorded a request's worth at a time, each in its own transaction.
 * For the host script; the caller rebuilds the valuation once afterwards. A pair decided
 * meanwhile by another request stops it with that request's refusal; what was recorded before
 * stays recorded.
 */
export async function linkPreferredTransfers(
  prisma: PrismaClient,
  vault: VaultContext,
  rows: readonly CashRow[],
  decisions: readonly DecisionLike[]
): Promise<TransferDecisionOutcome> {
  const review = reviewTransfers(rows, decisions, { limit: Number.POSITIVE_INFINITY, preferredOnly: true });
  const approve = review.suggestions.map((s) => ({ outTransactionId: s.out.id, inTransactionId: s.in.id }));
  const total: TransferDecisionOutcome = { linked: 0, dismissed: 0, unlinked: 0, undismissed: 0 };
  for (let i = 0; i < approve.length; i += MAX_TRANSFER_DECISIONS_PER_REQUEST) {
    const outcome = await recordTransferDecisions(prisma, vault, { approve: approve.slice(i, i + MAX_TRANSFER_DECISIONS_PER_REQUEST), dismiss: [], unlink: [] });
    total.linked += outcome.linked;
    total.undismissed += outcome.undismissed;
  }
  return total;
}
