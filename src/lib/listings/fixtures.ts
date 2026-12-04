/**
 * Synthetic instrument-review data for component tests and the review stub (docs/PLAN.md WP28
 * "Tests"). Every name, ticker, ISIN, account, and figure here is invented; none describes a real
 * security or person. ISINs use the unassigned "XX" prefix.
 */
import type { InstrumentReviewPage, InstrumentReviewRow, ListingAlternative, ListingEvidence, ListingSummary } from "@/lib/listings/types";

// ---------------------------------------------------------------------------
// Evidence, in the plan's wording (`evidenceOf`, WP28 "Contracts")
// ---------------------------------------------------------------------------

export function passedEvidence(within: number, anchors: number, ratio = "1.0004"): ListingEvidence {
  return {
    outcome: "PASSED",
    anchors,
    withinBand: within,
    medianRatio: ratio,
    sentence: `${within} of your ${anchors} trade ${anchors === 1 ? "price falls" : "prices fall"} within this listing's prices on their days.`
  };
}

export function failedEvidence(within: number, anchors: number, ratio = "1.37"): ListingEvidence {
  return {
    outcome: "FAILED",
    anchors,
    withinBand: within,
    medianRatio: ratio,
    sentence: `Only ${within} of your ${anchors} trade prices fall within this listing's prices on their days.`
  };
}

export const PENCE_EVIDENCE: ListingEvidence = {
  outcome: "FAILED",
  anchors: 9,
  withinBand: 0,
  medianRatio: "100.2",
  sentence: "Your trade prices are about 100 times this listing's (or a hundredth): one of them is probably in pence and the other in pounds."
};

export const NOT_CHECKED_EVIDENCE: ListingEvidence = {
  outcome: "NOT_CHECKED",
  anchors: 0,
  withinBand: 0,
  medianRatio: null,
  sentence: "None of your trades falls on a day this listing has a price."
};

export const NOT_FETCHED_EVIDENCE: ListingEvidence = { outcome: "NOT_FETCHED", anchors: 0, withinBand: 0, medianRatio: null, sentence: "Not checked yet." };
export const NO_DATA_EVIDENCE: ListingEvidence = { outcome: "NO_DATA", anchors: 0, withinBand: 0, medianRatio: null, sentence: "The price provider has no data for this listing." };
export const ERROR_EVIDENCE: ListingEvidence = { outcome: "ERROR", anchors: 0, withinBand: 0, medianRatio: null, sentence: "The price provider could not be reached. Try again later." };

// ---------------------------------------------------------------------------
// Alternatives
// ---------------------------------------------------------------------------

export function alternative(symbol: string, overrides: Partial<ListingAlternative> = {}): ListingAlternative {
  return {
    symbol,
    exchange: "London Stock Exchange",
    quoteCurrency: "GBP",
    origin: "CANDIDATE",
    foundBy: "identifier",
    evidence: NOT_FETCHED_EVIDENCE,
    ...overrides
  };
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

const ISA = { id: "acc-isa", name: "Test ISA" };
const GIA = { id: "acc-gia", name: "Test General Account" };
const PENSION = { id: "acc-pension", name: "Test Workplace Pension" };

function row(overrides: Partial<InstrumentReviewRow> & Pick<InstrumentReviewRow, "instrumentToken" | "file">): InstrumentReviewRow {
  return {
    accounts: [ISA],
    held: true,
    listing: null,
    evidence: null,
    state: "MATCHED",
    reason: null,
    attention: false,
    choice: null,
    alternatives: [],
    suggestible: false,
    ...overrides
  };
}

/** Wants a look: the trades are a hundred times the listing's prices (pence and pounds). */
export const ROW_PENCE = row({
  instrumentToken: "tok-harbourline",
  file: { name: "Harbourline Global Equity Index Fund", symbol: "HGEI", isin: "XX0000000017", currency: "GBP", exchange: "LSE", assetType: "ETF" },
  accounts: [ISA, GIA],
  listing: { symbol: "HGEI.L", exchange: "London Stock Exchange", quoteCurrency: "GBp", source: "AUTOMATIC", lastCloseDate: "2026-12-03" },
  evidence: PENCE_EVIDENCE,
  state: "TO_REVIEW",
  reason: "PRICE_CHECK_FAILED",
  attention: true,
  alternatives: [
    alternative("HGEF.L", { exchange: "London Stock Exchange", quoteCurrency: "GBP", foundBy: "identifier", evidence: passedEvidence(9, 9) }),
    alternative("HGEI", { exchange: null, quoteCurrency: "USD", foundBy: "the file's ticker", evidence: NOT_FETCHED_EVIDENCE })
  ]
});

/** Wants a look: no listing was found at all. */
export const ROW_NO_LISTING = row({
  instrumentToken: "tok-quillfield",
  file: { name: "Quillfield Robotics Inc.", symbol: "QFRB", isin: "XX0000000025", currency: "USD", exchange: null, assetType: "STOCK" },
  accounts: [GIA],
  state: "TO_REVIEW",
  reason: "NO_LISTING",
  attention: true,
  suggestible: true
});

/** Wants a look: a listing exists but none of the trades could be compared with it. */
export const ROW_UNVERIFIED = row({
  instrumentToken: "tok-saltmarsh",
  file: { name: "Saltmarsh Water plc", symbol: "SMW", isin: "XX0000000033", currency: "GBP", exchange: "LSE", assetType: "STOCK" },
  listing: { symbol: "SMW.L", exchange: "London Stock Exchange", quoteCurrency: "GBp", source: "AUTOMATIC", lastCloseDate: "2026-12-03" },
  evidence: NOT_CHECKED_EVIDENCE,
  state: "TO_REVIEW",
  reason: "UNVERIFIED",
  attention: true
});

/** Closed, and its listing has no prices: shown under Closed, not counted. */
export const ROW_CLOSED_NO_PRICES = row({
  instrumentToken: "tok-tidewell",
  file: { name: "Tidewell Energy Trust", symbol: "TWET", isin: "XX0000000041", currency: "GBP", exchange: "LSE", assetType: "FUND" },
  held: false,
  listing: { symbol: "TWET.L", exchange: "London Stock Exchange", quoteCurrency: null, source: "AUTOMATIC", lastCloseDate: null },
  evidence: NO_DATA_EVIDENCE,
  state: "TO_REVIEW",
  reason: "LISTING_HAS_NO_PRICES",
  attention: false
});

/** Matched automatically and agreed by the trades. */
export const ROW_MATCHED = row({
  instrumentToken: "tok-corvid",
  file: { name: "Corvid Semiconductor Corp.", symbol: "CVSC", isin: "XX0000000058", currency: "USD", exchange: "NASDAQ", assetType: "STOCK" },
  accounts: [GIA],
  listing: { symbol: "CVSC", exchange: "NasdaqGS", quoteCurrency: "USD", source: "AUTOMATIC", lastCloseDate: "2026-12-03" },
  evidence: passedEvidence(14, 15),
  state: "MATCHED"
});

/** The user's own choice, found by a lookup, agreed by the trades. */
export const ROW_CHOSEN = row({
  instrumentToken: "tok-fernhollow",
  file: { name: "Fernhollow Sustainable Bond Fund", symbol: null, isin: "XX0000000066", currency: "GBP", exchange: null, assetType: "FUND" },
  listing: { symbol: "0P0000SYN1.L", exchange: "London Stock Exchange", quoteCurrency: "GBP", source: "YOUR_CHOICE", lastCloseDate: "2026-12-02" },
  evidence: passedEvidence(6, 6),
  state: "CHOSEN",
  choice: { kind: "LISTING", origin: "LOOKUP", revision: 2, chosenAt: "2026-11-30T10:15:00.000Z" }
});

/** The user's choice although the trades disagree (shown, not counted). */
export const ROW_CHOSEN_DISAGREES = row({
  instrumentToken: "tok-larkspur",
  file: { name: "Larkspur Small Cap Trust", symbol: "LSCT", isin: "XX0000000074", currency: "GBP", exchange: "LSE", assetType: "FUND" },
  listing: { symbol: "LSCT.L", exchange: "London Stock Exchange", quoteCurrency: "GBP", source: "YOUR_CHOICE", lastCloseDate: "2026-12-03" },
  evidence: failedEvidence(3, 15),
  state: "CHOSEN",
  reason: "CHOSEN_LISTING_DISAGREES",
  choice: { kind: "LISTING", origin: "CANDIDATE", revision: 1, chosenAt: "2026-11-28T09:00:00.000Z" },
  alternatives: [alternative("LSCT.IL", { exchange: "London Stock Exchange (IOB)", quoteCurrency: "GBP", foundBy: "fund search", evidence: NOT_FETCHED_EVIDENCE })]
});

/** Valued from the user's own trade prices, by their choice. */
export const ROW_NO_MARKET_PRICE = row({
  instrumentToken: "tok-oldmill",
  file: { name: "Old Mill Workplace Pension Fund", symbol: null, isin: null, currency: "GBP", exchange: null, assetType: "FUND" },
  accounts: [PENSION],
  state: "NO_MARKET_PRICE",
  choice: { kind: "NO_MARKET_DATA", origin: null, revision: 1, chosenAt: "2026-11-20T08:00:00.000Z" }
});

/** Resolution has not run for it yet. */
export const ROW_PENDING = row({
  instrumentToken: "tok-brightwater",
  file: { name: "Brightwater Mining plc", symbol: "BWM", isin: "XX0000000082", currency: "GBP", exchange: "LSE", assetType: "STOCK" },
  state: "PENDING"
});

/** Closed, matched by an administrator's decision. */
export const ROW_CLOSED_ADMIN = row({
  instrumentToken: "tok-ashgrove",
  file: { name: "Ashgrove Holdings plc", symbol: "AGH", isin: "XX0000000090", currency: "GBP", exchange: "LSE", assetType: "STOCK" },
  held: false,
  listing: { symbol: "AGH.L", exchange: "London Stock Exchange", quoteCurrency: "GBp", source: "ADMIN", lastCloseDate: "2026-12-03" },
  evidence: passedEvidence(4, 4),
  state: "MATCHED"
});

/** The demo page: attention first, then pending, then held, then closed; by name within each. */
export const demoInstrumentReview: InstrumentReviewPage = {
  // Counts are over the eight instruments held; the two closed positions are listed and not counted.
  counts: { total: 8, attention: 3, matched: 1, chosen: 2, noMarketPrice: 1, pending: 1 },
  rows: [ROW_PENCE, ROW_NO_LISTING, ROW_UNVERIFIED, ROW_PENDING, ROW_MATCHED, ROW_CHOSEN, ROW_CHOSEN_DISAGREES, ROW_NO_MARKET_PRICE, ROW_CLOSED_ADMIN, ROW_CLOSED_NO_PRICES],
  marketDataEnabled: true,
  suggestionsEnabled: false,
  valuationStale: false
};

/** Every held instrument is fine. */
export const allMatchedInstrumentReview: InstrumentReviewPage = {
  counts: { total: 2, attention: 0, matched: 1, chosen: 1, noMarketPrice: 0, pending: 0 },
  rows: [ROW_MATCHED, ROW_CHOSEN, ROW_CLOSED_ADMIN],
  marketDataEnabled: true,
  suggestionsEnabled: false,
  valuationStale: false
};

/** No instruments in the ledger. */
export const emptyInstrumentReview: InstrumentReviewPage = {
  counts: { total: 0, attention: 0, matched: 0, chosen: 0, noMarketPrice: 0, pending: 0 },
  rows: [],
  marketDataEnabled: true,
  suggestionsEnabled: false,
  valuationStale: false
};

/** Market data is switched off on this installation. */
export const marketDataOffReview: InstrumentReviewPage = { ...demoInstrumentReview, marketDataEnabled: false };

// ---------------------------------------------------------------------------
// Summaries for the post-import step
// ---------------------------------------------------------------------------

export const summaryWithAttention: ListingSummary = { scope: "BATCH", total: 12, matched: 10, attention: 2, pending: 0, suggestible: [] };
export const summaryAllMatched: ListingSummary = { scope: "BATCH", total: 12, matched: 12, attention: 0, pending: 0, suggestible: [] };
export const summaryPending: ListingSummary = { scope: "BATCH", total: 12, matched: 8, attention: 1, pending: 3, suggestible: [] };
export const summaryNoInstruments: ListingSummary = { scope: "BATCH", total: 0, matched: 0, attention: 0, pending: 0, suggestible: [] };
