import type { LocalDate } from "@/lib/analytics/types";
import type { ListingChoiceOrigin } from "@/lib/vault/repos/listing-choices";
export type { ListingChoiceOrigin };

export type ListingEvidence = {
  outcome: "PASSED" | "FAILED" | "NOT_CHECKED" | "NO_DATA" | "NO_CURRENCY" | "NOT_FETCHED" | "ERROR";
  /** The user's priced trades compared, and those inside the band (the cross-check's figures). */
  anchors: number;
  withinBand: number;
  /** Median trade price over close as a decimal string; set when anchors > 0. */
  medianRatio: string | null;
  /** One plain-English sentence, user-safe, built by `evidenceOf`. The UI prints it as given. */
  sentence: string;
};

export type ListingAlternative = {
  symbol: string;
  exchange: string | null; // the stored listing's exchange name, else null
  quoteCurrency: string | null;
  origin: Exclude<ListingChoiceOrigin, "CONFIRMED">;
  /** Fixed text: "identifier" | "fund search" | "the file's ticker" | "your search" | "model suggestion". */
  foundBy: string;
  evidence: ListingEvidence;
  /** WP29 only. */
  confidence?: "high" | "medium" | "low";
};

export type ReviewState = "MATCHED" | "CHOSEN" | "NO_MARKET_PRICE" | "TO_REVIEW" | "PENDING";
export type ReviewReason =
  | "PRICE_CHECK_FAILED" | "UNVERIFIED" | "NO_LISTING" | "LISTING_HAS_NO_PRICES"
  | "CHOSEN_LISTING_DISAGREES" | "CHOSEN_LISTING_MISSING" | null;

export type InstrumentReviewRow = {
  instrumentToken: string;
  file: { name: string; symbol: string | null; isin: string | null; currency: string | null; exchange: string | null; assetType: string | null };
  accounts: Array<{ id: string; name: string }>;
  held: boolean;
  listing: {
    symbol: string;
    exchange: string | null;
    quoteCurrency: string | null;
    source: "AUTOMATIC" | "ADMIN" | "YOUR_CHOICE";
    lastCloseDate: LocalDate | null;
  } | null;
  evidence: ListingEvidence | null; // the user's check of `listing`
  state: ReviewState;
  reason: ReviewReason;
  /** state TO_REVIEW and held. */
  attention: boolean;
  choice: { kind: "LISTING" | "NO_MARKET_DATA"; origin: ListingChoiceOrigin | null; revision: number; chosenAt: string } | null;
  /** The shared link's other candidates, then nothing else; lookups and suggestions arrive through their routes. */
  alternatives: ListingAlternative[];
  /** WP29: the client may ask for suggestions without the user asking (see WP29). False until then. */
  suggestible: boolean;
};

export type InstrumentReviewPage = {
  counts: { total: number; attention: number; matched: number; chosen: number; noMarketPrice: number; pending: number };
  /** Attention first, then pending, then held, then closed; by name within each. */
  rows: InstrumentReviewRow[];
  marketDataEnabled: boolean;
  suggestionsEnabled: boolean;
  /** The stored valuation's fingerprint is not the current one (a choice or anything else changed). */
  valuationStale: boolean;
};

export type ListingSummary = {
  scope: "LEDGER" | "BATCH";
  total: number;
  matched: number; // total - attention - pending
  attention: number;
  pending: number;
  /** WP29: instrument tokens the client may ask suggestions for, at most 5. Empty until then. */
  suggestible: string[];
};

export type CheckListingRequest = { instrumentToken: string; symbol: string };
export type CheckListingResponse = { alternative: ListingAlternative };

export type ChooseListingRequest =
  | { instrumentToken: string; kind: "LISTING"; symbol: string; origin: ListingChoiceOrigin; expectedRevision: number | null; acknowledgeMismatch?: boolean }
  | { instrumentToken: string; kind: "NO_MARKET_DATA"; expectedRevision: number | null };
export type ClearListingChoiceRequest = { instrumentToken: string; expectedRevision: number };
export type ChooseListingResponse = { row: InstrumentReviewRow; valuationStale: boolean };

export type LookupListingsRequest = { instrumentToken: string; query: string };
export type LookupListingsResponse = { query: "TICKER" | "ISIN"; alternatives: ListingAlternative[]; incomplete: boolean };

export type SuggestListingsRequest = { instrumentToken: string };
export type SuggestListingsResponse = {
  answer: "SUGGESTED" | "NONE" | "UNAVAILABLE";
  unavailableReason: "disabled" | "rate_limited" | "error" | "no_time" | null;
  /** A model candidate that passed the user's check was published to the shared link (WP29 rule). */
  published: boolean;
  /**
   * Whether the user's stored valuation is out of date after this request. The request can change
   * what prices the instrument without `published`: an identifier provider's listing may pass and
   * be published before the model is asked, and a check stores closes.
   */
  valuationStale: boolean;
  row: InstrumentReviewRow;
  alternatives: ListingAlternative[];
};

export type ListingErrorCode =
  | "INVALID_REQUEST" | "NOT_A_TICKER_OR_ISIN" | "INSTRUMENT_NOT_FOUND" | "CONFIRM_NOT_CURRENT"
  | "REVISION_CONFLICT" | "LISTING_CURRENCY_CHANGED"
  | "NO_DATA" | "NO_CURRENCY" | "NO_BARS_IN_RANGE" | "MISMATCH_NOT_ACKNOWLEDGED"
  | "PROVIDER_ERROR" | "PROVIDER_RATE_LIMITED" | "MARKET_DATA_DISABLED" | "SUGGESTIONS_DISABLED"
  | "USER_MOVED";
export type ListingErrorBody = { error: string; code: ListingErrorCode; evidence?: ListingEvidence };
