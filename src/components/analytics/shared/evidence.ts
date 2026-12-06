/**
 * Wording for the valuation evidence strip (DESIGN_SPEC "Valuation evidence"). Pure.
 * Keeps three things separate: computed price coverage for this scope and date, the state of
 * the latest valuation build, and broker reconciliation evidence.
 */
import type { TrustAccountRow, TrustSummary } from "@/lib/analytics/types";
import { formatCount, formatInstant, formatLocalDate, formatWeight, plural, transfersToReviewText, type Tone } from "@/lib/ui/format";

export type EvidenceItem = { key: string; icon: string; text: string; tone: Tone | "warn" };

/** What the page is doing by itself as the strip renders (WP30). */
export type EvidenceOptions = {
  /** The page is refreshing its prices or rebuilding its valuation; it refreshes in place when done. */
  updating?: boolean;
};

/**
 * "Prices at 20 Nov 2026": the closing date the coverage describes (UX review item 3); while the
 * page refreshes its prices, "Prices at 20 Nov 2026 · updating" (the new date replaces it after).
 */
export function coverageDateText(trust: TrustSummary, options: EvidenceOptions = {}): string | null {
  const at = trust.coverage.asOf ? `Prices at ${formatLocalDate(trust.coverage.asOf)}` : null;
  if (!options.updating) return at;
  return at ? `${at} · updating` : "Prices updating";
}

/**
 * Price coverage for this scope on the date being analysed, labelled with that date:
 * "Prices at 31 Dec 2023 · 99.5% market-priced" ("Prices at 31 Dec 2023 · updating · 99.5%
 * market-priced" while the page refreshes its prices).
 */
export function coverageItem(trust: TrustSummary, options: EvidenceOptions = {}): EvidenceItem {
  const c = trust.coverage;
  const at = coverageDateText(trust, options);
  const label = (text: string) => (at ? `${at} · ${text}` : text);
  if (c.unpricedCount > 0) return { key: "coverage", icon: "◌", text: label(`${plural(c.unpricedCount, "holding")} without a usable price`), tone: "loss" };
  if (c.missingFxCurrencies.length > 0) return { key: "coverage", icon: "◌", text: label(`Missing ${c.missingFxCurrencies.join(", ")} exchange rate`), tone: "loss" };
  if (c.marketShare === null) return { key: "coverage", icon: "◉", text: label("No securities to price"), tone: "neutral" };
  // Never round a partly estimated portfolio up to "100.0%".
  const share = c.marketShare < 1 && c.marketShare > 0.9995 ? "99.9%" : formatWeight(c.marketShare, 1);
  return { key: "coverage", icon: "◉", text: label(`${share} market-priced`), tone: c.marketShare < 1 ? "warn" : "neutral" };
}

export function reconciliationItem(trust: TrustSummary): EvidenceItem {
  const r = trust.reconciliation;
  switch (r.status) {
    case "MATCHED":
      return { key: "reconciliation", icon: "✓", text: "Reconciliation matched", tone: "neutral" };
    case "MISMATCHED":
      return { key: "reconciliation", icon: "!", text: `${plural(r.mismatches, "reconciliation mismatch", "reconciliation mismatches")}`, tone: "loss" };
    case "STALE":
      return { key: "reconciliation", icon: "◷", text: "Broker evidence out of date", tone: "warn" };
    default:
      return { key: "reconciliation", icon: "–", text: "No broker evidence", tone: "neutral" };
  }
}

/**
 * The latest valuation build, an operational fact kept apart from the coverage date: its
 * state when it is not current, and its date when the page analyses an earlier close.
 * null when it is current and dated the same day as the coverage (nothing to add).
 */
export function valuationText(trust: TrustSummary): string | null {
  const v = trust.valuation;
  if (v.state === "NOT_BUILT") return "Valuation not built";
  const date = v.valuationDate ? `Latest valuation ${formatLocalDate(v.valuationDate)}` : "Latest valuation undated";
  if (v.state === "UPDATING") return `${date} · updating`;
  if (v.state === "STALE") return `${date} · out of date`;
  if (v.state === "FAILED") return `${date} · last build failed`;
  return v.valuationDate && v.valuationDate !== trust.coverage.asOf ? date : null;
}

/**
 * Transfers between the user's own accounts that need the user: possible transfers to review,
 * else recorded transfers the valuation could not apply. null when there are none.
 */
export function transfersItem(trust: TrustSummary): EvidenceItem | null {
  const t = trust.transfers;
  if (!t) return null;
  if (t.toReview > 0) return { key: "transfers", icon: "⇄", text: transfersToReviewText(t.toReview), tone: "warn" };
  if (t.notApplied > 0) return { key: "transfers", icon: "⇄", text: `${plural(t.notApplied, "recorded transfer", "recorded transfers")} not applied`, tone: "warn" };
  return null;
}

/** The collapsed strip's items, in order: coverage at the analysed date, then operational state. */
export function evidenceSummary(trust: TrustSummary, options: EvidenceOptions = {}): EvidenceItem[] {
  const valuation = valuationText(trust);
  const transfers = transfersItem(trust);
  return [
    coverageItem(trust, options),
    ...(valuation ? [{ key: "valuation", icon: "", text: valuation, tone: (trust.valuation.state === "FAILED" ? "loss" : trust.valuation.state === "STALE" ? "warn" : "neutral") as EvidenceItem["tone"] }] : []),
    reconciliationItem(trust),
    ...(transfers ? [transfers] : [])
  ];
}

export function accountEvidenceText(account: TrustAccountRow): string {
  switch (account.reconciliation) {
    case "MATCHED":
      return `Matched · ${formatInstant(account.evidenceAt, { withTime: false })}`;
    case "MISMATCHED":
      return `${plural(account.mismatches, "mismatch", "mismatches")} · ${formatInstant(account.evidenceAt, { withTime: false })}`;
    case "STALE":
      return `Out of date · ${formatInstant(account.evidenceAt, { withTime: false })}`;
    default:
      return "No broker evidence";
  }
}

/**
 * The example sentences for one valuation-issue group in the expanded strip: the engine's own
 * message (which names the instrument and date), or the instrument name and date before the
 * generic sentence for rows written without one, then how many more there are.
 */
export function issueExamples(issue: TrustSummary["issues"][number]): string[] {
  const lines = issue.examples.slice(0, 3).map((e) => {
    const message = e.message.trim();
    if (!e.name || message.includes(e.name)) return message;
    return `${e.name}${e.date ? ` (${formatLocalDate(e.date)})` : ""}: ${message}`;
  });
  if (issue.count > lines.length) lines.push(`and ${formatCount(issue.count - lines.length)} more`);
  return lines;
}
