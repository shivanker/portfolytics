/**
 * Market-data provider seam (docs/analytics/TECH_PLAN.md section 2.1). Adapters take an
 * injected `fetch` and rate limiter; only `createDefaultMarketDataProviders` binds the real
 * network. Requests carry tickers, identifiers, and date ranges only.
 */
import type { LocalDate } from "@/lib/analytics/types";

/** One outbound HTTP exchange, kept for the `MarketDataFetch` audit row. */
export type RawExchange = {
  url: string;
  status: number | null;
  body: string | null;
  startedAt: Date;
  durationMs: number;
  /** Attempts made for this logical request (retries and 429 back-offs included). */
  attempts?: number;
  /** Transport failure (timeout, DNS, reset) when `status` is null. */
  networkError?: string;
  /** The body passed the request's byte limit and was not read (`body` is null). */
  bodyTooLarge?: true;
};

export type DailyBarsMeta = {
  currencyRaw: string | null; // "GBp", "USD", null
  exchangeName: string | null;
  exchangeTimezone: string | null; // IANA
  instrumentType: string | null;
  firstTradeDate: LocalDate | null;
  regularSessionEnd: Date | null; // meta.currentTradingPeriod.regular.end
};

export type DailyBar = {
  date: LocalDate;
  adjustedClose: string; // exact decimal literal, split-adjusted
  /** The session's split-adjusted low and high, when reported. Used only by the cross-check, never stored. */
  adjustedLow?: string;
  adjustedHigh?: string;
};
export type ProviderSplit = { exDate: LocalDate; numerator: string; denominator: string };

export type DailyBarsResult =
  | {
      kind: "ok";
      symbol: string;
      meta: DailyBarsMeta;
      bars: DailyBar[];
      splits: ProviderSplit[];
      raw: RawExchange;
      /** Bars the adapter dropped (null close, current session), for the fetch report. */
      skipped?: {
        nullCloses: number;
        currentSession: LocalDate | null;
        outsideRange: number;
        /** The settled latest session whose null close was taken from the quote's regular-market price. */
        filledFromQuote?: LocalDate | null;
      };
    }
  | { kind: "not_found"; raw: RawExchange }
  | { kind: "error"; retryable: boolean; rateLimited: boolean; message: string; raw: RawExchange | null };

/**
 * The latest regular-market quote a provider reports for a listing, parsed from a recent-sessions
 * answer (WP30). Not adjusted for anything, in the listing's quote units (pence for "GBp"). The
 * top-up stores it as the listing's `MarketQuote`, or a pair's as its `LiveFxRate` (WP31,
 * `quotes.ts` and `live-fx.ts`), never as a close or a daily rate.
 */
export type ProviderQuote = {
  /** The literal text of the provider's regular-market price. */
  price: string;
  /** The provider's price hint (decimal places it quotes in), when it gives one. */
  priceHint: number | null;
  /** The provider's currency text, shape-checked ("GBp", "USD"), or null. */
  currencyRaw: string | null;
  /** When the price traded (the provider's regular-market time). */
  quotedAt: Date;
  /**
   * The start of that period (`regularPeriodStart`: the stated start, else a day before its end), or
   * null without an end. The session is named by this instant's exchange-local date, as the chart
   * parser names the session it holds back.
   */
  sessionStart: Date | null;
  /** The end of the regular session the provider's current trading period names, or null. */
  sessionEnd: Date | null;
  /** The exchange's IANA time zone, when valid. */
  exchangeTimezone: string | null;
};

/**
 * One listing's recent sessions from a multi-listing request (WP30), read by the same rules as a
 * chart: a session that has not ended and settled (`SESSION_SETTLE_MS`) has no bar. The answer
 * carries no splits, so `bars` are the provider's split-adjusted closes as they stand.
 */
export type RecentSessions = {
  /** The symbol as it was requested. */
  symbol: string;
  meta: DailyBarsMeta;
  bars: DailyBar[];
  /** Sessions in the answer whose close is null (or not positive) and was not taken from the quote. */
  nullCloseDates: LocalDate[];
  /** The session the current trading period names while it has not ended and settled; null once it has. */
  openSession: LocalDate | null;
  /** The latest quote (`ProviderQuote`); stored only as a quote or a live rate, never as a close. */
  quote: ProviderQuote | null;
};

export type RecentSessionsResult =
  | {
      kind: "ok";
      /** By requested symbol. */
      listings: Map<string, RecentSessions>;
      /** Requested symbols the answer did not carry, or carried in a shape that could not be read. */
      missing: string[];
      raw: RawExchange;
    }
  | { kind: "error"; retryable: boolean; rateLimited: boolean; message: string; raw: RawExchange | null };

/** A listing the provider files under an ISIN. `fund` is true for an unlisted (mutual) fund. */
export type IsinMatch = { symbol: string; fund: boolean };

/** `raw` is null when nothing was sent (the text was not a well-formed ISIN). */
export type IsinSearchResult =
  | { kind: "ok"; matches: IsinMatch[]; raw: RawExchange | null }
  | { kind: "error"; retryable: boolean; rateLimited: boolean; message: string; raw: RawExchange | null };

export interface DailyPriceProvider {
  readonly id: "yahoo";
  fetchDaily(symbol: string, range: { from: LocalDate; to: LocalDate }): Promise<DailyBarsResult>;
  /**
   * The provider's own symbols for an ISIN, best match first. An unlisted fund has no ticker a
   * price provider knows; Yahoo files such funds under its own codes (of the form
   * "0P0000XXXX"), which only this search finds. The request carries the ISIN and fixed flags
   * only, and is sent only for a well-formed ISIN (`isIsin`). Optional: a provider without it
   * resolves by identifier listings and tickers alone.
   */
  searchIsin?(isin: string): Promise<IsinSearchResult>;
  /**
   * The last few sessions of several listings in one request (WP30's page-open top-up), at most
   * `maxSymbolsPerRequest` ticker-shaped symbols, and since WP31 euro exchange-rate pairs
   * (`EURUSD=X`, whose quote is the live rate). The request carries the symbols and fixed flags
   * only. Each answer carries the symbol's live quote (`quote`). Optional: without it every listing
   * is fetched by `fetchDaily` and nothing is live.
   */
  fetchRecentSessions?(symbols: string[]): Promise<RecentSessionsResult>;
  readonly maxSymbolsPerRequest?: number;
}

export type FxResult =
  | {
      kind: "ok";
      base: "EUR";
      rates: Array<{ date: LocalDate; quote: string; rate: string }>;
      raw: RawExchange;
      /** Requested quotes that appear on no date (Frankfurter omits unpublished currencies). */
      missingQuotes?: string[];
      /**
       * Entries of the body that were not a rate of a requested currency on a date (a malformed
       * date, value, or currency): the answer is incomplete, and no coverage is credited from it.
       */
      malformed?: number;
      /**
       * The requested quotes those entries may belong to: a quote whose own value is malformed,
       * and every requested quote for an entry that names none of them (a malformed date, or an
       * unrequested currency). Absent with malformed entries, every requested quote counts.
       */
      malformedQuotes?: string[];
    }
  | { kind: "error"; retryable: boolean; rateLimited?: boolean; message: string; raw: RawExchange | null };

export interface FxProvider {
  readonly id: "frankfurter";
  fetchRange(range: { from: LocalDate; to: LocalDate }, quotes: string[]): Promise<FxResult>;
}

export type FigiListing = {
  ticker: string;
  exchCode: string;
  name: string | null;
  securityType: string | null;
  marketSector: string | null;
};

export type FigiJob = { idType: "ID_BB_GLOBAL" | "ID_ISIN"; idValue: string };

export interface IdentifierProvider {
  readonly id: "openfigi";
  /** At most 10 ids per call without an API key; the adapter batches. */
  map(jobs: FigiJob[]): Promise<{ results: Array<FigiListing[] | null>; raw: RawExchange[]; rateLimited?: boolean; error?: string }>;
}

export type MarketDataProviders = { prices: DailyPriceProvider; fx: FxProvider; ids: IdentifierProvider };
