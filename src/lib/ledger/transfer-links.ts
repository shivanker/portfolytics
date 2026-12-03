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

/** A deposit or withdrawal of the ledger, as transfer detection reads it. */
export type CashRow = {
  id: string;
  accountId: string;
  type: "DEPOSIT" | "WITHDRAWAL";
  /** The row's trade date as a calendar day in the user's time zone. */
  date: LocalDate;
  tradeDate: Date;
  currency: string;
  /** As the ledger holds it: positive for a deposit, negative for a withdrawal. */
  amount: Decimal;
  dedupKey: string;
};

type LedgerRow = { id: string; accountId: string; type: string; tradeDate: Date; currency: string; amount: Decimal; dedupKey: string };

/** The ledger's deposits and withdrawals, in ledger order. */
export function cashRowsOf(rows: readonly LedgerRow[], timeZone: string): CashRow[] {
  const out: CashRow[] = [];
  for (const row of rows) {
    if (row.type !== "DEPOSIT" && row.type !== "WITHDRAWAL") continue;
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

const byDateThenId = (a: CashRow, b: CashRow) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Pairs that look like one movement of money: a withdrawal, and a deposit of the same amount in
 * the same currency into a different account, dated from the withdrawal's day to `maxDays`
 * after it. Rows that are already an end of a recorded link are left out, and so is every pair
 * the user dismissed (each row may still pair with another). Every candidate is listed, ordered
 * by the withdrawal (date, then id) and then the deposit.
 */
export function suggestTransferPairs(
  rows: readonly CashRow[],
  opts: { maxDays?: number; linked?: ReadonlySet<string>; dismissed?: ReadonlySet<string> } = {}
): TransferSuggestion[] {
  const maxDays = opts.maxDays ?? TRANSFER_SUGGESTION_MAX_DAYS;
  const free = rows.filter((row) => !opts.linked?.has(rowKey(row)));
  const deposits = free.filter((row) => row.type === "DEPOSIT" && row.amount.gt(0)).sort(byDateThenId);
  const withdrawals = free.filter((row) => row.type === "WITHDRAWAL" && row.amount.lt(0)).sort(byDateThenId);
  const candidates: Array<{ out: CashRow; in: CashRow }> = [];
  for (const out of withdrawals) {
    const latest = addDays(out.date, maxDays);
    for (const row of deposits) {
      if (row.date < out.date || row.date > latest) continue;
      if (row.accountId === out.accountId || row.currency !== out.currency || !row.amount.eq(out.amount.negated())) continue;
      if (opts.dismissed?.has(pairKey(out, row))) continue;
      candidates.push({ out, in: row });
    }
  }
  // The default choice: each withdrawal, oldest first, takes the oldest deposit still free.
  const taken = new Set<string>();
  const preferred = new Set<number>();
  let previousOut: string | null = null;
  let outMatched = false;
  candidates.forEach((candidate, index) => {
    if (candidate.out.id !== previousOut) {
      previousOut = candidate.out.id;
      outMatched = false;
    }
    if (outMatched || taken.has(candidate.in.id)) return;
    taken.add(candidate.in.id);
    outMatched = true;
    preferred.add(index);
  });
  const uses = new Map<string, number>();
  for (const c of candidates) for (const id of [c.out.id, c.in.id]) uses.set(id, (uses.get(id) ?? 0) + 1);
  return candidates.map((c, index) => ({
    out: c.out,
    in: c.in,
    daysApart: daysBetween(c.out.date, c.in.date),
    preferred: preferred.has(index),
    alternatives: (uses.get(c.out.id) ?? 1) - 1 + (uses.get(c.in.id) ?? 1) - 1
  }));
}

/** The number of possible transfers to review: the suggestions a one-to-one matching would choose. */
export function suggestionCount(suggestions: readonly TransferSuggestion[]): number {
  return suggestions.filter((s) => s.preferred).length;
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
  suggestions: TransferSuggestion[];
  dismissed: number;
};

/**
 * The user's links checked against the ledger, and the suggestions left once linked rows and
 * dismissed pairs are taken out. A link applies only when both its rows are in the ledger and
 * still one movement (`transferPairProblem`); otherwise it is ignored, and the pair counts as
 * money out and in again until it is fixed or unlinked.
 */
export function reviewTransfers(rows: readonly CashRow[], decisions: readonly DecisionLike[], opts: { maxDays?: number } = {}): TransferReview {
  const byKey = new Map(rows.map((row) => [rowKey(row), row]));
  const linked = new Set<string>();
  const dismissed = new Set<string>();
  const links: LinkReview[] = [];
  for (const decision of decisions) {
    if (decision.kind === TransferDecisionKind.DISMISSAL) {
      dismissed.add(pairKey(decision.out, decision.in));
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
  return { links, suggestions: suggestTransferPairs(rows, { maxDays: opts.maxDays, linked, dismissed }), dismissed: dismissed.size };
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
