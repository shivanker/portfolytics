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
import { MarketDataFetchOutcome, MarketLinkStatus, Prisma, type InstrumentMarketLink, type PrismaClient } from "@prisma/client";
import { addDays, daysBetween, toLocalDate, todayIn } from "@/lib/analytics/dates";
import type { LocalDate, ProviderHints } from "@/lib/analytics/types";
import { D, type Decimal } from "@/lib/decimal";
import { majorCurrency, minorDivisor, normalizeQuoteCurrency, resolveQuoteCurrency } from "@/lib/market-data/currency";
import { exchangeSuffixCandidates, figiCandidates, listingsMatchingInstrument, ownListingOnExchangeTest, ownListingTest, yahooSymbolForFigiListing } from "@/lib/market-data/exchanges";
import { hasTimeFor, type TimeBudget } from "@/lib/market-data/budget";
import { BACKFILL_LEAD_DAYS, createEcbLookup, loadEcbRows, writeFxRates, type EcbLookup } from "@/lib/market-data/fx";
import { lowerInstrumentNeed } from "@/lib/market-data/needs";
import { RateLimitedAbort } from "@/lib/market-data/http";
import type { InstrumentFacts, PricedTrade } from "@/lib/market-data/facts";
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
  processDailyBars,
  recordFetch,
  requestKey,
  TRANSACTION_OPTIONS,
  writeListingFetch,
  type OkBars,
  type ProcessedBars
} from "@/lib/market-data/store";

export type CandidateMethod = "ledger_symbol" | "exchange_suffix" | "openfigi_figi" | "openfigi_isin" | "yahoo_isin" | "manual";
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
 * resolving user's trades, because the link stores the candidates in the order tried.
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
export function candidateSymbols(
  instrument: InstrumentFacts["instrument"],
  figiListings: FigiListing[] | null | undefined,
  isinMatches?: IsinMatch[] | null
): Array<{ symbol: string; method: CandidateMethod }> {
  const out: Array<{ symbol: string; method: CandidateMethod }> = [];
  // Every candidate is requested and stored as a symbol, so each must have a ticker's shape,
  // whichever provider named it.
  const push = (symbol: string | null | undefined, method: CandidateMethod) => {
    const trimmed = symbol?.trim();
    if (trimmed && isTickerSymbol(trimmed) && !out.some((entry) => entry.symbol === trimmed)) out.push({ symbol: trimmed, method });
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
 * - Before that comparison, when the instrument's own listing is known with its venue
 *   (`isOwnListingOnExchange`: the ledger's ticker with the suffix its exchange maps to), an
 *   identifier provider gave it (OpenFIGI, never only the search), its check needed no currency
 *   conversion (every priced trade is in its currency), and it passed, every passing listing
 *   whose check needed a conversion is out of the running, however much closer it sat: a trade
 *   against a day's close is noisier than `NEAR_TIE_MARGIN`, and without the rule the choice
 *   would turn on whether FX rates happened to be stored (with none, such a listing is only
 *   unverified). The own listing then still competes with the listings in the trades' currency
 *   as above, the near-tie margin included.
 * - Only when none passed, the first unverified candidate (no trade price could be compared
 *   with it) that came from an identifier provider or the file's symbol. A listing the search
 *   alone found is a guess until a trade price confirms it (the search answer names no ISIN,
 *   exchange, or share class), so it is never taken unverified: the link stays unresolved and
 *   is retried.
 */
export function chooseCandidate(
  evaluations: CandidateEvaluation[],
  isOwnListing?: (symbol: string) => boolean,
  isOwnListingOnExchange?: (symbol: string) => boolean
): AcceptedEvaluation | null {
  const fromIdentifier = (evaluation: CandidateEvaluation) => evaluation.record.method === "openfigi_figi" || evaluation.record.method === "openfigi_isin";
  const ownInTradeCurrency =
    isOwnListingOnExchange !== undefined &&
    evaluations.some(
      (evaluation) =>
        evaluation.accepted &&
        evaluation.status === "RESOLVED" &&
        evaluation.needsConversion === false &&
        fromIdentifier(evaluation) &&
        isOwnListingOnExchange(evaluation.record.symbol)
    );
  let best: AcceptedEvaluation | null = null;
  let fallback: AcceptedEvaluation | null = null;
  for (const evaluation of evaluations) {
    if (!evaluation.accepted) continue;
    // The own listing in the trades' currency passed: a listing that needed a conversion cannot win.
    if (ownInTradeCurrency && evaluation.status === "RESOLVED" && evaluation.needsConversion !== false) continue;
    if (evaluation.status === "RESOLVED") {
      if (!best || agreesBetter(evaluation.priceCheck, best.priceCheck)) best = evaluation;
    } else if (!fallback && evaluation.record.method !== "yahoo_isin") {
      fallback = evaluation;
    }
  }
  if (best && isOwnListing && !isOwnListing(best.record.symbol)) {
    let own: AcceptedEvaluation | null = null;
    for (const evaluation of evaluations) {
      if (!evaluation.accepted || evaluation.status !== "RESOLVED" || evaluation.record.method === "yahoo_isin") continue;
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

type CachedFetch = { range: { from: LocalDate; to: LocalDate }; result: DailyBarsResult; fetchId: string | null };

export type ResolutionContext = {
  prisma: PrismaClient;
  providers: MarketDataProviders;
  now: Date;
  dryRun: boolean;
  cache: Map<string, CachedFetch>;
  /** `failed`: this run's one FX request failed, so a rate it would have given is missing (`fxLookupFor`). */
  fx: { rows: Array<{ date: LocalDate; quote: string; rate: Decimal }>; quotes: Set<string>; from: LocalDate | null; fetched: boolean; failed: boolean };
  requests: { yahoo: number; openfigi: number; frankfurter: number };
};

export function createResolutionContext(p: { prisma: PrismaClient; providers: MarketDataProviders; now: Date; dryRun?: boolean }): ResolutionContext {
  return {
    prisma: p.prisma,
    providers: p.providers,
    now: p.now,
    dryRun: p.dryRun === true,
    cache: new Map(),
    fx: { rows: [], quotes: new Set(), from: null, fetched: false, failed: false },
    requests: { yahoo: 0, openfigi: 0, frankfurter: 0 }
  };
}

async function fetchCandidate(ctx: ResolutionContext, symbol: string, range: { from: LocalDate; to: LocalDate }): Promise<CachedFetch> {
  const cached = ctx.cache.get(symbol);
  if (cached && cached.range.from <= range.from && cached.range.to >= range.to) return cached;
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
  const entry = { range, result, fetchId };
  ctx.cache.set(symbol, entry);
  return entry;
}

/** The quotes among `quotes` with no rate in `rows` near `start` (within a week after it). */
function lackingQuotes(rows: ResolutionContext["fx"]["rows"], quotes: string[], start: LocalDate): string[] {
  return quotes.filter((quote) => !rows.some((row) => row.quote === quote && row.date <= addDays(start, 7)));
}

/**
 * EUR-based rates for the cross-check, from the database or (when absent) one Frankfurter
 * request. `incomplete` when a wanted rate is missing because that request failed (not because
 * the provider has no such currency): a trade the missing rate would have converted was not
 * compared, so the comparison is retried (`resolveInstrumentLinks`).
 */
async function fxLookupFor(ctx: ResolutionContext, quotes: string[], from: LocalDate): Promise<{ lookup: EcbLookup; incomplete: boolean }> {
  const wanted = quotes.filter((quote) => quote !== "EUR");
  const covered = wanted.every((quote) => ctx.fx.quotes.has(quote)) && ctx.fx.from !== null && ctx.fx.from <= from;
  if (!covered) {
    const allQuotes = [...new Set([...ctx.fx.quotes, ...wanted])].sort();
    const start = ctx.fx.from && ctx.fx.from < from ? ctx.fx.from : from;
    let rows = await loadEcbRows(ctx.prisma, allQuotes, start);
    const lacking = lackingQuotes(rows, allQuotes, start);
    if (lacking.length > 0 && !ctx.fx.fetched) {
      ctx.fx.fetched = true;
      const range = { from: addDays(start, -7), to: todayIn("UTC", ctx.now) };
      const result = await ctx.providers.fx.fetchRange(range, allQuotes);
      ctx.requests.frankfurter += 1;
      if (result.kind === "ok") {
        if (!ctx.dryRun) {
          await ctx.prisma.$transaction(async (tx) => {
            const fetch = await recordFetch(tx, {
              provider: "frankfurter",
              requestKey: `EUR->${allQuotes.join(",")} ${range.from}..${range.to}`,
              raw: result.raw,
              outcome: MarketDataFetchOutcome.OK,
              report: { range, missingQuotes: result.missingQuotes ?? [], purpose: "resolution" }
            });
            const written = await writeFxRates(tx, result.rates, fetch.id, ctx.now);
            await tx.marketDataFetch.update({ where: { id: fetch.id }, data: { rowsWritten: written.inserted + written.changed } });
          }, TRANSACTION_OPTIONS);
          rows = await loadEcbRows(ctx.prisma, allQuotes, start);
        } else {
          rows = [...rows, ...result.rates.map((row) => ({ date: row.date, quote: row.quote, rate: D(row.rate) }))];
        }
      } else {
        ctx.fx.failed = true;
        if (!ctx.dryRun) await recordFetch(ctx.prisma, {
          provider: "frankfurter",
          requestKey: `EUR->${allQuotes.join(",")} ${range.from}..${range.to}`,
          raw: result.raw,
          outcome: fetchOutcome({ kind: "error", rateLimited: result.rateLimited }, result.raw),
          errorMessage: result.message.slice(0, 500)
        });
      }
    }
    ctx.fx = { ...ctx.fx, rows, quotes: new Set(allQuotes), from: start };
  }
  return { lookup: createEcbLookup(ctx.fx.rows), incomplete: ctx.fx.failed && lackingQuotes(ctx.fx.rows, wanted, from).length > 0 };
}

export type CandidateEvaluation =
  | {
      accepted: true;
      status: "RESOLVED" | "RESOLVED_UNVERIFIED";
      record: CandidateRecord;
      /** The record a shared link stores (`sharedCandidateRecord`). */
      sharedRecord: CandidateRecord;
      result: OkBars;
      processed: ProcessedBars;
      range: { from: LocalDate; to: LocalDate };
      fetchId: string | null;
      quoteCurrency: string;
      currencyInferred: boolean;
      priceCheck: PriceCheck;
      /** The cross-check lacked FX rates because the FX request failed (`fxLookupFor`). */
      fxIncomplete?: boolean;
      /** Some priced trade is in another currency than the listing's, so the check converted it (or could not). */
      needsConversion?: boolean;
    }
  | {
      accepted: false;
      record: CandidateRecord;
      sharedRecord: CandidateRecord;
      failure: "not_found" | "transient" | "error" | "data" | "price_check";
      priceCheck: PriceCheck | null;
      fxIncomplete?: boolean;
      /** Present when the listing fetched (a currency or cross-check failure). */
      fetched?: { result: OkBars; processed: ProcessedBars; range: { from: LocalDate; to: LocalDate }; fetchId: string | null; quoteCurrency: string | null; currencyInferred: boolean };
    };

/** Fetches and validates one candidate listing for an instrument. Throws RateLimitedAbort on 429. */
export async function evaluateCandidate(
  ctx: ResolutionContext,
  facts: InstrumentFacts,
  symbol: string,
  method: CandidateMethod
): Promise<CandidateEvaluation> {
  const range = candidateRange(facts, ctx.now);
  const { result, fetchId, range: fetchedRange } = await fetchCandidate(ctx, symbol, range);
  if (result.kind === "error" && result.rateLimited) throw new RateLimitedAbort("yahoo");
  if (result.kind === "not_found") {
    const record: CandidateRecord = { symbol, method, outcome: "not_found", detail: "provider has no data for this symbol" };
    return { accepted: false, failure: "not_found", priceCheck: null, record, sharedRecord: record };
  }
  if (result.kind === "error") {
    const record: CandidateRecord = { symbol, method, outcome: "error", detail: result.message.slice(0, 300) };
    return { accepted: false, failure: result.retryable ? "transient" : "error", priceCheck: null, record, sharedRecord: record };
  }

  const processed = processDailyBars(result);
  const today = todayIn("UTC", ctx.now);
  const ledgerFrom = addDays(todayIn("UTC", facts.firstTransaction), -LEDGER_RANGE_MARGIN_DAYS);
  const ledgerTo = facts.held ? today : addDays(todayIn("UTC", facts.lastTransaction), LEDGER_RANGE_MARGIN_DAYS);
  const inRange = processed.closes.filter((row) => row.date >= ledgerFrom && row.date <= ledgerTo);
  const currency = await candidateCurrency(ctx, result, symbol, facts);
  const fetched = {
    result,
    processed,
    range: fetchedRange,
    fetchId,
    quoteCurrency: currency.ok ? currency.currency : null,
    currencyInferred: currency.ok ? currency.inferred : false
  };
  if (inRange.length === 0) {
    const span = processed.closes.length ? `listing has closes ${processed.closes[0].date}..${processed.closes[processed.closes.length - 1].date}` : "listing returned no closes";
    const record: CandidateRecord = { symbol, method, outcome: "no_bars_in_range", detail: `${span}; ledger activity ${ledgerFrom}..${ledgerTo}` };
    return { accepted: false, failure: "data", priceCheck: null, fetched, record, sharedRecord: sharedCandidateRecord(record, span) };
  }
  if (!currency.ok) {
    const detail = currency.reason === "mixed_trade_currencies" ? `provider currency null; ledger trades mix ${currency.currencies.join(", ")}` : "provider currency null and no priced trades to infer it from";
    const record: CandidateRecord = { symbol, method, outcome: "no_currency", detail };
    return { accepted: false, failure: "data", priceCheck: null, fetched, record, sharedRecord: sharedCandidateRecord(record) };
  }

  const quoteMajor = majorCurrency(currency.currency);
  const foreign = [...new Set(facts.trades.map((trade) => majorCurrency(normalizeQuoteCurrency(trade.currency) ?? trade.currency)))].filter(
    (code) => code !== quoteMajor
  );
  // Rates from the instrument's need (1 January of the first trade year), less the price
  // fetch's lead, never from a trade's own date: the request and its audit are shared.
  const rates = foreign.length > 0 && facts.trades.length > 0
    ? await fxLookupFor(ctx, [...foreign, quoteMajor], range.from)
    : null;
  const fxIncomplete = rates?.incomplete ?? false;
  const priceCheck = crossCheckTrades({
    trades: facts.trades,
    closes: processed.closes,
    ranges: processed.ranges,
    quoteCurrency: currency.currency,
    timeZone: result.meta.exchangeTimezone ?? "UTC",
    fx: rates?.lookup ?? null
  });
  const currencyNote = currency.source === "trades"
    ? `; currency ${currency.currency} inferred from ledger trades`
    : currency.source === "stored"
      ? `; currency ${currency.currency} as the listing records it`
      : "";
  if (priceCheck.anchors === 0) {
    const record: CandidateRecord = { symbol, method, outcome: "unverified", detail: `${describePriceCheck(priceCheck)}${currencyNote}` };
    return {
      accepted: true,
      status: "RESOLVED_UNVERIFIED",
      record,
      sharedRecord: sharedCandidateRecord(record),
      result,
      processed,
      range: fetchedRange,
      fetchId,
      quoteCurrency: currency.currency,
      currencyInferred: currency.inferred,
      priceCheck,
      fxIncomplete,
      needsConversion: foreign.length > 0
    };
  }
  if (priceCheck.passed) {
    const record: CandidateRecord = { symbol, method, outcome: "passed", detail: `${describePriceCheck(priceCheck)}${currencyNote}` };
    return {
      accepted: true,
      status: "RESOLVED",
      record,
      sharedRecord: sharedCandidateRecord(record),
      result,
      processed,
      range: fetchedRange,
      fetchId,
      quoteCurrency: currency.currency,
      currencyInferred: currency.inferred,
      priceCheck,
      fxIncomplete,
      needsConversion: foreign.length > 0
    };
  }
  const record: CandidateRecord = { symbol, method, outcome: "price_check_failed", detail: `${describePriceCheck(priceCheck)}${currencyNote}` };
  return { accepted: false, failure: "price_check", priceCheck, fetched, record, sharedRecord: sharedCandidateRecord(record), fxIncomplete };
}

type CandidateCurrency =
  | { ok: true; currency: string; inferred: boolean; source: "provider" | "stored" | "trades" }
  | { ok: false; reason: "no_trades" | "mixed_trade_currencies"; currencies: string[] };

/**
 * The currency a candidate's closes are read in. The provider's own answer wins. When the chart
 * omits it, the currency the shared listing already records is used (a provider's earlier answer,
 * or the inference its first resolution made): the listing is shared, and valuation reads its
 * closes in that currency for every holder, so this user's check must read them the same way.
 * Only a listing that records no currency at all takes one inferred from this user's priced trades
 * (`resolveQuoteCurrency`), and storage keeps that inference only while the listing has no other
 * (`writeListingFetch`).
 */
async function candidateCurrency(ctx: ResolutionContext, result: OkBars, symbol: string, facts: InstrumentFacts): Promise<CandidateCurrency> {
  const reported = normalizeQuoteCurrency(result.meta.currencyRaw);
  if (reported) return { ok: true, currency: reported, inferred: false, source: "provider" };
  const stored = await ctx.prisma.marketSymbol.findUnique({
    where: { provider_symbol: { provider: YAHOO, symbol: result.symbol || symbol } },
    select: { quoteCurrency: true, currencyInferred: true }
  });
  if (stored?.quoteCurrency) return { ok: true, currency: stored.quoteCurrency, inferred: stored.currencyInferred, source: "stored" };
  const inferred = resolveQuoteCurrency(null, facts.trades.map((trade) => trade.currency));
  return inferred.ok ? { ...inferred, source: "trades" } : inferred;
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
    quoteCurrency: string;
    currencyInferred: boolean;
    now: Date;
  }
): Promise<{ marketSymbolId: string; listingChanged: boolean }> {
  const symbol = params.result.symbol || params.symbol;
  const listing = await tx.marketSymbol.upsert({
    where: { provider_symbol: { provider: YAHOO, symbol } },
    update: {},
    create: { provider: YAHOO, symbol }
  });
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
    inferredCurrency: params.currencyInferred ? params.quoteCurrency : null
  });
  await tx.marketDataFetch.update({
    where: { id: fetchId },
    data: {
      marketSymbolId: listing.id,
      isFullHistory: true,
      rowsWritten: { increment: written.inserted + written.changed + written.splitsInserted + written.splitsChanged },
      report: {
        range: params.range,
        purpose: "resolution",
        bars: params.processed.closes.length,
        droppedGlitches: params.processed.dropped,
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
  status: MarketLinkStatus;
  method: CandidateMethod | null;
  symbol: string | null;
  quoteCurrency: string | null;
  currencyInferred: boolean;
  /** Every attempt with its full detail (this request's response only; the link stores less). */
  candidates: CandidateRecord[];
  /** The cross-check's figures (this request's response only; the link stores pass or fail). */
  priceCheck: PriceCheck | null;
  providerHints: ProviderHints;
  /** False when the existing link was kept (a transient failure while re-checking a good link). */
  written: boolean;
};

export type LinkResolutionReport = {
  considered: number;
  resolved: number;
  unverified: number;
  unresolved: number;
  priceCheckFailed: number;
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

/** The fields that make a link's decision: who or what set it, to which listing, and when it is next tried. */
type LinkDecision = Pick<InstrumentMarketLink, "status" | "marketSymbolId" | "method" | "manualByUserId" | "checkedAt" | "nextAttemptAt">;

function sameDay(a: Date | null, b: Date | null): boolean {
  return a === null || b === null ? a === b : a.getTime() === b.getTime();
}

/** Whether a link still holds the decision `read` had. Its need (`neededFrom`) is not part of it. */
export function sameDecision(current: LinkDecision, read: LinkDecision): boolean {
  return (
    current.status === read.status &&
    current.marketSymbolId === read.marketSymbolId &&
    current.method === read.method &&
    current.manualByUserId === read.manualByUserId &&
    sameDay(current.checkedAt, read.checkedAt) &&
    sameDay(current.nextAttemptAt, read.nextAttemptAt)
  );
}

/** A filter that matches the link only while it holds `read`'s decision. */
function decisionWhere(read: LinkDecision): Prisma.InstrumentMarketLinkWhereInput {
  return {
    status: read.status,
    marketSymbolId: read.marketSymbolId,
    method: read.method,
    manualByUserId: read.manualByUserId,
    checkedAt: read.checkedAt,
    nextAttemptAt: read.nextAttemptAt
  };
}

/** Locks an instrument's link row for the rest of the transaction and reads it; null when there is none. */
async function lockLink(tx: Prisma.TransactionClient, instrumentId: string): Promise<LinkDecision | null> {
  await tx.$queryRaw`SELECT 1 FROM "InstrumentMarketLink" WHERE "instrumentId" = ${instrumentId} FOR UPDATE`;
  return tx.instrumentMarketLink.findUnique({
    where: { instrumentId },
    select: { status: true, marketSymbolId: true, method: true, manualByUserId: true, checkedAt: true, nextAttemptAt: true }
  });
}

/**
 * Resolves links for the instruments in `facts` (one user's ledger, loaded in that user's
 * request) that have none, plus their links that are due (`linkIsDue`). `instrumentIds` or
 * `all` also re-check every other RESOLVED link. MANUAL and NO_MARKET_DATA links are never
 * touched.
 *
 * The next day is stored as the link's retry day whenever the comparison was incomplete (OpenFIGI
 * or the search failed, or a candidate's fetch failed transiently), even when a candidate was
 * taken: the missing answer might have given a closer listing. Otherwise an unverified link is
 * re-checked after `RECHECK_UNVERIFIED_DAYS`, an unresolved or failed one retried after
 * `RETRY_UNRESOLVED_DAYS`, and a verified one has no retry day. When a re-check of a usable link
 * cannot finish, the link is kept and only its retry day moves to the next day. `dryRun` fetches but writes nothing. Candidates are
 * cross-checked against that user's trades only, and a written link's need (`neededFrom`) is
 * lowered to cover that user's first trade year. The shared link stores the outcome only (its
 * status, method, listing, provider hints, whether the cross-check passed, and candidate
 * details without the user's figures); the full figures are in the returned report.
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
   * Stops before the next instrument once the budget runs out (see `budget.ts`). With a
   * budget, instruments never checked before go first, so a new import is priced first.
   */
  budget?: TimeBudget;
}): Promise<LinkResolutionReport> {
  const { prisma, now } = p;
  const ctx = createResolutionContext(p);
  const report: LinkResolutionReport = {
    considered: 0,
    resolved: 0,
    unverified: 0,
    unresolved: 0,
    priceCheckFailed: 0,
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
  const links = new Map(
    (await prisma.instrumentMarketLink.findMany({ where: { instrumentId: { in: [...p.facts.keys()].filter((id) => !wanted || wanted.has(id)) } } })).map((link) => [link.instrumentId, link])
  );
  // Each instrument's need covers this user's first trade year and any earlier one recorded.
  const facts = new Map<string, InstrumentFacts>();
  for (const [id, entry] of p.facts) {
    if (wanted && !wanted.has(id)) continue;
    const recorded = links.get(id)?.neededFrom ?? null;
    facts.set(id, recorded && recorded < entry.neededFrom ? { ...entry, neededFrom: recorded } : entry);
  }
  const explicit = p.all === true || (p.instrumentIds?.length ?? 0) > 0;
  const due = [...facts.values()]
    .filter((entry) => {
      const link = links.get(entry.instrument.id);
      if (!link) return true;
      if (link.status === MarketLinkStatus.MANUAL || link.status === MarketLinkStatus.NO_MARKET_DATA) return false;
      return explicit || linkIsDue(link, now);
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
          requestKey: `openfigi mapping x${jobs.length}`,
          raw,
          outcome: ok ? MarketDataFetchOutcome.OK : fetchOutcome({ kind: "error", rateLimited: raw.status === 429 }, raw)
        });
      }
    }
  }

  for (const [index, entry] of due.entries()) {
    if (!hasTimeFor(p.budget)) {
      report.budgetExhausted = true;
      report.deferred = due.length - index;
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
    // Whether a source or candidate that could have changed the choice gave no answer.
    let sawTransient = figiFailed;
    try {
      // The search is this instrument's first provider request, inside the unit the budget
      // check above admitted. The unit is bounded by `MAX_CANDIDATES` fetches after it.
      const isinMatches = await searchIsinMatches(ctx, instrument);
      if (isinMatches === null) sawTransient = true;
      const candidates = candidateSymbols(instrument, figiListings, isinMatches);
      for (const candidate of candidates) {
        const evaluation = await evaluateCandidate(ctx, entry, candidate.symbol, candidate.method);
        evaluations.push(evaluation);
        records.push(evaluation.record);
        sharedRecords.push(evaluation.sharedRecord);
        // A failed FX request left trades this listing's check would have converted uncompared.
        if (evaluation.fxIncomplete) sawTransient = true;
        if (evaluation.accepted) {
          // With no priced trade at all no later candidate could be verified either: take the
          // first unverified one an identifier provider gave, without fetching the rest.
          if (evaluation.status === "RESOLVED_UNVERIFIED" && entry.trades.length === 0 && candidate.method !== "yahoo_isin") break;
          continue;
        }
        if (evaluation.failure === "price_check" && !firstFailedCheck) firstFailedCheck = evaluation.priceCheck;
        if (evaluation.failure === "transient") sawTransient = true;
      }
    } catch (error) {
      if (error instanceof RateLimitedAbort) {
        report.rateLimited = true;
        break;
      }
      throw error;
    }

    const accepted = chooseCandidate(evaluations, ownListingTest(instrument), ownListingOnExchangeTest(instrument));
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
    const keepExisting = !accepted && sawTransient && link !== null && USABLE.includes(link.status);
    const result: LinkResolutionResult = {
      instrumentId: instrument.id,
      name: instrument.name,
      ledgerSymbol: instrument.symbol,
      exchange: instrument.exchange,
      held: entry.held,
      previousStatus: link?.status ?? null,
      status: keepExisting ? link!.status : status,
      method: accepted ? accepted.record.method : null,
      symbol: accepted ? accepted.result.symbol || accepted.record.symbol : null,
      quoteCurrency: accepted?.quoteCurrency ?? null,
      currencyInferred: accepted?.currencyInferred ?? false,
      candidates: records,
      priceCheck: accepted?.priceCheck ?? firstFailedCheck,
      providerHints: hints,
      written: false
    };
    if (accepted?.status === "RESOLVED") report.resolved += 1;
    else if (accepted) report.unverified += 1;
    else if (status === MarketLinkStatus.PRICE_CHECK_FAILED) report.priceCheckFailed += 1;
    else report.unresolved += 1;

    if (!ctx.dryRun && keepExisting) {
      // The re-check could not finish: the link stays as it was and is tried again the next day,
      // unless it changed since it was read (then whoever changed it decided).
      await prisma.instrumentMarketLink.updateMany({ where: { instrumentId: instrument.id, ...decisionWhere(link!) }, data: { nextAttemptAt: retryDay(now, RETRY_AFTER_TRANSIENT_DAYS) } });
    }
    if (!ctx.dryRun && !keepExisting) {
      // An incomplete comparison is retried the next day, even after a candidate was taken or a
      // check failed: what the missing answer would have given was never compared.
      const nextAttemptAt = sawTransient
        ? retryDay(now, RETRY_AFTER_TRANSIENT_DAYS)
        : status === MarketLinkStatus.RESOLVED
          ? null
          : retryDay(now, status === MarketLinkStatus.RESOLVED_UNVERIFIED ? RECHECK_UNVERIFIED_DAYS : RETRY_UNRESOLVED_DAYS);
      let marketSymbolId: string | null = null;
      const published = await prisma.$transaction(async (tx) => {
        // The link is published only while it is still the decision read before the provider
        // requests: a manual link, a NO_MARKET_DATA decision, another resolution, or a link made
        // due by an improved identifier that arrived meanwhile is left as it is. The row's lock
        // holds until this transaction ends. Either way this user's need is recorded.
        const current = await lockLink(tx, instrument.id);
        const unchanged = link ? current !== null && sameDecision(current, link) : current === null;
        if (!unchanged) {
          await lowerInstrumentNeed(tx, instrument.id, entry.neededFrom);
          return false;
        }
        if (!link) {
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
          const stored = await storeAcceptedListing(tx, {
            symbol: accepted.record.symbol,
            result: accepted.result,
            processed: accepted.processed,
            range: accepted.range,
            fetchId: accepted.fetchId,
            quoteCurrency: accepted.quoteCurrency,
            currencyInferred: accepted.currencyInferred,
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
            nextAttemptAt
          }
        });
        // The need only ever moves earlier (an import may have lowered it meanwhile).
        await lowerInstrumentNeed(tx, instrument.id, entry.neededFrom);
        const named = providerName(figiListings, instrument);
        if (named && named !== instrument.name) await tx.instrument.update({ where: { id: instrument.id }, data: { name: named } });
        return true;
      }, TRANSACTION_OPTIONS);
      result.written = published;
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
