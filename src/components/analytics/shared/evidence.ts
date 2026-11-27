/**
 * Wording for the valuation evidence strip (DESIGN_SPEC "Valuation evidence"). Pure.
 * Keeps three things separate: computed price coverage for this scope and date, broker
 * reconciliation evidence, and operational sync state.
 */
import type { TrustAccountRow, TrustSummary } from "@/lib/analytics/types";
import { formatCount, formatInstant, formatLocalDate, formatWeight, plural, type Tone } from "@/lib/ui/format";

export type EvidenceItem = { key: string; icon: string; text: string; tone: Tone | "warn" };

/** "Prices at 20 Nov 2026": the closing date the coverage describes (UX review item 3). */
export function coverageDateText(trust: TrustSummary): string | null {
  return trust.coverage.asOf ? `Prices at ${formatLocalDate(trust.coverage.asOf)}` : null;
}

/**
 * Price coverage for this scope on the date being analysed, labelled with that date:
 * "Prices at 31 Dec 2023 · 99.5% market-priced".
 */
export function coverageItem(trust: TrustSummary): EvidenceItem {
  const c = trust.coverage;
  const at = coverageDateText(trust);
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

/** Sync state in the existing sync panel's vocabulary. */
export function syncText(sync: Pick<TrustSummary["sync"], "jobState" | "latestRunStatus" | "connectionStatus" | "providerHistoryPending" | "latestAttemptAt" | "lastSyncedAt">, allManual: boolean): { text: string; tone: Tone | "warn" } {
  if (sync.jobState === "queued") return { text: "Sync queued", tone: "neutral" };
  if (sync.jobState === "running" || sync.latestRunStatus === "RUNNING") return { text: "Syncing…", tone: "neutral" };
  if (sync.connectionStatus === "DISABLED") return { text: "Sync disabled", tone: "warn" };
  if (sync.connectionStatus === "BROKEN") return { text: "Connection needs attention", tone: "loss" };
  if (sync.jobState === "failed" || sync.latestRunStatus === "FAILED") return { text: "Last sync failed", tone: "loss" };
  if (sync.latestRunStatus === "PARTIAL") return { text: "Last sync needs review", tone: "warn" };
  if (sync.providerHistoryPending) return { text: "Waiting for initial history", tone: "warn" };
  if (sync.connectionStatus === null && allManual) return { text: "Manual imports only", tone: "neutral" };
  if (sync.latestRunStatus === "SUCCEEDED") return { text: "Sync complete", tone: "neutral" };
  if (!sync.latestAttemptAt && !sync.lastSyncedAt) return { text: "Not synced yet", tone: "neutral" };
  return { text: "Sync status unknown", tone: "neutral" };
}

export function syncItem(trust: TrustSummary): EvidenceItem {
  const allManual = trust.accounts.length > 0 && trust.accounts.every((a) => a.isManual);
  const { text, tone } = syncText(trust.sync, allManual);
  return { key: "sync", icon: "", text, tone };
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

/** The collapsed strip's items, in order: coverage at the analysed date, then operational state. */
export function evidenceSummary(trust: TrustSummary): EvidenceItem[] {
  const valuation = valuationText(trust);
  return [
    coverageItem(trust),
    ...(valuation ? [{ key: "valuation", icon: "", text: valuation, tone: (trust.valuation.state === "FAILED" ? "loss" : trust.valuation.state === "STALE" ? "warn" : "neutral") as EvidenceItem["tone"] }] : []),
    reconciliationItem(trust),
    syncItem(trust)
  ];
}

/** One account's sync column. */
export function accountSyncText(account: TrustAccountRow): string {
  if (account.isManual) return "Manual imports";
  const { text } = syncText(
    {
      jobState: null,
      latestRunStatus: account.latestRunStatus,
      connectionStatus: account.connectionStatus,
      providerHistoryPending: account.providerHistoryPending,
      latestAttemptAt: account.latestAttemptAt,
      lastSyncedAt: account.lastSyncedAt
    },
    false
  );
  return text;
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
