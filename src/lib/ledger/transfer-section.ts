/**
 * The Reconciliation page's "Transfers between your accounts" section: the user's suggestions
 * and recorded links, computed fresh from the ledger and the decisions in this request (so a
 * decision just recorded shows at once), with the stored build's word on which links its
 * figures apply. Display data only: dates, account names, amounts, and row ids for the actions.
 */
import type { PrismaClient } from "@prisma/client";
import { toLocalDate } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import type { Decimal } from "@/lib/decimal";
import { loadTransferDecisions, type LoadedTransaction } from "@/lib/ledger/loader";
import { cashRowsOf, reviewTransfers, TRANSFER_PROBLEM_TEXT, type CashRow, type LinkReview, type TransferAccount } from "@/lib/ledger/transfer-links";
import { log, safeError } from "@/lib/log";
import { loadValuationSettings } from "@/lib/valuation/inputs";
import { readStoredTransfers, type AppliedTransfer, type StoredTransfers } from "@/lib/valuation/snapshot-store";
import { transferLegsDigest } from "@/lib/valuation/transfer-legs";
import type { VaultContext } from "@/lib/vault/context";
import type { TransferEnd } from "@/lib/vault/repos/transfer-decisions";

/** By default at most this many suggestions and this many links are listed; the counts stay exact. */
export const TRANSFER_SECTION_MAX_ROWS = 500;

/** The accounts the section names and settles rows with. */
export type TransferSectionAccount = TransferAccount & { id: string; name: string };

/**
 * One end of a pair: its day, its account, the amount and currency the row states (positive,
 * exact decimal text), and the cash it settled (`settled`: what two ends of a transfer must agree
 * on; it differs from the stated figures when a broker converted the row at its own rate). A row
 * that is gone shows what it stated when the link was recorded, and no settled cash.
 */
export type TransferLeg = { date: LocalDate; account: string; amount: string; currency: string; settled: { amount: string; currency: string } | null };
type Leg = TransferLeg;

export type TransferSuggestionView = {
  outTransactionId: string;
  inTransactionId: string;
  out: Leg;
  in: Leg;
  currency: string;
  /** The amount moved, positive, as exact decimal text. */
  amount: string;
  daysApart: number;
  preferred: boolean;
  alternatives: number;
};

/**
 * Where a recorded link stands:
 * - `APPLIED`: its rows are one movement now, and the stored build's figures apply it to these
 *   very legs (the same accounts, days, and settled money);
 * - `NOT_APPLIED`: its rows are not one movement now (`problem` says why), or the stored build
 *   could not value it;
 * - `PENDING`: its rows are one movement, but the stored build was made without it, or applied
 *   it to other legs (it was recorded since, or the ledger changed since: a rollback and
 *   re-import keeps a row's name and can change its amount): the figures do not apply it as
 *   shown yet;
 * - `UNAVAILABLE`: there is no stored build, or it could not be read.
 */
export type TransferLinkStatus = "APPLIED" | "NOT_APPLIED" | "PENDING" | "UNAVAILABLE";

export type TransferLinkView = {
  id: string;
  out: Leg;
  in: Leg;
  /**
   * The link's amount and currency when both rows settled the same cash (or, with a row gone,
   * both legs as shown agree); otherwise null, and each leg shows its own settled cash beside
   * what it states (a row that is gone shows what it was when the link was recorded).
   */
  currency: string | null;
  amount: string | null;
  status: TransferLinkStatus;
  /** Why the link is not applied (`NOT_APPLIED`), else null. */
  problem: string | null;
};

export type TransferSection = {
  suggestions: TransferSuggestionView[];
  toReview: number;
  suggestionCount: number;
  links: TransferLinkView[];
  linkCount: number;
  notApplied: number;
  /** Links whose rows match but which the stored build's figures do not apply yet, or cannot say. */
  pending: number;
  dismissed: number;
};

/** A positive amount as exact decimal text: every place the ledger holds, and at least two. */
export function exactAmount(amount: Decimal): string {
  const value = amount.abs();
  return value.toFixed(Math.max(2, value.decimalPlaces()));
}

/**
 * Whether the stored build applied a link to exactly these rows as they are now: the digest the
 * build stored of both legs (each one's account, own ledger day, and exact settled cash) equals
 * the digest of the rows now. The rounded figures and the days the legs were applied on are not
 * compared: neither survives the snapshot as the ledger holds it. A build without the digest
 * (engine version 9 or earlier) never shows a link as applied: it may have checked only one leg.
 */
function appliedAsShown(applied: AppliedTransfer, out: CashRow | null, arrived: CashRow | null): boolean {
  if (!out || !arrived || applied.legs === undefined) return false;
  return applied.legs === transferLegsDigest(out, arrived);
}

/** A link's status from the fresh review and from what the stored build applied. */
export function linkStatus(link: Pick<LinkReview, "decision" | "problem" | "out" | "in">, stored: StoredTransfers | null | "unreadable"): { status: TransferLinkStatus; problem: string | null } {
  if (link.problem) return { status: "NOT_APPLIED", problem: TRANSFER_PROBLEM_TEXT[link.problem] };
  if (stored === null || stored === "unreadable" || !stored.summary) return { status: "UNAVAILABLE", problem: null };
  const applied = stored.applied.get(link.decision.id);
  // Applied by id is not enough: the build may have applied the link to other amounts.
  if (applied) return appliedAsShown(applied, link.out, link.in) ? { status: "APPLIED", problem: null } : { status: "PENDING", problem: null };
  // The build saw the link with its rows matching and could not value a leg.
  if (stored.summary.notApplied.some((n) => n.linkId === link.decision.id && n.problem === "NOT_VALUED")) {
    return { status: "NOT_APPLIED", problem: TRANSFER_PROBLEM_TEXT.NOT_VALUED };
  }
  return { status: "PENDING", problem: null };
}

const STATUS_ORDER: Record<TransferLinkStatus, number> = { NOT_APPLIED: 0, PENDING: 1, UNAVAILABLE: 2, APPLIED: 3 };

/**
 * The section. `linkLimit` and `suggestionLimit` bound the links and the suggestions listed
 * (each `TRANSFER_SECTION_MAX_ROWS` by default); the counts are whole whatever they are, and a
 * suggestion limit of zero lists none and builds none (the host script's `list`).
 */
export async function loadTransferSection(
  prisma: PrismaClient,
  vault: VaultContext,
  ledger: readonly LoadedTransaction[],
  accountList: readonly TransferSectionAccount[],
  opts: { linkLimit?: number; suggestionLimit?: number } = {}
): Promise<TransferSection> {
  const linkLimit = opts.linkLimit ?? TRANSFER_SECTION_MAX_ROWS;
  const suggestionLimit = opts.suggestionLimit ?? TRANSFER_SECTION_MAX_ROWS;
  const accounts = new Map(accountList.map((a) => [a.id, a]));
  const [{ timeZone }, decisions, stored] = await Promise.all([
    loadValuationSettings(prisma, vault.userId),
    loadTransferDecisions(prisma, vault),
    readStoredTransfers(prisma, vault).catch((error: unknown): "unreadable" => {
      // The section stands without the build; its links then say the valuation is unavailable.
      log.error("transfers.section_summary_failed", { userId: vault.userId, error: safeError(error) });
      return "unreadable";
    })
  ]);
  const review = reviewTransfers(cashRowsOf(ledger, timeZone, accounts), decisions, { limit: suggestionLimit });
  const account = (id: string) => accounts.get(id)?.name ?? "Unknown account";
  const legOfRow = (row: CashRow): Leg => ({
    date: row.date,
    account: account(row.accountId),
    amount: exactAmount(row.amount),
    currency: row.currency,
    settled: { amount: exactAmount(row.settled.amount), currency: row.settled.currency }
  });
  const legOfEnd = (end: TransferEnd): Leg => ({ date: toLocalDate(end.tradeDate, timeZone), account: account(end.accountId), amount: exactAmount(end.amount), currency: end.currency, settled: null });

  const links: TransferLinkView[] = review.links.map((link) => {
    const out = link.out ? legOfRow(link.out) : legOfEnd(link.decision.out);
    const arrived = link.in ? legOfRow(link.in) : legOfEnd(link.decision.in);
    // One amount when both ends agree: both rows moved the same cash (their settled legs), or,
    // with a row gone, the legs as shown; otherwise each leg shows its own.
    let agreed: { currency: string; amount: string } | null = null;
    if (link.out && link.in) {
      const [a, b] = [link.out.settled, link.in.settled];
      if (a.currency === b.currency && a.amount.abs().eq(b.amount.abs())) agreed = { currency: a.currency, amount: exactAmount(a.amount) };
    } else if (out.currency === arrived.currency && out.amount === arrived.amount) {
      agreed = { currency: out.currency, amount: out.amount };
    }
    return { id: link.decision.id, out, in: arrived, currency: agreed?.currency ?? null, amount: agreed?.amount ?? null, ...linkStatus(link, stored) };
  });

  return {
    suggestions: review.suggestions.slice(0, suggestionLimit).map((s) => ({
      outTransactionId: s.out.id,
      inTransactionId: s.in.id,
      out: legOfRow(s.out),
      in: legOfRow(s.in),
      // The money moved, as both rows settled it.
      currency: s.in.settled.currency,
      amount: exactAmount(s.in.settled.amount),
      daysApart: s.daysApart,
      preferred: s.preferred,
      alternatives: s.alternatives
    })),
    toReview: review.toReview,
    suggestionCount: review.suggestionTotal,
    // Links that do not apply first, then those the figures do not include yet, so they are seen.
    links: links
      .map((link, index) => ({ link, index }))
      .sort((a, b) => STATUS_ORDER[a.link.status] - STATUS_ORDER[b.link.status] || a.index - b.index)
      .slice(0, linkLimit)
      .map(({ link }) => link),
    linkCount: links.length,
    notApplied: links.filter((l) => l.status === "NOT_APPLIED").length,
    pending: links.filter((l) => l.status === "PENDING" || l.status === "UNAVAILABLE").length,
    dismissed: review.dismissed
  };
}
