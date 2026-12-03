/**
 * The Reconciliation page's "Transfers between your accounts" section: the user's suggestions
 * and recorded links, computed fresh from the ledger and the decisions in this request (so a
 * decision just recorded shows at once), with the stored build's word on which links it could
 * not value. Display data only: dates, account names, amounts, and row ids for the actions.
 */
import type { PrismaClient } from "@prisma/client";
import { toLocalDate } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import { loadTransferDecisions, type LoadedTransaction } from "@/lib/ledger/loader";
import { cashRowsOf, reviewTransfers, suggestionCount, TRANSFER_PROBLEM_TEXT, type CashRow } from "@/lib/ledger/transfer-links";
import { log, safeError } from "@/lib/log";
import { loadValuationSettings } from "@/lib/valuation/inputs";
import { readStoredTransferSummary } from "@/lib/valuation/snapshot-store";
import type { VaultContext } from "@/lib/vault/context";
import type { TransferEnd } from "@/lib/vault/repos/transfer-decisions";

/** At most this many suggestions and this many links are listed; the counts stay exact. */
export const TRANSFER_SECTION_MAX_ROWS = 500;

type Leg = { date: LocalDate; account: string };

export type TransferSuggestionView = {
  outTransactionId: string;
  inTransactionId: string;
  out: Leg;
  in: Leg;
  currency: string;
  /** The amount moved, positive, as decimal text. */
  amount: string;
  daysApart: number;
  preferred: boolean;
  alternatives: number;
};

export type TransferLinkView = {
  id: string;
  out: Leg;
  in: Leg;
  currency: string;
  amount: string;
  /** Null when the link applies; otherwise why it is ignored. */
  problem: string | null;
};

export type TransferSection = {
  suggestions: TransferSuggestionView[];
  toReview: number;
  suggestionCount: number;
  links: TransferLinkView[];
  linkCount: number;
  notApplied: number;
  dismissed: number;
};

export async function loadTransferSection(
  prisma: PrismaClient,
  vault: VaultContext,
  ledger: readonly LoadedTransaction[],
  accountNames: ReadonlyMap<string, string>
): Promise<TransferSection> {
  const [{ timeZone }, decisions, stored] = await Promise.all([
    loadValuationSettings(prisma, vault.userId),
    loadTransferDecisions(prisma, vault),
    readStoredTransferSummary(prisma, vault).catch((error: unknown) => {
      // Only the "could not value" word comes from the build; the section stands without it.
      log.error("transfers.section_summary_failed", { userId: vault.userId, error: safeError(error) });
      return null;
    })
  ]);
  const review = reviewTransfers(cashRowsOf(ledger, timeZone), decisions);
  const notValued = new Set((stored?.notApplied ?? []).filter((n) => n.problem === "NOT_VALUED").map((n) => n.linkId));
  const account = (id: string) => accountNames.get(id) ?? "Unknown account";
  const legOfRow = (row: CashRow): Leg => ({ date: row.date, account: account(row.accountId) });
  const legOfEnd = (end: TransferEnd): Leg => ({ date: toLocalDate(end.tradeDate, timeZone), account: account(end.accountId) });

  const links: TransferLinkView[] = review.links.map((link) => {
    const problem = link.problem ?? (notValued.has(link.decision.id) ? "NOT_VALUED" : null);
    const amount = (link.in ?? link.out)?.amount.abs() ?? link.decision.in.amount.abs();
    return {
      id: link.decision.id,
      out: link.out ? legOfRow(link.out) : legOfEnd(link.decision.out),
      in: link.in ? legOfRow(link.in) : legOfEnd(link.decision.in),
      currency: (link.out ?? link.in)?.currency ?? link.decision.out.currency,
      amount: amount.toFixed(),
      problem: problem ? TRANSFER_PROBLEM_TEXT[problem] : null
    };
  });

  return {
    suggestions: review.suggestions.slice(0, TRANSFER_SECTION_MAX_ROWS).map((s) => ({
      outTransactionId: s.out.id,
      inTransactionId: s.in.id,
      out: legOfRow(s.out),
      in: legOfRow(s.in),
      currency: s.out.currency,
      amount: s.in.amount.toFixed(),
      daysApart: s.daysApart,
      preferred: s.preferred,
      alternatives: s.alternatives
    })),
    toReview: suggestionCount(review.suggestions),
    suggestionCount: review.suggestions.length,
    // Links that do not apply first, so they are seen.
    links: [...links.filter((l) => l.problem), ...links.filter((l) => !l.problem)].slice(0, TRANSFER_SECTION_MAX_ROWS),
    linkCount: links.length,
    notApplied: links.filter((l) => l.problem).length,
    dismissed: review.dismissed
  };
}
