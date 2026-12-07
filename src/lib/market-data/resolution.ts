/**
 * Symbol resolution (TECH_PLAN 2.4): finds the Yahoo listing that prices each instrument.
 * At most `MAX_CANDIDATES` candidates are fetched, in order (`candidateSymbols`: the fund
 * listings Yahoo's search files under the instrument's ISIN, OpenFIGI's listings by FIGI or by
 * ISIN, the other listings the search found, and only when none of those exist the ledger
 * symbol and its exchange suffixes). Every one is tried; among those that fetch, have a quote
 * currency, and agree with the resolving user's trade prices, the one that agrees most closely
 * wins (`agreesBetter`; a tie keeps the order, and the instrument's own listing is kept over
 * one that is closer by less than `NEAR_TIE_MARGIN`). A listing no trade price could be compared with
 * is unverified: it is taken only when none passed, and never when the search alone found it
 * (`chooseCandidate`). Each instrument's link records every attempt and whether the
 * cross-check passed; the figures go back to the request only.
 */
import { MarketDataFetchOutcome, MarketLinkStatus, Prisma, type PrismaClient } from "@prisma/client";
import { addDays, daysBetween, toLocalDate, todayIn } from "@/lib/analytics/dates";
import type { LocalDate, ProviderHints } from "@/lib/analytics/types";
import { D, type Decimal } from "@/lib/decimal";
import { majorCurrency, minorDivisor, normalizeQuoteCurrency, resolveQuoteCurrency } from "@/lib/market-data/currency";
import { exchangeSuffixCandidates, figiCandidates, listingsMatchingInstrument, ownListingInTradeCurrencyTest, ownListingTest, yahooSymbolForFigiListing } from "@/lib/market-data/exchanges";
import { hasTimeFor, type TimeBudget } from "@/lib/market-data/budget";
import type { SuggestionSource } from "@/lib/market-data/suggestion-source";
import { BACKFILL_LEAD_DAYS, createEcbLookup, loadEcbRows, wellFormedFxRates, writeFxRates, type EcbLookup } from "@/lib/market-data/fx";
import { instrumentNeeds, lowerInstrumentNeed } from "@/lib/market-data/needs";
import { RateLimitedAbort } from "@/lib/market-data/http";
import { withCanonicalIdentifiers, type InstrumentFacts, type PricedTrade } from "@/lib/market-data/facts";
import type { DailyBarsResult, FigiJob, FigiListing, IsinMatch, MarketDataProviders } from "@/lib/market-data/providers/types";
import { agreesBetter, crossCheckTrades, describePriceCheck, nearlyAgree, type PriceCheck } from "@/lib/market-data/cross-check";
import { isFigi, isInstrumentName, isIsin, isTickerSymbol } from "@/lib/ledger/identifiers";

export {
  agreesBetter,
  CROSS_CHECK_BAND,
  CROSS_CHECK_CLOSE_CARRY_DAYS,
  CROSS_CHECK_MAX_MEDIAN_DEVIATION,
  CROSS_CHECK_MIN_IN_BAND,
  convertTradePrice,
  crossCheckTrades,
  describePriceCheck,
  type PriceCheck
} from "@/lib/market-data/cross-check";
import {
  YAHOO,
  fetchOutcome,
  listingCurrencyOrigin,
  lockForPublication,
  NO_LISTING_CURRENCY,
  processDailyBars,
  recordFetch,
  requestKey,
  sameListingCurrency,
  TRANSACTION_OPTIONS,
  type TransactionLimits,
  readListingVersion,
  writeListingFetch,
  type ListingCurrency,
  type ListingVersion,
  type OkBars,
  type ProcessedBars
} from "@/lib/market-data/store";

/**
 * Where a candidate listing came from. `user_lookup` is a listing a user looked up or typed on the
 * review page (WP28) and `model_suggestion` one a model proposed (WP29): like a search match, each
 * is only a guess until a trade price confirms it (`TRUSTED_SOURCES`).
 */
export type CandidateMethod =
  | "ledger_symbol"
  | "exchange_suffix"
  | "openfigi_figi"
  | "openfigi_isin"
  | "yahoo_isin"
  | "manual"
  | "user_lookup"
  | "model_suggestion";

/**
 * The sources whose listing may be taken unverified, or preferred as the instrument's own listing
 * (`chooseCandidate`): an identifier provider, the file's own ticker and its suffix rewrite, and an
 * admin's manual link. The price provider's search, a user's lookup, and a model's suggestion name
 * no ISIN, exchange, or share class the catalogue stated, so a listing only they gave wins only by
 * passing the trades and agreeing most closely.
 */
export const TRUSTED_SOURCES: ReadonlySet<CandidateMethod> = new Set<CandidateMethod>(["openfigi_figi", "openfigi_isin", "ledger_symbol", "exchange_suffix", "manual"]);

/** Whether some source that named the listing is trusted (`TRUSTED_SOURCES`). */
export function hasTrustedSource(sources: readonly CandidateMethod[]): boolean {
  return sources.some((source) => TRUSTED_SOURCES.has(source));
}

/** At most this many of a model's suggestions are fetched for one instrument (WP29). */
export const MAX_SUGGESTED_CANDIDATES = 2;

/**
 * The suggested listings a run fetches: those no other source already had it try, in the model's
 * order, each once, at most `MAX_SUGGESTED_CANDIDATES`.
 */
export function suggestionsToTry(suggested: readonly string[], tried: ReadonlySet<string>): string[] {
  return suggested
    .map((symbol) => symbol.trim())
    .filter((symbol, index, all) => isTickerSymbol(symbol) && !tried.has(symbol) && all.indexOf(symbol) === index)
    .slice(0, MAX_SUGGESTED_CANDIDATES);
}

/**
 * Whether a link's stored candidate records show that a suggested listing a run would fetch was
 * never fetched: the run that asked the model had no time left for it, or a later run without
 * suggestions rewrote the records. The review asks again by itself for such a row (the model's
 * answer is cached, so only the fetches are made).
 */
export function suggestionsLeftUnchecked(suggested: readonly string[], candidates: ReadonlyArray<{ symbol: string; method?: string | null }>): boolean {
  const byOthers = new Set(candidates.filter((candidate) => candidate.method !== "model_suggestion").map((candidate) => candidate.symbol));
  const checked = new Set(candidates.filter((candidate) => candidate.method === "model_suggestion").map((candidate) => candidate.symbol));
  return suggestionsToTry(suggested, byOthers).some((symbol) => !checked.has(symbol));
}
export type CandidateOutcome =
  | "passed"
  | "unverified"
  | "not_found"
  | "error"
  | "no_bars_in_range"
  | "no_currency"
  | "price_check_failed";
export type CandidateRecord = { symbol: string; method: CandidateMethod; outcome: CandidateOutcome; detail: string | null };

export const RETRY_UNRESOLVED_DAYS = 7;
export const RETRY_AFTER_TRANSIENT_DAYS = 1;
/** An unverified link is resolved again after this long, in case a trade price can now check it. */
export const RECHECK_UNVERIFIED_DAYS = 7;

/** The most candidates whose history is fetched for one instrument. */
export const MAX_CANDIDATES = 5;
/** Of those, at most this many are the search's fund matches, so OpenFIGI's listings still get a turn. */
export const MAX_FUND_MATCHES = 2;
/** And at most this many are OpenFIGI's listings (ranked by `figiCandidates`). */
export const MAX_FIGI_CANDIDATES = 3;

/**
 * The day a link is retried: `days` after `now`, rounded up to the next UTC midnight. Stored as
 * a date (the link is shared, and a resolution runs in one user's request, so an exact time
 * could be matched with that user's import).
 */
export function retryDay(now: Date, days: number): Date {
  const at = now.getTime() + days * 86_400_000;
  return new Date(Math.ceil(at / 86_400_000) * 86_400_000);
}
/** Margin around the ledger date range when deciding whether a listing covers it. */
const LEDGER_RANGE_MARGIN_DAYS = 3;

/**
 * The candidate detail a shared link may store: fixed text, or what the provider said (its
 * error, the span of closes a listing has). Never the resolving user's trade dates, prices,
 * currencies, counts, or ratios; those stay in the full record the request returns.
 */
const SHARED_DETAIL: Partial<Record<CandidateOutcome, string>> = {
  passed: "price check passed",
  unverified: "no trade price to check against",
  price_check_failed: "price check failed",
  no_currency: "provider gave no quote currency"
};

/** The record as a shared link stores it (see `SHARED_DETAIL`). */
export function sharedCandidateRecord(record: CandidateRecord, providerDetail: string | null = null): CandidateRecord {
  const fixed = SHARED_DETAIL[record.outcome];
  if (fixed !== undefined) return { ...record, detail: fixed };
  if (record.outcome === "no_bars_in_range") return { ...record, detail: providerDetail };
  return record;
}

/**
 * Ordered candidates for an instrument, skipping duplicates, at most `MAX_CANDIDATES`. Every
 * candidate derived from the instrument's strong identifier comes before the symbol the first
 * importer's file gave (review finding 4: a file pairing a real ISIN with another listing's
 * ticker must not decide the listing), in this order:
 *
 * 1. `yahoo_isin` fund matches (at most `MAX_FUND_MATCHES`): the unlisted (mutual) fund
 *    listings the price provider's search files under the ISIN. Such a fund has no ticker a
 *    price provider knows, so these go first.
 * 2. `openfigi_figi` / `openfigi_isin` (at most `MAX_FIGI_CANDIDATES`): listings OpenFIGI gives
 *    for the FIGI, else the ISIN, ranked by `figiCandidates` (the ledger's ticker, then the
 *    ledger's exchange, then a market trading in the instrument's catalogue currency).
 * 3. `yahoo_isin` listed matches: the search's other listings, while there is room.
 * 4. Only when 1 to 3 gave nothing, and neither provider failed: the file's symbol
 *    (`ledger_symbol`) and its exchange suffixes (`exchange_suffix`).
 *
 * The order uses shared facts only (the catalogue row and the providers' answers), never the
 * resolving user's trades, because the link stores the candidates in the order tried. A symbol
 * two sources name is tried once, in the first one's place, and keeps every source (`sources`):
 * the rules that ask which provider named a listing (`chooseCandidate`) see all of them.
 *
 * `isinMatches` is the search's answer: undefined when no search was made (no well-formed ISIN,
 * or a provider without a search), null when the search failed. `figiListings` is null when
 * OpenFIGI failed. A failed provider leaves out what would follow its answer: after an OpenFIGI
 * failure only the search's fund matches are tried (they precede OpenFIGI's listings, so the
 * outcome is the one a complete answer would give); after a search failure the listed matches
 * are unknown and the file's symbol is not tried. Either way the resolution is retried the
 * next day (`resolveInstrumentLinks`). Every candidate still has to pass the trade-price
 * cross-check.
 */
export type Candidate = {
  symbol: string;
  /** The first source that named the symbol: what the link records as its method. */
  method: CandidateMethod;
  /** Every source that named it, `method` first (a symbol the search and OpenFIGI both gave keeps both). */
  sources: CandidateMethod[];
};

export function candidateSymbols(
  instrument: InstrumentFacts["instrument"],
  figiListings: FigiListing[] | null | undefined,
  isinMatches?: IsinMatch[] | null
): Candidate[] {
  const out: Candidate[] = [];
  // Every candidate is requested and stored as a symbol, so each must have a ticker's shape,
  // whichever provider named it. A symbol named again keeps its place and gains the source.
  const push = (symbol: string | null | undefined, method: CandidateMethod) => {
    const trimmed = symbol?.trim();
    if (!trimmed || !isTickerSymbol(trimmed)) return;
    const existing = out.find((entry) => entry.symbol === trimmed);
    if (existing) {
      if (!existing.sources.includes(method)) existing.sources.push(method);
    } else {
      out.push({ symbol: trimmed, method, sources: [method] });
    }
  };
  for (const match of (isinMatches ?? []).filter((entry) => entry.fund).slice(0, MAX_FUND_MATCHES)) push(match.symbol, "yahoo_isin");
  // An identifier OpenFIGI could not answer for (an error, not "unknown"): its listings, and
  // everything ordered after them, wait for the retry.
  if (figiJobFor(instrument) && figiListings === null) return out;
  if (figiListings && figiListings.length > 0) {
    if (instrument.figi) {
      for (const symbol of figiCandidates(figiListings, instrument, MAX_FIGI_CANDIDATES)) push(symbol, "openfigi_figi");
    } else if (instrument.isin) {
      for (const symbol of figiCandidates(listingsMatchingInstrument(figiListings, instrument), instrument, MAX_FIGI_CANDIDATES)) push(symbol, "openfigi_isin");
    }
  }
  // A failed search: its listed matches are unknown, and the file's symbol is not tried in
  // their place.
  if (isinMatches === null) return out.slice(0, MAX_CANDIDATES);
  for (const match of isinMatches ?? []) if (!match.fund) push(match.symbol, "yahoo_isin");
  // For an instrument with a strong identifier, the listing comes from the identifier-derived
  // candidates alone when there is any: the file's symbol is not tried, so no user's prices can
  // make an identifier's listing lose to it (review 2, remaining gap of earlier finding 4).
  if (out.length > 0) return out.slice(0, MAX_CANDIDATES);
  // A file's symbol is requested only when it has a ticker's shape (review 2, finding 3).
  if (instrument.symbol && isTickerSymbol(instrument.symbol.trim())) {
    push(instrument.symbol, "ledger_symbol");
    for (const symbol of exchangeSuffixCandidates(instrument)) push(symbol, "exchange_suffix");
  }
  return out.slice(0, MAX_CANDIDATES);
}

type AcceptedEvaluation = Extract<CandidateEvaluation, { accepted: true }>;

/**
 * The candidate a link stores, from every evaluation made for an instrument, in the order tried:
 *
 * - The passing candidate that agrees most closely with the trades (`agreesBetter`); a tie
 *   keeps the one tried first. Two listings of one security on two venues both pass; the venue
 *   the trades were made on is the one whose closes they match best. When that one is not the
 *   instrument's own listing (`isOwnListing`: the ledger's ticker, on its exchange when known)
 *   and an own listing passed within `NEAR_TIE_MARGIN` of it, the own listing is taken: between
 *   two venues the trades cannot tell apart, the holding is priced where the ledger says it is
 *   listed, not by whichever close happened to fall nearer. Only a listing an identifier
 *   provider or the file's own symbol gave is preferred this way; one the search alone found
 *   names no ISIN or share class, so it wins only by agreeing most closely.
 * - Before that comparison, when an own listing (`isOwnInTradeCurrency`, from
 *   `ownListingInTradeCurrencyTest`: the ledger's ticker with the suffix its exchange maps to;
 *   the ledger's ticker on any venue when the file states no exchange; never when it states an
 *   exchange that maps to no suffix) came from an identifier provider (OpenFIGI, never only the search),
 *   its check needed no currency conversion (every priced trade is in its currency), and it
 *   passed, every passing listing whose check needed a conversion is out of the running,
 *   however much closer it sat: a trade against a day's close is noisier than
 *   `NEAR_TIE_MARGIN`, and without the rule the choice would turn on whether FX rates happened
 *   to be stored (with none, such a listing is only unverified). A file that states no exchange
 *   still states the currency its trades were priced in, and that names the line. The own
 *   listing then still competes with the listings in the trades' currency as above, the
 *   near-tie margin included.
 * - Only when none passed, the first unverified candidate (no trade price could be compared
 *   with it) that came from an identifier provider or the file's symbol. A listing the search
 *   alone found is a guess until a trade price confirms it (the search answer names no ISIN,
 *   exchange, or share class), so it is never taken unverified: the link stays unresolved and
 *   is retried.
 *
 * "An identifier provider or the file's symbol" is `TRUSTED_SOURCES` (an admin's manual symbol
 * too); a user's lookup (`user_lookup`) and a model's suggestion (`model_suggestion`) are treated
 * as the search is: never taken unverified, never preferred as the own listing.
 */
export function chooseCandidate(
  evaluations: CandidateEvaluation[],
  isOwnListing?: (symbol: string) => boolean,
  isOwnInTradeCurrency?: (symbol: string) => boolean
): AcceptedEvaluation | null {
  const fromIdentifier = (evaluation: CandidateEvaluation) => evaluation.sources.some((source) => source === "openfigi_figi" || source === "openfigi_isin");
  const notSearchOnly = (evaluation: CandidateEvaluation) => hasTrustedSource(evaluation.sources);
  const ownInTradeCurrency =
    isOwnInTradeCurrency !== undefined &&
    evaluations.some(
      (evaluation) =>
        evaluation.accepted &&
        evaluation.status === "RESOLVED" &&
        evaluation.needsConversion === false &&
        fromIdentifier(evaluation) &&
        isOwnInTradeCurrency(evaluation.record.symbol)
    );
  let best: AcceptedEvaluation | null = null;
  let fallback: AcceptedEvaluation | null = null;
  for (const evaluation of evaluations) {
    if (!evaluation.accepted) continue;
    // The own listing in the trades' currency passed: a listing that needed a conversion cannot win.
    if (ownInTradeCurrency && evaluation.status === "RESOLVED" && evaluation.needsConversion !== false) continue;
    if (evaluation.status === "RESOLVED") {
      if (!best || agreesBetter(evaluation.priceCheck, best.priceCheck)) best = evaluation;
    } else if (!fallback && notSearchOnly(evaluation)) {
      fallback = evaluation;
    }
  }
  if (best && isOwnListing && !isOwnListing(best.record.symbol)) {
    let own: AcceptedEvaluation | null = null;
    for (const evaluation of evaluations) {
      if (!evaluation.accepted || evaluation.status !== "RESOLVED" || !notSearchOnly(evaluation)) continue;
      // A listing the rule above put out of the running does not come back as a near tie.
      if (ownInTradeCurrency && evaluation.needsConversion !== false) continue;
      if (!isOwnListing(evaluation.record.symbol)) continue;
      if (!nearlyAgree(evaluation.priceCheck, best.priceCheck)) continue;
      if (!own || agreesBetter(evaluation.priceCheck, own.priceCheck)) own = evaluation;
    }
    if (own) best = own;
  }
  return best ?? fallback;
}

type DueLink = { status: MarketLinkStatus; nextAttemptAt: Date | null };

/**
 * Whether an existing link is due for resolution without being asked for by name: an
 * UNRESOLVED, PRICE_CHECK_FAILED, or RESOLVED_UNVERIFIED link whose retry day has come (an
 * unverified link with no retry day was stored before unverified links had one, and is due),
 * and a RESOLVED link that carries a retry day (a source ranked above its listing failed when
 * it was resolved). MANUAL and NO_MARKET_DATA links never are.
 */
export function linkIsDue(link: DueLink, now: Date): boolean {
  switch (link.status) {
    case MarketLinkStatus.MANUAL:
    case MarketLinkStatus.NO_MARKET_DATA:
      return false;
    case MarketLinkStatus.RESOLVED:
      return link.nextAttemptAt !== null && link.nextAttemptAt <= now;
    default:
      return !link.nextAttemptAt || link.nextAttemptAt <= now;
  }
}

/** The ISIN the price provider's search is asked about: only one of an ISIN's shape, check digit included. */
export function isinSearchFor(instrument: InstrumentFacts["instrument"]): string | null {
  const isin = instrument.isin?.trim();
  return isin && isIsin(isin) ? isin : null;
}

/**
 * The price provider's symbols for an instrument's ISIN: undefined when no search is made, null
 * when it failed (any error: the resolution is retried the next day). The request carries the
 * ISIN only; it is paced by the provider's limiter and counted with its requests. The fetch is
 * recorded as shared data: the key holds the ISIN, the report only the provider's symbols.
 * Throws `RateLimitedAbort` on a 429, as a listing fetch does.
 */
export async function searchIsinMatches(ctx: ResolutionContext, instrument: InstrumentFacts["instrument"]): Promise<IsinMatch[] | null | undefined> {
  const isin = isinSearchFor(instrument);
  const prices = ctx.providers.prices;
  if (!isin || !prices.searchIsin) return undefined;
  const result = await prices.searchIsin(isin);
  if (!result.raw) return result.kind === "ok" ? result.matches : null;
  ctx.requests.yahoo += 1;
  if (!ctx.dryRun) {
    await recordFetch(ctx.prisma, {
      provider: "yahoo",
      requestKey: `search ${isin}`,
      raw: result.raw,
      outcome: fetchOutcome(result, result.raw),
      report: { purpose: "isin-search", matches: result.kind === "ok" ? result.matches.map((match) => match.symbol) : [] },
      errorMessage: result.kind === "error" ? result.message.slice(0, 500) : null
    });
  }
  if (result.kind === "error" && result.rateLimited) throw new RateLimitedAbort("yahoo");
  return result.kind === "ok" ? result.matches : null;
}

/**
 * The identifier OpenFIGI is asked about: the FIGI, or the ISIN when there is no FIGI. Only an
 * identifier of its shape (a FIGI's twelve characters, an ISIN with a check digit that agrees)
 * leaves the host (review 2, finding 3).
 */
export function figiJobFor(instrument: InstrumentFacts["instrument"]): FigiJob | null {
  const figi = instrument.figi?.trim();
  if (figi && isFigi(figi)) return { idType: "ID_BB_GLOBAL", idValue: figi };
  const isin = instrument.isin?.trim();
  if (isin && isIsin(isin)) return { idType: "ID_ISIN", idValue: isin };
  return null;
}

/**
 * The name the identifier provider gives the instrument's listings, when it gave one of an
 * instrument name's shape: preferred for the shared catalogue row over the name the first
 * importer's file gave (review 2, finding 3).
 */
export function providerName(listings: FigiListing[] | null | undefined, instrument: InstrumentFacts["instrument"]): string | null {
  return figiHints(listings, instrument)?.figiName ?? null;
}

/** OpenFIGI's exchange code ("LN", "US") and its type and sector labels ("Common Stock", "ETP", "Equity"). */
const FIGI_EXCH_CODE_SHAPE = /^[A-Z0-9]{1,4}$/;
const FIGI_LABEL_SHAPE = /^[A-Za-z][A-Za-z0-9 .,&()/-]{0,47}$/;

function shapedHint(value: string | null, shape: RegExp): string | null {
  const trimmed = value?.trim();
  return trimmed && shape.test(trimmed) ? trimmed : null;
}

/**
 * The hints a shared link stores from OpenFIGI's preferred listing. Each is kept only when it
 * has the shape of what it claims to be (a name only when it is an instrument name's shape).
 */
export function figiHints(listings: FigiListing[] | null | undefined, instrument: InstrumentFacts["instrument"]): ProviderHints | null {
  if (!listings || listings.length === 0) return null;
  const preferredSymbol = figiCandidates(listings, instrument, 1)[0];
  const primary = listings.find((listing) => preferredSymbol !== undefined && yahooSymbolForFigiListing(listing) === preferredSymbol) ?? listings[0];
  const name = primary.name?.trim();
  return {
    figiSecurityType: shapedHint(primary.securityType, FIGI_LABEL_SHAPE),
    figiMarketSector: shapedHint(primary.marketSector, FIGI_LABEL_SHAPE),
    figiExchCode: shapedHint(primary.exchCode, FIGI_EXCH_CODE_SHAPE),
    figiName: name && isInstrumentName(name) ? name : null
  };
}

/**
 * The window a candidate is fetched for: 30 days before the instrument's need (1 January of
 * the earliest trade year) to today, so an accepted listing's history already covers what the
 * refresh plans for it.
 */
export function candidateRange(facts: Pick<InstrumentFacts, "neededFrom">, now: Date): { from: LocalDate; to: LocalDate } {
  return { from: addDays(todayIn("UTC", facts.neededFrom), -BACKFILL_LEAD_DAYS), to: todayIn("UTC", now) };
}

/** One candidate's fetch, with the listing's version read before its request (`readListingVersion`). */
type CachedFetch = { range: { from: LocalDate; to: LocalDate }; result: DailyBarsResult; fetchId: string | null; version: ListingVersion };

/** Why a trade the cross-check would have converted was not compared (`fxSkipReasons`). */
export type FxSkipReason =
  /** This run's one FX request failed. */
  | "request_failed"
  /** The run's one FX request had already been made, for other currencies. */
  | "not_requested"
  /** The provider was asked and omitted the currency (it publishes no rates for it). */
  | "not_published"
  /** The answer had a malformed entry for the currency, so none of its rates were used (`wellFormedFxRates`). */
  | "malformed_answer"
  /** No rate within `FX_MAX_CARRY_DAYS` before the trade's own date, though the currency was asked for. */
  | "no_rate_near_date";

export type ResolutionContext = {
  prisma: PrismaClient;
  providers: MarketDataProviders;
  now: Date;
  dryRun: boolean;
  /** The limits of every transaction this run makes (`REQUEST_TRANSACTION_OPTIONS` inside a request). */
  transactions: TransactionLimits;
  cache: Map<string, CachedFetch>;
  /**
   * EUR-based rates loaded for the cross-check (`loadFx`): `quotes` and `from` say what `rows`
   * covers. `fetched`: this run's one FX request was made, for `requested`; `failed`: it failed;
   * `omitted`: the currencies it answered without; `malformed`: the currencies whose answer had a
   * malformed entry (none of their rates were used); `dryRows`: its rates in a dry run, which
   * writes nothing.
   */
  fx: {
    rows: Array<{ date: LocalDate; quote: string; rate: Decimal }>;
    quotes: Set<string>;
    from: LocalDate | null;
    fetched: boolean;
    failed: boolean;
    requested: Set<string>;
    omitted: Set<string>;
    malformed: Set<string>;
    dryRows: Array<{ date: LocalDate; quote: string; rate: Decimal }>;
  };
  requests: { yahoo: number; openfigi: number; frankfurter: number };
};

export function createResolutionContext(p: {
  prisma: PrismaClient;
  providers: MarketDataProviders;
  now: Date;
  dryRun?: boolean;
  transactions?: TransactionLimits;
}): ResolutionContext {
  return {
    prisma: p.prisma,
    providers: p.providers,
    now: p.now,
    dryRun: p.dryRun === true,
    transactions: p.transactions ?? TRANSACTION_OPTIONS,
    cache: new Map(),
    fx: { rows: [], quotes: new Set(), from: null, fetched: false, failed: false, requested: new Set(), omitted: new Set(), malformed: new Set(), dryRows: [] },
    requests: { yahoo: 0, openfigi: 0, frankfurter: 0 }
  };
}

async function fetchCandidate(ctx: ResolutionContext, symbol: string, range: { from: LocalDate; to: LocalDate }): Promise<CachedFetch> {
  const cached = ctx.cache.get(symbol);
  if (cached && cached.range.from <= range.from && cached.range.to >= range.to) return cached;
  // Read before the request: storing these closes publishes only over this version.
  const version = await readListingVersion(ctx.prisma, { symbol });
  const result = await ctx.providers.prices.fetchDaily(symbol, range);
  ctx.requests.yahoo += 1;
  let fetchId: string | null = null;
  if (!ctx.dryRun) {
    const existing = await ctx.prisma.marketSymbol.findUnique({ where: { provider_symbol: { provider: YAHOO, symbol } }, select: { id: true } });
    const raw = result.raw;
    const fetch = await recordFetch(ctx.prisma, {
      provider: "yahoo",
      marketSymbolId: existing?.id ?? null,
      requestKey: requestKey(symbol, range),
      raw,
      outcome: fetchOutcome(result, raw),
      report: { range, purpose: "resolution" },
      errorMessage: result.kind === "error" ? result.message.slice(0, 500) : null
    });
    fetchId = fetch.id;
  }
  const entry = { range, result, fetchId, version };
  ctx.cache.set(symbol, entry);
  return entry;
}

/**
 * Loads stored EUR-based rates for `wanted` (major codes; EUR is the base) from `from`, less the
 * lookup's carry, unless what is loaded already covers them. In a dry run the rates this run's
 * request gave are added, as they were not written.
 */
async function loadFx(ctx: ResolutionContext, wanted: string[], from: LocalDate): Promise<void> {
  const quotes = wanted.filter((quote) => quote !== "EUR");
  if (quotes.every((quote) => ctx.fx.quotes.has(quote)) && ctx.fx.from !== null && ctx.fx.from <= from) return;
  const all = [...new Set([...ctx.fx.quotes, ...quotes])].sort();
  const start = ctx.fx.from && ctx.fx.from < from ? ctx.fx.from : from;
  const rows = await loadEcbRows(ctx.prisma, all, start);
  ctx.fx = { ...ctx.fx, rows: [...rows, ...ctx.fx.dryRows], quotes: new Set(all), from: start };
}

/**
 * This run's one Frankfurter request: every currency loaded so far and `wanted`, from the earliest
 * need loaded (less a week) to today. The range never comes from a trade's own date: the request
 * and its audit are shared. The rates are written (or kept for the run in a dry run) and loaded.
 */
async function fetchFxOnce(ctx: ResolutionContext, wanted: string[], from: LocalDate): Promise<void> {
  if (ctx.fx.fetched) return;
  ctx.fx.fetched = true;
  const quotes = [...new Set([...ctx.fx.quotes, ...wanted.filter((quote) => quote !== "EUR")])].sort();
  const start = ctx.fx.from && ctx.fx.from < from ? ctx.fx.from : from;
  ctx.fx.requested = new Set(quotes);
  const range = { from: addDays(start, -7), to: todayIn("UTC", ctx.now) };
  const key = `EUR->${quotes.join(",")} ${range.from}..${range.to}`;
  const result = await ctx.providers.fx.fetchRange(range, quotes);
  ctx.requests.frankfurter += 1;
  if (result.kind !== "ok") {
    ctx.fx.failed = true;
    if (!ctx.dryRun) await recordFetch(ctx.prisma, {
      provider: "frankfurter",
      requestKey: key,
      raw: result.raw,
      outcome: fetchOutcome({ kind: "error", rateLimited: result.rateLimited }, result.raw),
      errorMessage: result.message.slice(0, 500)
    });
    return;
  }
  // A currency with any malformed entry keeps none of its rates: it is neither answered nor omitted.
  const { rates, malformedQuotes } = wellFormedFxRates(result, quotes);
  ctx.fx.malformed = malformedQuotes;
  const answered = new Set(rates.map((row) => row.quote));
  ctx.fx.omitted = new Set(quotes.filter((quote) => !answered.has(quote) && !malformedQuotes.has(quote)));
  if (!ctx.dryRun) {
    await ctx.prisma.$transaction(async (tx) => {
      const fetch = await recordFetch(tx, {
        provider: "frankfurter",
        requestKey: key,
        raw: result.raw,
        outcome: MarketDataFetchOutcome.OK,
        report: { range, quotes, covered: [...answered].sort(), missingQuotes: [...ctx.fx.omitted], malformed: result.malformed ?? 0, malformedQuotes: [...malformedQuotes].sort(), purpose: "resolution" }
      });
      const written = await writeFxRates(tx, rates, fetch.id, ctx.now);
      await tx.marketDataFetch.update({ where: { id: fetch.id }, data: { rowsWritten: written.inserted + written.changed } });
    }, ctx.transactions);
  } else {
    ctx.fx.dryRows = rates.map((row) => ({ date: row.date, quote: row.quote, rate: D(row.rate) }));
  }
  // Reload everything from the start, with the new rows.
  ctx.fx.quotes = new Set();
  ctx.fx.from = null;
  await loadFx(ctx, quotes, start);
}

/** Why each conversion the cross-check skipped had no rate, from what this run's FX request did. */
export function fxSkipReasons(fx: Pick<ResolutionContext["fx"], "fetched" | "failed" | "requested" | "omitted" | "malformed">, missing: Array<{ from: string; to: string }>): FxSkipReason[] {
  const reasons = new Set<FxSkipReason>();
  for (const conversion of missing) {
    const quotes = [conversion.from, conversion.to].filter((quote) => quote !== "EUR");
    if (fx.failed) reasons.add("request_failed");
    else if (!fx.fetched || quotes.some((quote) => !fx.requested.has(quote))) reasons.add("not_requested");
    else if (quotes.some((quote) => fx.malformed.has(quote))) reasons.add("malformed_answer");
    else if (quotes.some((quote) => fx.omitted.has(quote))) reasons.add("not_published");
    else reasons.add("no_rate_near_date");
  }
  return [...reasons].sort();
}

/**
 * Whether a comparison that skipped conversions for these reasons is retried the next day: every
 * reason but `not_published`, which a retry the next day cannot change (it is rechecked after
 * `RECHECK_UNVERIFIED_DAYS` instead, `resolveInstrumentLinks`).
 */
export function fxSkipsRetryNextDay(reasons: FxSkipReason[]): boolean {
  return reasons.some((reason) => reason !== "not_published");
}

export type CandidateEvaluation =
  | {
      accepted: true;
      status: "RESOLVED" | "RESOLVED_UNVERIFIED";
      record: CandidateRecord;
      /** Every source that named the symbol (`Candidate.sources`). */
      sources: CandidateMethod[];
      /** The record a shared link stores (`sharedCandidateRecord`). */
      sharedRecord: CandidateRecord;
      result: OkBars;
      processed: ProcessedBars;
      range: { from: LocalDate; to: LocalDate };
      fetchId: string | null;
      /** The listing's version read before the fetch (`storeAcceptedListing` publishes only over it). */
      version: ListingVersion;
      quoteCurrency: string;
      /** Where the currency the closes were read in came from (`candidateCurrency`). */
      currencySource: CurrencySource;
      /** The listing's currency is not the provider's (an admin stated it). */
      currencyInferred: boolean;
      /** The listing's currency fields the check read when the chart stated no currency (`candidateCurrency`); null when it stated one. */
      currencyRead: ListingCurrency | null;
      priceCheck: PriceCheck;
      /** Why trades the check would have converted were not compared (`fxSkipReasons`); empty when none were skipped. */
      fxSkips: FxSkipReason[];
      /** Some priced trade is in another currency than the listing's, so the check converted it (or could not). */
      needsConversion?: boolean;
    }
  | {
      accepted: false;
      record: CandidateRecord;
      sources: CandidateMethod[];
      sharedRecord: CandidateRecord;
      failure: "not_found" | "transient" | "error" | "data" | "price_check";
      priceCheck: PriceCheck | null;
      fxSkips: FxSkipReason[];
      /** Present when the listing fetched (a currency or cross-check failure). */
      fetched?: {
        result: OkBars;
        processed: ProcessedBars;
        range: { from: LocalDate; to: LocalDate };
        fetchId: string | null;
        version: ListingVersion;
        quoteCurrency: string | null;
        currencySource: CurrencySource | null;
        currencyInferred: boolean;
        currencyRead: ListingCurrency | null;
      };
    };

/**
 * Fetches and validates one candidate listing for an instrument. Throws RateLimitedAbort on 429.
 * `sources` are every source that named the symbol (default: `method` alone); `statedCurrency` is
 * the currency an admin stated for the listing, passed for a manual link and for a user's own
 * check, choice, or lookup (`candidateCurrency`; `evaluateForUser` in `src/lib/listings/choose.ts`).
 * Automatic resolution never passes it.
 */
export async function evaluateCandidate(
  ctx: ResolutionContext,
  facts: InstrumentFacts,
  symbol: string,
  method: CandidateMethod,
  options: { sources?: CandidateMethod[]; statedCurrency?: string | null } = {}
): Promise<CandidateEvaluation> {
  const sources = options.sources?.length ? options.sources : [method];
  const range = candidateRange(facts, ctx.now);
  const { result, fetchId, version, range: fetchedRange } = await fetchCandidate(ctx, symbol, range);
  if (result.kind === "error" && result.rateLimited) throw new RateLimitedAbort("yahoo");
  if (result.kind === "not_found") {
    const record: CandidateRecord = { symbol, method, outcome: "not_found", detail: "provider has no data for this symbol" };
    return { accepted: false, failure: "not_found", priceCheck: null, record, sources, sharedRecord: record, fxSkips: [] };
  }
  if (result.kind === "error") {
    const record: CandidateRecord = { symbol, method, outcome: "error", detail: result.message.slice(0, 300) };
    return { accepted: false, failure: result.retryable ? "transient" : "error", priceCheck: null, record, sources, sharedRecord: record, fxSkips: [] };
  }

  const processed = processDailyBars(result);
  const today = todayIn("UTC", ctx.now);
  const ledgerFrom = addDays(todayIn("UTC", facts.firstTransaction), -LEDGER_RANGE_MARGIN_DAYS);
  const ledgerTo = facts.held ? today : addDays(todayIn("UTC", facts.lastTransaction), LEDGER_RANGE_MARGIN_DAYS);
  const inRange = processed.closes.filter((row) => row.date >= ledgerFrom && row.date <= ledgerTo);
  const currency = await candidateCurrency(ctx, result, symbol, options.statedCurrency ?? null);
  const fetched = {
    result,
    processed,
    range: fetchedRange,
    fetchId,
    version,
    quoteCurrency: currency.ok ? currency.currency : null,
    currencySource: currency.ok ? currency.source : null,
    currencyInferred: currency.ok ? currency.source === "admin" : false,
    currencyRead: currency.read
  };
  if (inRange.length === 0) {
    const span = processed.closes.length ? `listing has closes ${processed.closes[0].date}..${processed.closes[processed.closes.length - 1].date}` : "listing returned no closes";
    const record: CandidateRecord = { symbol, method, outcome: "no_bars_in_range", detail: `${span}; ledger activity ${ledgerFrom}..${ledgerTo}` };
    return { accepted: false, failure: "data", priceCheck: null, fetched, record, sources, sharedRecord: sharedCandidateRecord(record, span), fxSkips: [] };
  }
  if (!currency.ok) {
    const record: CandidateRecord = { symbol, method, outcome: "no_currency", detail: "provider stated no quote currency, and the listing records none a provider stated" };
    return { accepted: false, failure: "data", priceCheck: null, fetched, record, sources, sharedRecord: sharedCandidateRecord(record), fxSkips: [] };
  }

  const quoteMajor = majorCurrency(currency.currency);
  const foreign = [...new Set(facts.trades.map((trade) => majorCurrency(normalizeQuoteCurrency(trade.currency) ?? trade.currency)))].filter(
    (code) => code !== quoteMajor
  );
  const timeZone = result.meta.exchangeTimezone ?? "UTC";
  const check = (fx: EcbLookup | null, missingFx?: Array<{ from: string; to: string; date: LocalDate }>) =>
    crossCheckTrades({ trades: facts.trades, closes: processed.closes, ranges: processed.ranges, quoteCurrency: currency.currency, timeZone, fx, missingFx });
  let priceCheck: PriceCheck;
  let fxSkips: FxSkipReason[] = [];
  if (foreign.length > 0 && facts.trades.length > 0) {
    // Rates from the instrument's need (1 January of the first trade year), less the price
    // fetch's lead: stored ones first, then this run's one request when a trade lacks a rate
    // near its own date.
    const wanted = [...foreign, quoteMajor];
    await loadFx(ctx, wanted, range.from);
    let missing: Array<{ from: string; to: string; date: LocalDate }> = [];
    priceCheck = check(createEcbLookup(ctx.fx.rows), missing);
    if (missing.length > 0 && !ctx.fx.fetched) {
      await fetchFxOnce(ctx, wanted, range.from);
      missing = [];
      priceCheck = check(createEcbLookup(ctx.fx.rows), missing);
    }
    fxSkips = fxSkipReasons(ctx.fx, missing);
  } else {
    priceCheck = check(null);
  }
  const currencyNote = currency.source === "stored"
    ? `; currency ${currency.currency} as the listing records it`
    : currency.source === "admin"
      ? `; currency ${currency.currency} as an admin stated it`
      : "";
  const accepted = {
    accepted: true as const,
    sources,
    result,
    processed,
    range: fetchedRange,
    fetchId,
    version,
    quoteCurrency: currency.currency,
    currencySource: currency.source,
    currencyInferred: currency.source === "admin",
    currencyRead: currency.read,
    priceCheck,
    fxSkips,
    needsConversion: foreign.length > 0
  };
  if (priceCheck.anchors === 0) {
    const record: CandidateRecord = { symbol, method, outcome: "unverified", detail: `${describePriceCheck(priceCheck)}${currencyNote}` };
    return { ...accepted, status: "RESOLVED_UNVERIFIED", record, sharedRecord: sharedCandidateRecord(record) };
  }
  if (priceCheck.passed) {
    const record: CandidateRecord = { symbol, method, outcome: "passed", detail: `${describePriceCheck(priceCheck)}${currencyNote}` };
    return { ...accepted, status: "RESOLVED", record, sharedRecord: sharedCandidateRecord(record) };
  }
  const record: CandidateRecord = { symbol, method, outcome: "price_check_failed", detail: `${describePriceCheck(priceCheck)}${currencyNote}` };
  return { accepted: false, failure: "price_check", priceCheck, fetched, record, sources, sharedRecord: sharedCandidateRecord(record), fxSkips };
}

/** `provider`: the chart states it; `stored`: the listing records a provider's earlier answer; `admin`: an admin stated it (a manual link, or a user's own check of the listing). */
export type CurrencySource = "provider" | "stored" | "admin";

/** `read`: the listing's currency fields when the chart stated none (what the choice depended on); null when it stated one. */
type CandidateCurrency = ({ ok: true; currency: string; source: CurrencySource } | { ok: false }) & { read: ListingCurrency | null };

/**
 * The currency a candidate's closes are read in: the chart's own answer; else the currency the
 * shared listing records from a provider's earlier answer (valuation reads its closes in that
 * currency for every holder, so this check reads them the same way); else, for a manual link
 * and a user's own check only, the currency the admin stated. Nothing else: a currency inferred from the resolving
 * user's trades would make one user's ledger choose the unit of every holder's closes, so a
 * listing whose provider states none is not taken automatically (`no_currency`), and a currency a
 * listing records without a provider having stated it (an admin's, or an earlier build's
 * inference: `listingCurrencyOrigin`) is not one a resolution relies on.
 */
async function candidateCurrency(ctx: ResolutionContext, result: OkBars, symbol: string, stated: string | null): Promise<CandidateCurrency> {
  const reported = normalizeQuoteCurrency(result.meta.currencyRaw);
  if (reported) return { ok: true, currency: reported, source: "provider", read: null };
  const stored = await ctx.prisma.marketSymbol.findUnique({
    where: { provider_symbol: { provider: YAHOO, symbol: result.symbol || symbol } },
    select: { quoteCurrency: true, providerCurrencyRaw: true, currencyInferred: true }
  });
  const read = stored ?? NO_LISTING_CURRENCY;
  if (stored?.quoteCurrency && listingCurrencyOrigin(stored) === "provider") return { ok: true, currency: stored.quoteCurrency, source: "stored", read };
  if (stated) return { ok: true, currency: stated, source: "admin", read };
  return { ok: false, read };
}

/**
 * Stores an accepted listing for an instrument: the listing row, its closes and splits from the
 * candidate's fetch (recorded as a full-history fetch), and nothing else. Returns the listing
 * id and whether its stored data changed. Call inside a transaction.
 */
export async function storeAcceptedListing(
  tx: Prisma.TransactionClient,
  params: {
    symbol: string;
    result: OkBars;
    processed: ProcessedBars;
    range: { from: LocalDate; to: LocalDate };
    fetchId: string | null;
    /** The listing's version read before the candidate's fetch: the closes are stored only over it (`lockForPublication`). */
    version: ListingVersion;
    /** The currency an admin stated for a listing whose provider states none (a manual link, or a user's own check). */
    statedCurrency?: string | null;
    now: Date;
  }
): Promise<{ marketSymbolId: string; listingChanged: boolean }> {
  const symbol = params.result.symbol || params.symbol;
  const listing = await tx.marketSymbol.upsert({
    where: { provider_symbol: { provider: YAHOO, symbol } },
    update: {},
    create: { provider: YAHOO, symbol }
  });
  // The publication lock comes before the audit row, which references the listing (see
  // `lockForPublication`); `writeListingFetch` takes it again, a no-op in this transaction.
  await lockForPublication(tx, listing.id, params.version);
  let fetchId = params.fetchId;
  if (!fetchId) {
    const fetch = await recordFetch(tx, {
      provider: "yahoo",
      marketSymbolId: listing.id,
      requestKey: requestKey(symbol, params.range),
      raw: params.result.raw,
      outcome: MarketDataFetchOutcome.OK,
      isFullHistory: true,
      report: { range: params.range }
    });
    fetchId = fetch.id;
  }
  const written = await writeListingFetch(tx, {
    listing,
    result: params.result,
    processed: params.processed,
    range: params.range,
    fetchId,
    now: params.now,
    isFullHistory: true,
    version: params.version,
    statedCurrency: params.statedCurrency ?? null
  });
  await tx.marketDataFetch.update({
    where: { id: fetchId },
    data: {
      marketSymbolId: listing.id,
      // A superseded answer is no coverage: `lastFullFetchFrom` and the planner must not count it.
      isFullHistory: !written.superseded,
      rowsWritten: { increment: written.inserted + written.changed + written.splitsInserted + written.splitsChanged },
      report: {
        range: params.range,
        purpose: "resolution",
        ...(written.superseded ? { superseded: true, action: "superseded: another writer published since this request started" } : {}),
        bars: params.processed.closes.length,
        droppedGlitches: params.processed.dropped,
        ...(params.processed.unstorable.length ? { unstorableCloses: params.processed.unstorable } : {}),
        skipped: params.result.skipped ?? null,
        splits: params.processed.splits.length,
        inserted: written.inserted,
        changed: written.changed,
        splitsMissingFromProvider: written.splitsMissingFromProvider,
        currencyChange: written.currencyChange
      } as Prisma.InputJsonValue
    }
  });
  return { marketSymbolId: listing.id, listingChanged: written.listingChanged };
}

export type LinkResolutionResult = {
  instrumentId: string;
  name: string;
  ledgerSymbol: string | null;
  exchange: string | null;
  held: boolean;
  previousStatus: MarketLinkStatus | null;
  /**
   * The link's status, method, listing (`symbol`), and listing currency after this resolution: a
   * kept link's own (with `priceCheck` from this run's check of its listing, if it was tried), else
   * what this resolution found.
   */
  status: MarketLinkStatus;
  method: CandidateMethod | null;
  symbol: string | null;
  quoteCurrency: string | null;
  currencyInferred: boolean;
  /** Every attempt with its full detail (this request's response only; the link stores less). */
  candidates: CandidateRecord[];
  /** The cross-check's figures (this request's response only; the link stores pass or fail). */
  priceCheck: PriceCheck | null;
  /**
   * When the link was kept although another listing was accepted (`publication` "kept"): that
   * listing, which was evaluated and not published. Null otherwise.
   */
  evaluated: { status: MarketLinkStatus; method: CandidateMethod; symbol: string; quoteCurrency: string; currencyInferred: boolean; priceCheck: PriceCheck } | null;
  providerHints: ProviderHints;
  /**
   * Every candidate this resolution fetched, in the order tried, with this user's check of it
   * (request-only figures, never stored): the suggest route builds each suggestion's evidence from
   * these without fetching it again. `failure` is null when the listing fetched and has a quote
   * currency (its `priceCheck` then says whether it passed); `symbol` is the symbol requested.
   */
  evaluations: CandidateEvaluationSummary[];
  /** True when this resolution's decision was published to the link. */
  written: boolean;
  /**
   * What happened to the link: `published` (this decision is the link's now), `kept` (the
   * existing usable link stays, only its retry day moved), `skipped` (another decision was
   * recorded, or the facts or the listing's currency changed, while this one was made: nothing
   * written), `dry_run` (nothing written by request).
   */
  publication: "published" | "kept" | "skipped" | "dry_run";
};

export type CandidateEvaluationSummary = {
  symbol: string;
  method: CandidateMethod;
  priceCheck: PriceCheck | null;
  failure: "not_found" | "no_currency" | "no_bars_in_range" | "error" | null;
  quoteCurrency: string | null;
};

/** What a request may say about one evaluation (`LinkResolutionResult.evaluations`). */
export function summarizeEvaluation(evaluation: CandidateEvaluation): CandidateEvaluationSummary {
  const base = { symbol: evaluation.record.symbol, method: evaluation.record.method, priceCheck: evaluation.priceCheck };
  if (evaluation.accepted) return { ...base, failure: null, quoteCurrency: evaluation.quoteCurrency };
  const quoteCurrency = evaluation.fetched?.quoteCurrency ?? null;
  switch (evaluation.failure) {
    case "not_found":
      return { ...base, failure: "not_found", quoteCurrency };
    case "transient":
    case "error":
      return { ...base, failure: "error", quoteCurrency };
    case "data":
      return { ...base, failure: evaluation.record.outcome === "no_currency" ? "no_currency" : "no_bars_in_range", quoteCurrency };
    case "price_check":
      return { ...base, failure: null, quoteCurrency };
  }
}

export type LinkResolutionReport = {
  considered: number;
  /** What the evaluations found, whether or not it was published (see `published`). */
  resolved: number;
  unverified: number;
  unresolved: number;
  priceCheckFailed: number;
  /** Decisions written to links, links kept as they were, and publications skipped (`LinkResolutionResult.publication`). */
  published: number;
  kept: number;
  publicationSkipped: number;
  rateLimited: boolean;
  requests: { yahoo: number; openfigi: number; frankfurter: number };
  figiUnavailable: string | null;
  results: LinkResolutionResult[];
  changedInstrumentIds: string[];
  changedMarketSymbolIds: string[];
  /** A time budget ran out; `deferred` due instruments were left for the next run. */
  budgetExhausted: boolean;
  deferred: number;
};

const USABLE: MarketLinkStatus[] = [MarketLinkStatus.RESOLVED, MarketLinkStatus.RESOLVED_UNVERIFIED, MarketLinkStatus.MANUAL];
const AUTOMATIC_STATUSES: MarketLinkStatus[] = [
  MarketLinkStatus.RESOLVED,
  MarketLinkStatus.RESOLVED_UNVERIFIED,
  MarketLinkStatus.UNRESOLVED,
  MarketLinkStatus.PRICE_CHECK_FAILED
];

type DueCheckLink = DueLink & { revision: number };

/**
 * Whether a resolution for this user picks the link up without being asked by name: `linkIsDue`,
 * or, once, an automatic link no build with link revisions has written (`revision` 0) whose
 * instrument has an ISIN or FIGI the catalogue knows only as an alias: such a link may have been
 * resolved before the identifier was learned. The resolution's own write increments the
 * revision, so it is picked up once. A missing link is always due.
 */
export function dueForResolution(link: DueCheckLink | null | undefined, facts: Pick<InstrumentFacts, "identifiersFromAliases">, now: Date): boolean {
  if (!link) return true;
  if (linkIsDue(link, now)) return true;
  return link.revision === 0 && AUTOMATIC_STATUSES.includes(link.status) && (facts.identifiersFromAliases?.length ?? 0) > 0;
}

/**
 * Takes the instrument's row lock, the first of the locks every writer of a market link takes, in
 * this order: the instrument, its link, the listing (`setManualMarketLink` and
 * `markMarketLinkDue` take them in the same order). It writes the row without changing it, so an
 * import's serializable transaction that later learns an identifier for the instrument fails and
 * is retried, and then sees the link this transaction publishes.
 */
export async function lockInstrumentForLink(tx: Prisma.TransactionClient, instrumentId: string): Promise<void> {
  await tx.$executeRaw`UPDATE "Instrument" SET "name" = "name" WHERE "id" = ${instrumentId}`;
}

/** Locks an instrument's link row for the rest of the transaction and reads its revision and status; null when there is none. */
export async function lockLink(tx: Prisma.TransactionClient, instrumentId: string): Promise<{ revision: number; status: MarketLinkStatus } | null> {
  const rows = await tx.$queryRaw<Array<{ revision: number; status: MarketLinkStatus }>>`
    SELECT "revision", "status" FROM "InstrumentMarketLink" WHERE "instrumentId" = ${instrumentId} FOR UPDATE`;
  return rows[0] ?? null;
}

/** The ISIN and FIGI the catalogue knows for an instrument now (`withCanonicalIdentifiers`). */
async function currentIdentifiers(tx: Prisma.TransactionClient, instrument: InstrumentFacts["instrument"]): Promise<{ isin: string | null; figi: string | null }> {
  const [row, aliases] = await Promise.all([
    tx.instrument.findUniqueOrThrow({ where: { id: instrument.id }, select: { isin: true, figi: true } }),
    tx.instrumentAlias.findMany({
      where: { instrumentId: instrument.id, source: "canonical", aliasType: { in: ["isin", "figi", "ISIN", "FIGI"] } },
      select: { instrumentId: true, aliasType: true, aliasValue: true }
    })
  ]);
  const known = withCanonicalIdentifiers({ ...instrument, isin: row.isin, figi: row.figi }, aliases);
  return { isin: known.isin, figi: known.figi };
}

/**
 * Resolves links for the instruments in `facts` (one user's ledger, loaded in that user's
 * request) that have none, plus their links that are due (`dueForResolution`). `instrumentIds` or
 * `all` also re-check every other automatic link. MANUAL and NO_MARKET_DATA links are never
 * touched.
 *
 * The next day is stored as the link's retry day whenever the comparison was incomplete (OpenFIGI
 * or the search failed, a candidate's fetch failed transiently, the time budget ran out before
 * every candidate was fetched, or a trade could not be converted for a reason a retry can change:
 * `fxSkipsRetryNextDay`), even when a candidate was taken: the
 * missing answer might have given a closer listing. A trade whose currency the FX provider does
 * not publish has its comparison rechecked after `RECHECK_UNVERIFIED_DAYS`. Otherwise an
 * unverified link is re-checked after `RECHECK_UNVERIFIED_DAYS`, an unresolved or failed one
 * retried after `RETRY_UNRESOLVED_DAYS`, and a verified one has no retry day.
 *
 * A usable link (RESOLVED or RESOLVED_UNVERIFIED) is kept, and only its retry day moves, when the
 * re-check cannot replace it soundly: nothing was accepted and the comparison was incomplete;
 * nothing was accepted and its own listing was not rejected (it was not tried, or the provider
 * stated no currency for it); or another listing was accepted while the comparison was incomplete
 * and its own listing was not rejected (the winner might have lost to the listing whose
 * comparison could not be made). A listing is rejected when its check failed or the provider has
 * no data for it, as a candidate an identifier provider, the search, or the file named: a listing
 * evaluated only because a model suggested it rejects no link.
 *
 * A decision is published only over the link revision the facts were read with (or, without one,
 * the revision read before the provider requests), while the catalogue's ISIN and FIGI are still
 * the facts', and while the currency a stored listing gave the check is still the listing's. Locks
 * are taken in one order: the instrument, the link, the listing (`lockInstrumentForLink`).
 * `dryRun` fetches but writes nothing. Candidates are cross-checked against that user's trades
 * only, and a written link's need (`neededFrom`) is lowered to cover that user's first trade year.
 * The shared link stores the outcome only (its status, method, listing, provider hints, whether
 * the cross-check passed, and candidate details without the user's figures); the full figures are
 * in the returned report.
 */
export async function resolveInstrumentLinks(p: {
  prisma: PrismaClient;
  providers: MarketDataProviders;
  now: Date;
  dryRun?: boolean;
  instrumentIds?: string[];
  all?: boolean;
  /** The requesting user's instrument facts (`src/lib/ledger/instrument-facts.ts`). */
  facts: Map<string, InstrumentFacts>;
  /**
   * Starts no instrument, candidate fetch, or model request once the budget runs out (see
   * `budget.ts`), so at most one unit of provider work is still running at the deadline. An
   * instrument whose candidates were not all fetched has an incomplete comparison: a usable link
   * is kept and a candidate taken is published, each retried the next day; with neither, nothing
   * is written and the instrument stays due (`deferred`), unless it was the run's first, which
   * had the whole budget: that one is recorded with what was tried and retried the next day, so
   * that repeated runs always move on. The model is not asked about it. With a
   * budget, instruments never checked before go first, so a new import is priced first. Without
   * one (the command line) nothing stops.
   */
  budget?: TimeBudget;
  /**
   * The limits of the run's transactions: `REQUEST_TRANSACTION_OPTIONS` inside a request, so that
   * the FX store, the publication, and its fallback fit the route's duration. Without them the
   * command line's (`TRANSACTION_OPTIONS`).
   */
  transactions?: TransactionLimits;
  /**
   * WP29: model-suggested listings. For an instrument where no candidate passed, and while the
   * budget admits it, the source is asked and up to `MAX_SUGGESTED_CANDIDATES` of its listings
   * not already tried are evaluated (source `model_suggestion`), then the choice is made over
   * every evaluation. Such a listing is published only when it passed this user's trades and the
   * link was not usable; over a usable link it is reported (`evaluated`) and the link is kept.
   */
  suggest?: SuggestionSource;
}): Promise<LinkResolutionReport> {
  const { prisma, now } = p;
  const ctx = createResolutionContext(p);
  const report: LinkResolutionReport = {
    considered: 0,
    resolved: 0,
    unverified: 0,
    unresolved: 0,
    priceCheckFailed: 0,
    published: 0,
    kept: 0,
    publicationSkipped: 0,
    rateLimited: false,
    requests: ctx.requests,
    figiUnavailable: null,
    results: [],
    changedInstrumentIds: [],
    changedMarketSymbolIds: [],
    budgetExhausted: false,
    deferred: 0
  };

  const wanted = p.instrumentIds ? new Set(p.instrumentIds) : null;
  const ids = [...p.facts.keys()].filter((id) => !wanted || wanted.has(id));
  const links = new Map(
    (
      await prisma.instrumentMarketLink.findMany({
        where: { instrumentId: { in: ids } },
        include: { marketSymbol: { select: { symbol: true, quoteCurrency: true, providerCurrencyRaw: true, currencyInferred: true } } }
      })
    ).map((link) => [
      link.instrumentId,
      link
    ])
  );
  // Each instrument's need covers this user's first trade year and any earlier one recorded.
  const recordedNeeds = await instrumentNeeds(prisma, ids);
  const facts = new Map<string, InstrumentFacts>();
  for (const id of ids) {
    const entry = p.facts.get(id)!;
    const recorded = recordedNeeds.get(id) ?? null;
    facts.set(id, recorded && recorded < entry.neededFrom ? { ...entry, neededFrom: recorded } : entry);
  }
  const explicit = p.all === true || (p.instrumentIds?.length ?? 0) > 0;
  const due = [...facts.values()]
    .filter((entry) => {
      const link = links.get(entry.instrument.id);
      if (!link) return true;
      if (link.status === MarketLinkStatus.MANUAL || link.status === MarketLinkStatus.NO_MARKET_DATA) return false;
      return explicit || dueForResolution(link, entry, now);
    })
    .sort((a, b) => a.firstTransaction.getTime() - b.firstTransaction.getTime() || a.instrument.id.localeCompare(b.instrument.id));
  if (p.budget) due.sort((a, b) => Number(links.has(a.instrument.id)) - Number(links.has(b.instrument.id)));
  report.considered = due.length;
  if (due.length === 0) return report;
  if (!hasTimeFor(p.budget)) {
    report.budgetExhausted = true;
    report.deferred = due.length;
    return report;
  }

  // One batched OpenFIGI pass for every due instrument: candidates 3 and 4, and the hints
  // classification reads (TECH_PLAN 2.4: stored whatever the outcome).
  const figiByInstrument = new Map<string, FigiListing[] | null>();
  const jobs = due.map((entry) => ({ entry, job: figiJobFor(entry.instrument) })).filter((item) => item.job !== null);
  if (jobs.length > 0) {
    const mapped = await p.providers.ids.map(jobs.map((item) => item.job!));
    ctx.requests.openfigi += mapped.raw.length;
    jobs.forEach((item, index) => figiByInstrument.set(item.entry.instrument.id, mapped.results[index] ?? null));
    if (mapped.error) report.figiUnavailable = mapped.error;
    if (!ctx.dryRun) {
      for (const raw of mapped.raw) {
        const ok = raw.status !== null && raw.status >= 200 && raw.status < 300;
        await recordFetch(prisma, {
          provider: "openfigi",
          // Fixed: the number of identifiers a user's due set holds stays out of the shared audit.
          requestKey: "openfigi mapping",
          raw,
          outcome: ok ? MarketDataFetchOutcome.OK : fetchOutcome({ kind: "error", rateLimited: raw.status === 429 }, raw)
        });
      }
    }
  }

  for (const [index, entry] of due.entries()) {
    if (!hasTimeFor(p.budget)) {
      report.budgetExhausted = true;
      report.deferred += due.length - index;
      break;
    }
    const instrument = entry.instrument;
    const link = links.get(instrument.id) ?? null;
    const figiListings = figiByInstrument.get(instrument.id);
    const records: CandidateRecord[] = [];
    const sharedRecords: CandidateRecord[] = [];
    const evaluations: CandidateEvaluation[] = [];
    let firstFailedCheck: PriceCheck | null = null;
    // The identifier provider gave no usable answer for an instrument with a strong identifier.
    const figiFailed = figiJobFor(instrument) !== null && figiListings === null;
    // Whether a source, candidate, or conversion that could have changed the choice gave no answer.
    let incomplete = figiFailed;
    // A conversion the FX provider cannot give (it does not publish the currency): rechecked weekly.
    let unpublishedFx = false;
    // The budget ran out before every candidate was fetched (the comparison is then incomplete).
    let cutShort = false;
    try {
      // The search is this instrument's first provider request, inside the unit the budget
      // check above admitted.
      const isinMatches = await searchIsinMatches(ctx, instrument);
      if (isinMatches === null) incomplete = true;
      const candidates = candidateSymbols(instrument, figiListings, isinMatches);
      for (const candidate of candidates) {
        // Each fetch (with the run's one FX request it may make) is a unit of provider work: none
        // starts once the budget is spent, so at most one is still running at the deadline.
        if (!hasTimeFor(p.budget)) {
          cutShort = true;
          break;
        }
        const evaluation = await evaluateCandidate(ctx, entry, candidate.symbol, candidate.method, { sources: candidate.sources });
        evaluations.push(evaluation);
        records.push(evaluation.record);
        sharedRecords.push(evaluation.sharedRecord);
        // Trades this listing's check would have converted were not compared.
        if (fxSkipsRetryNextDay(evaluation.fxSkips)) incomplete = true;
        else if (evaluation.fxSkips.length > 0) unpublishedFx = true;
        if (evaluation.accepted) {
          // With no priced trade at all no later candidate could be verified either: take the
          // first unverified one an identifier provider gave, without fetching the rest.
          if (evaluation.status === "RESOLVED_UNVERIFIED" && entry.trades.length === 0 && hasTrustedSource(candidate.sources)) break;
          continue;
        }
        if (evaluation.failure === "price_check" && !firstFailedCheck) firstFailedCheck = evaluation.priceCheck;
        if (evaluation.failure === "transient") incomplete = true;
      }
      if (cutShort) {
        // Not every candidate was compared: a usable link is kept and a retry is scheduled, as after
        // a provider failure, and the model is not asked about a comparison that did not finish.
        incomplete = true;
        report.budgetExhausted = true;
      }
      // WP29's second pass: no candidate passed, so ask for suggestions while there is time.
      const passed = evaluations.some((evaluation) => evaluation.accepted && evaluation.status === "RESOLVED");
      if (p.suggest && !passed && !cutShort && hasTimeFor(p.budget)) {
        const answer = await p.suggest.suggest(instrument.id, p.budget);
        if (answer.kind === "suggested") {
          const tried = new Set(evaluations.flatMap((evaluation) => [evaluation.record.symbol, evaluation.accepted ? evaluation.result.symbol : ""]).filter(Boolean));
          for (const symbol of suggestionsToTry(answer.listings.map((listing) => listing.symbol), tried)) {
            // With no time left the listing stays unchecked; the review sees that from the stored
            // records (`suggestionsLeftUnchecked`) and asks again, at no model request.
            if (!hasTimeFor(p.budget)) break;
            const evaluation = await evaluateCandidate(ctx, entry, symbol, "model_suggestion", { sources: ["model_suggestion"] });
            evaluations.push(evaluation);
            records.push(evaluation.record);
            sharedRecords.push(evaluation.sharedRecord);
            if (fxSkipsRetryNextDay(evaluation.fxSkips)) incomplete = true;
            else if (evaluation.fxSkips.length > 0) unpublishedFx = true;
            // A guess that failed the check says nothing about the listings the catalogue named:
            // the link's status still comes from those (UNRESOLVED stays UNRESOLVED).
          }
        }
      }
    } catch (error) {
      if (error instanceof RateLimitedAbort) {
        report.rateLimited = true;
        break;
      }
      throw error;
    }

    const accepted = chooseCandidate(evaluations, ownListingTest(instrument), ownListingInTradeCurrencyTest(instrument));
    // Whether the existing usable link stays (see the doc comment).
    const usable = link !== null && USABLE.includes(link.status);
    if (cutShort && !accepted && !usable && index > 0) {
      // Cut short with nothing taken and no usable link, after earlier instruments used part of
      // the budget: nothing is written, so the instrument is not recorded as having no listing. It
      // stays as it was (no link, or its link still due), and the next run starts with it.
      report.deferred += 1;
      continue;
    }
    // The run's first instrument had the whole budget. Cut short all the same, it is recorded as
    // an incomplete comparison (below: what was tried, retried the next day), because another run
    // of the same length would stop at the same place and no later instrument would ever start.
    const yahooInstrumentType = accepted?.result.meta.instrumentType ?? null;
    const previousHints = (link?.providerHints ?? {}) as ProviderHints;
    const hints: ProviderHints = {
      ...previousHints,
      ...(figiHints(figiListings, instrument) ?? {}),
      ...(yahooInstrumentType ? { yahooInstrumentType } : {})
    };
    const status: MarketLinkStatus = accepted
      ? accepted.status === "RESOLVED"
        ? MarketLinkStatus.RESOLVED
        : MarketLinkStatus.RESOLVED_UNVERIFIED
      : firstFailedCheck
        ? MarketLinkStatus.PRICE_CHECK_FAILED
        : MarketLinkStatus.UNRESOLVED;
    const acceptedSymbol = accepted ? accepted.result.symbol || accepted.record.symbol : null;

    const existingSymbol = link?.marketSymbol?.symbol ?? null;
    const existingRejected =
      existingSymbol !== null &&
      evaluations.some((evaluation) => {
        // A listing evaluated only because a model suggested it is no verdict on the link: the
        // identifier providers did not name it this time (WP29: a suggestion never removes a link).
        if (evaluation.sources.length > 0 && evaluation.sources.every((source) => source === "model_suggestion")) return false;
        const symbol = evaluation.accepted ? evaluation.result.symbol || evaluation.record.symbol : evaluation.record.symbol;
        if (symbol !== existingSymbol || evaluation.accepted) return false;
        // A check that failed on the trades it could convert, while others were skipped for a
        // reason a retry can change, is not a verdict on the listing: the skipped trades might
        // have carried it.
        return evaluation.failure === "not_found" || (evaluation.failure === "price_check" && !fxSkipsRetryNextDay(evaluation.fxSkips));
      });
    // A listing only a model suggested replaces no usable link (WP29): it reaches this user as an
    // alternative, and the link stays for the identifier providers' next answer.
    const suggestionOnly = accepted !== null && accepted.sources.every((source) => source === "model_suggestion");
    const keepExisting =
      usable &&
      ((!accepted && incomplete) ||
        (!accepted && !existingRejected) ||
        (accepted !== null && incomplete && acceptedSymbol !== existingSymbol && !existingRejected) ||
        (suggestionOnly && acceptedSymbol !== existingSymbol));

    // A kept link is reported as the link it is: its own listing's columns, with this run's
    // check of that listing when it was tried; a different listing accepted is shown apart.
    const existingEvaluation = existingSymbol === null
      ? undefined
      : evaluations.find((evaluation) => (evaluation.accepted ? evaluation.result.symbol || evaluation.record.symbol : evaluation.record.symbol) === existingSymbol);
    const keptListing = link?.marketSymbol ?? null;
    const keptOrigin = keptListing ? listingCurrencyOrigin(keptListing) : null;
    const result: LinkResolutionResult = {
      instrumentId: instrument.id,
      name: instrument.name,
      ledgerSymbol: instrument.symbol,
      exchange: instrument.exchange,
      held: entry.held,
      previousStatus: link?.status ?? null,
      status: keepExisting ? link!.status : status,
      method: keepExisting ? ((link!.method as CandidateMethod | null) ?? null) : accepted ? accepted.record.method : null,
      symbol: keepExisting ? existingSymbol : acceptedSymbol,
      quoteCurrency: keepExisting ? (keptListing?.quoteCurrency ?? null) : (accepted?.quoteCurrency ?? null),
      currencyInferred: keepExisting ? keptOrigin === "admin" || keptOrigin === "trade_inferred" : (accepted?.currencyInferred ?? false),
      candidates: records,
      priceCheck: keepExisting ? (existingEvaluation?.priceCheck ?? null) : (accepted?.priceCheck ?? firstFailedCheck),
      evaluated:
        keepExisting && accepted !== null && acceptedSymbol !== existingSymbol
          ? {
              status: accepted.status === "RESOLVED" ? MarketLinkStatus.RESOLVED : MarketLinkStatus.RESOLVED_UNVERIFIED,
              method: accepted.record.method,
              symbol: acceptedSymbol!,
              quoteCurrency: accepted.quoteCurrency,
              currencyInferred: accepted.currencyInferred,
              priceCheck: accepted.priceCheck
            }
          : null,
      providerHints: hints,
      evaluations: evaluations.map(summarizeEvaluation),
      written: false,
      publication: ctx.dryRun ? "dry_run" : keepExisting ? "kept" : "skipped"
    };
    if (accepted?.status === "RESOLVED") report.resolved += 1;
    else if (accepted) report.unverified += 1;
    else if (status === MarketLinkStatus.PRICE_CHECK_FAILED) report.priceCheckFailed += 1;
    else report.unresolved += 1;

    // The revision the decision was made over: the one read with the facts, else the one read above.
    const expectedRevision = entry.linkRevision !== undefined ? entry.linkRevision : (link?.revision ?? null);

    if (!ctx.dryRun && keepExisting) {
      // The link stays; its retry day moves (the next day when the comparison was incomplete, else
      // its status's usual recheck), unless it changed since it was read.
      const nextAttemptAt = incomplete
        ? retryDay(now, RETRY_AFTER_TRANSIENT_DAYS)
        : link!.status === MarketLinkStatus.RESOLVED && !unpublishedFx
          ? null
          : retryDay(now, RECHECK_UNVERIFIED_DAYS);
      const kept =
        expectedRevision === null
          ? { count: 0 }
          : await prisma.$transaction(async (tx) => {
              await lockInstrumentForLink(tx, instrument.id);
              return tx.instrumentMarketLink.updateMany({
                where: { instrumentId: instrument.id, revision: expectedRevision },
                data: { nextAttemptAt, revision: { increment: 1 } }
              });
            }, ctx.transactions);
      if (kept.count === 1) report.kept += 1;
      else {
        result.publication = "skipped";
        report.publicationSkipped += 1;
      }
    }
    if (!ctx.dryRun && !keepExisting) {
      // An incomplete comparison is retried the next day, even after a candidate was taken or a
      // check failed: what the missing answer would have given was never compared.
      const nextAttemptAt = incomplete
        ? retryDay(now, RETRY_AFTER_TRANSIENT_DAYS)
        : status === MarketLinkStatus.RESOLVED
          ? unpublishedFx
            ? retryDay(now, RECHECK_UNVERIFIED_DAYS)
            : null
          : retryDay(now, status === MarketLinkStatus.RESOLVED_UNVERIFIED ? RECHECK_UNVERIFIED_DAYS : RETRY_UNRESOLVED_DAYS);
      let marketSymbolId: string | null = null;
      const published = await prisma.$transaction(async (tx) => {
        // Locks in the one order every link writer uses: the instrument, the link, the listing.
        await lockInstrumentForLink(tx, instrument.id);
        const current = await lockLink(tx, instrument.id);
        // The link is published only while it holds the revision the decision was made over: a
        // manual link, a NO_MARKET_DATA decision, another resolution, or a link made due by a
        // learned identifier since then is left as it is. Either way this user's need is recorded.
        const unchanged = expectedRevision === null ? current === null : current !== null && current.revision === expectedRevision;
        const identifiers = await currentIdentifiers(tx, instrument);
        const sameIdentifiers = identifiers.isin === instrument.isin && identifiers.figi === instrument.figi;
        if (!unchanged || !sameIdentifiers) {
          await lowerInstrumentNeed(tx, instrument.id, entry.neededFrom);
          return false;
        }
        if (current === null) {
          // No link was read and none is there: claim the row, or step back if another
          // transaction's insert of it wins (it waits for that one to commit or roll back).
          const claimed = await tx.instrumentMarketLink.createMany({
            data: [{ instrumentId: instrument.id, status, candidates: [], checkedAt: now, neededFrom: entry.neededFrom }],
            skipDuplicates: true
          });
          if (claimed.count === 0) {
            await lowerInstrumentNeed(tx, instrument.id, entry.neededFrom);
            return false;
          }
        }
        if (accepted) {
          // A check that read the closes in the currency the listing recorded holds only while
          // the listing still records it, as the same provider's answer.
          const listing = await tx.$queryRaw<ListingCurrency[]>`
            SELECT "quoteCurrency", "providerCurrencyRaw", "currencyInferred" FROM "MarketSymbol" WHERE "provider" = ${YAHOO} AND "symbol" = ${acceptedSymbol} FOR UPDATE`;
          if (accepted.currencyRead !== null && !sameListingCurrency(listing[0] ?? NO_LISTING_CURRENCY, accepted.currencyRead)) {
            throw new CurrencyChanged();
          }
          const stored = await storeAcceptedListing(tx, {
            symbol: accepted.record.symbol,
            result: accepted.result,
            processed: accepted.processed,
            range: accepted.range,
            fetchId: accepted.fetchId,
            version: accepted.version,
            now
          });
          marketSymbolId = stored.marketSymbolId;
          if (stored.listingChanged) report.changedMarketSymbolIds.push(stored.marketSymbolId);
        }
        await tx.instrumentMarketLink.update({
          where: { instrumentId: instrument.id },
          data: {
            marketSymbolId,
            status,
            method: accepted ? accepted.record.method : null,
            candidates: sharedRecords as unknown as Prisma.InputJsonValue,
            priceCheckPassed: result.priceCheck?.passed ?? null,
            providerHints: hints as Prisma.InputJsonValue,
            checkedAt: now,
            nextAttemptAt,
            revision: { increment: 1 }
          }
        });
        // The need only ever moves earlier (an import may have lowered it meanwhile).
        await lowerInstrumentNeed(tx, instrument.id, entry.neededFrom);
        const named = providerName(figiListings, instrument);
        if (named && named !== instrument.name) await tx.instrument.update({ where: { id: instrument.id }, data: { name: named } });
        return true;
      }, ctx.transactions).catch(async (error: unknown) => {
        if (!(error instanceof CurrencyChanged)) throw error;
        // The listing's currency changed since the check read it: nothing is published, and
        // this user's need is still recorded.
        await prisma.$transaction(async (tx) => {
          await lockInstrumentForLink(tx, instrument.id);
          await lowerInstrumentNeed(tx, instrument.id, entry.neededFrom);
        }, ctx.transactions);
        return false;
      });
      result.written = published;
      result.publication = published ? "published" : "skipped";
      if (published) report.published += 1;
      else report.publicationSkipped += 1;
      if (published && (!link || link.status !== status || link.marketSymbolId !== marketSymbolId)) {
        report.changedInstrumentIds.push(instrument.id);
      }
    }
    report.results.push(result);
  }
  report.changedMarketSymbolIds = [...new Set(report.changedMarketSymbolIds)];
  report.changedInstrumentIds = [...new Set(report.changedInstrumentIds)];
  return report;
}

/** Thrown inside a publication to roll it back: the listing's currency changed since the check read it. */
class CurrencyChanged extends Error {
  constructor() {
    super("The listing's currency changed since the check read it");
    this.name = "CurrencyChanged";
  }
}
