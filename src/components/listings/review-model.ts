/**
 * Pure helpers of the instrument review page and the post-import step: filters, counts, and the
 * plain-English labels. No figure is computed here; every count comes from the server's rows.
 */
import type { InstrumentReviewPage, InstrumentReviewRow, ListingAlternative, ListingEvidence, ListingSummary } from "@/lib/listings/types";
import { plural } from "@/lib/ui/format";

export type ReviewFilter = "attention" | "open" | "closed" | "all";
export const REVIEW_FILTERS: readonly ReviewFilter[] = ["attention", "open", "closed", "all"];
export const FILTER_PARAM = "show";
/** Session storage key of the text filter (never in a URL: it would travel to the server's logs). */
export const SEARCH_STORAGE_KEY = "portfolytics:instrument-prices-search";

export const SOURCE_LABEL: Record<NonNullable<InstrumentReviewRow["listing"]>["source"], string> = {
  AUTOMATIC: "Automatic",
  ADMIN: "Set by an administrator",
  YOUR_CHOICE: "Your choice"
};

/** The default filter: what wants a look when anything does, else the open positions. */
export function defaultFilter(page: Pick<InstrumentReviewPage, "counts">): ReviewFilter {
  return page.counts.attention > 0 ? "attention" : "open";
}

export function cleanSearch(raw: string | null | undefined): string {
  return (raw ?? "").replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 80);
}

function matchesSearch(row: InstrumentReviewRow, search: string): boolean {
  const needle = search.trim().toLowerCase();
  if (!needle) return true;
  const haystack = [row.file.name, row.file.symbol, row.file.isin, row.listing?.symbol, ...row.accounts.map((account) => account.name)];
  return haystack.some((value) => value?.toLowerCase().includes(needle));
}

/**
 * The rows a filter shows. Rows the user changed in this visit (`keep`) stay where they are under
 * "Want a look", so a fixed row does not vanish from under the pointer.
 */
export function filterRows(rows: readonly InstrumentReviewRow[], filter: ReviewFilter, search: string, keep: ReadonlySet<string> = new Set()): InstrumentReviewRow[] {
  return rows.filter((row) => {
    if (!matchesSearch(row, search)) return false;
    switch (filter) {
      case "attention":
        return row.attention || keep.has(row.instrumentToken);
      case "open":
        return row.held;
      case "closed":
        return !row.held;
      case "all":
        return true;
    }
  });
}

export function tabCounts(rows: readonly InstrumentReviewRow[]): Record<ReviewFilter, number> {
  let attention = 0;
  let open = 0;
  for (const row of rows) {
    if (row.attention) attention++;
    if (row.held) open++;
  }
  return { attention, open, closed: rows.length - open, all: rows.length };
}

type Counts = InstrumentReviewPage["counts"];

/**
 * One row's contribution to the page's counts: an instrument the user holds counts once, in its
 * state; a closed position counts nowhere, as on the server (`countRows`).
 */
function contribution(row: InstrumentReviewRow): Counts {
  if (!row.held) return { total: 0, attention: 0, matched: 0, chosen: 0, noMarketPrice: 0, pending: 0 };
  return {
    total: 1,
    attention: row.attention ? 1 : 0,
    matched: row.state === "MATCHED" ? 1 : 0,
    chosen: row.state === "CHOSEN" ? 1 : 0,
    noMarketPrice: row.state === "NO_MARKET_PRICE" ? 1 : 0,
    pending: row.state === "PENDING" ? 1 : 0
  };
}

/** The server's counts after one row was replaced by the route's answer. */
export function countsAfterChange(counts: Counts, before: InstrumentReviewRow, after: InstrumentReviewRow): Counts {
  const a = contribution(before);
  const b = contribution(after);
  const keys = Object.keys(counts) as Array<keyof Counts>;
  return Object.fromEntries(keys.map((key) => [key, Math.max(0, counts[key] - a[key] + b[key])])) as Counts;
}

/** A short headline for a row whose state needs words beyond the evidence sentence. */
export function rowHeadline(row: InstrumentReviewRow): string | null {
  switch (row.reason) {
    case "PRICE_CHECK_FAILED":
      return "Your trade prices don’t match this listing";
    case "UNVERIFIED":
      return "Not yet checked against your trades";
    case "NO_LISTING":
      return "No listing found yet";
    case "LISTING_HAS_NO_PRICES":
      return "This listing has no usable prices";
    case "CHOSEN_LISTING_DISAGREES":
      return "Your choice, although your trade prices don’t match it";
    case "CHOSEN_LISTING_MISSING":
      return "The listing you chose has no stored prices yet";
    case null:
      break;
  }
  if (row.state === "PENDING") return "Still being matched";
  if (row.state === "NO_MARKET_PRICE") return "Valued from your own trade prices";
  return null;
}

/** The explanation shown when a row has no evidence sentence of its own. */
export function rowExplanation(row: InstrumentReviewRow): string | null {
  if (row.evidence) return null;
  if (row.state === "PENDING") return "Portfolytics looks for a listing after each import. Refresh in a minute to see it.";
  if (row.state === "NO_MARKET_PRICE") return row.choice?.kind === "NO_MARKET_DATA" ? "As you chose. Change it to price it from a listing instead." : "An administrator chose to value it from trade prices.";
  if (row.reason === "NO_LISTING") return "None of the listings found for its ISIN or ticker matched your trades, so it is valued from your own trade prices. Look one up by ticker or ISIN.";
  if (row.reason === "CHOSEN_LISTING_MISSING") return "It is valued from your trade prices until the listing’s prices arrive.";
  return null;
}

/** Whether a row offers one-click "Confirm": it wants a look and its current listing can be kept. */
export function canConfirm(row: InstrumentReviewRow): boolean {
  return row.attention && row.listing !== null && (row.reason === "UNVERIFIED" || row.reason === "PRICE_CHECK_FAILED");
}

/** Whether keeping this evidence's listing needs the user's acknowledgement first. */
export function needsAcknowledgement(evidence: ListingEvidence | null | undefined): boolean {
  return evidence?.outcome === "FAILED";
}

/** "HGEI.L · London Stock Exchange · GBp" (absent parts left out). */
export function listingLine(listing: { symbol: string; exchange: string | null; quoteCurrency: string | null }): string {
  return [listing.symbol, listing.exchange, listing.quoteCurrency].filter(Boolean).join(" · ");
}

/** "HGEI · XX0000000017 · GBP" from the file's identity. */
export function identityLine(row: InstrumentReviewRow): string {
  return [row.file.symbol, row.file.isin, row.file.currency].filter(Boolean).join(" · ");
}

/**
 * The listings the change panel offers besides the current one: the row's own alternatives, then
 * what checks, lookups, and suggestions added in this visit. A later answer for the same symbol
 * replaces the earlier one (its evidence is fresher). The current listing is left out.
 */
export function mergeAlternatives(row: InstrumentReviewRow, extra: readonly ListingAlternative[]): ListingAlternative[] {
  const bySymbol = new Map<string, ListingAlternative>();
  for (const alternative of [...row.alternatives, ...extra]) {
    if (row.listing && alternative.symbol === row.listing.symbol) continue;
    bySymbol.set(alternative.symbol, alternative);
  }
  return [...bySymbol.values()];
}

/** "Found by identifier", "Found by your search", … */
export function foundByText(alternative: Pick<ListingAlternative, "foundBy" | "confidence">): string {
  const confidence = alternative.confidence ? ` · ${alternative.confidence} confidence` : "";
  return `Found by ${alternative.foundBy}${confidence}`;
}

// ---------------------------------------------------------------------------
// Post-import summary
// ---------------------------------------------------------------------------

export function isListingSummary(value: unknown): value is ListingSummary {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    (v.scope === "LEDGER" || v.scope === "BATCH") &&
    ["total", "matched", "attention", "pending"].every((key) => typeof v[key] === "number" && Number.isInteger(v[key]) && (v[key] as number) >= 0) &&
    Array.isArray(v.suggestible) &&
    v.suggestible.every((token) => typeof token === "string")
  );
}

/** Added to the pending sentence when the import form's prepare loop ended with instruments still pending (WP32 phase 1). */
export const MATCHING_CARRIES_ON = "Matching carries on when you open Overview or Instrument prices.";

/**
 * The post-import sentence (docs/PLAN.md WP28 "The page", post-import step), or null when the
 * import named no instrument. `leftPending`: the import form's prepare loop ended with instruments
 * still pending (its time bound, a rate limit, a failed call), so the pending sentence says where
 * matching carries on (`MATCHING_CARRIES_ON`).
 */
export function summarySentence(summary: ListingSummary, { leftPending = false }: { leftPending?: boolean } = {}): { text: string; link: string; wantsLook: boolean } | null {
  if (summary.total === 0) return null;
  const pendingText = summary.pending > 0 ? ` ${summary.pending} ${summary.pending === 1 ? "is" : "are"} still being matched.${leftPending ? ` ${MATCHING_CARRIES_ON}` : ""}` : "";
  if (summary.attention === 0 && summary.pending === 0) {
    return {
      text: summary.total === 1 ? "Its instrument is priced from a market listing." : `All ${summary.total} instruments are priced from market listings.`,
      link: "See instrument prices",
      wantsLook: false
    };
  }
  const priced = `${summary.matched} of ${plural(summary.total, "instrument")} ${summary.matched === 1 ? "is" : "are"} priced from market listings`;
  const look = summary.attention > 0 ? `; ${summary.attention} ${summary.attention === 1 ? "wants" : "want"} a look.` : ".";
  return { text: `${priced}${look}${pendingText}`, link: summary.attention > 0 ? "Review instrument prices" : "See instrument prices", wantsLook: summary.attention > 0 };
}
