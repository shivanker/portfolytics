/**
 * "Find a listing" on the review page (WP28): the user types a ticker or an ISIN for one of their
 * instruments and gets candidate listings with their own evidence.
 *
 * - An ISIN (check digit agreeing) goes to the price provider's search and OpenFIGI's mapping,
 *   and their listings are ordered as resolution orders them (`candidateSymbols`).
 * - A ticker gives itself and its exchange-suffix rewrites for the instrument's exchange.
 * - Anything else is 400 `NOT_A_TICKER_OR_ISIN` and makes no request.
 *
 * Up to `LOOKUP_EVALUATED` candidates are evaluated within the request's budget, without storing
 * their closes; the rest come back `NOT_FETCHED` for the user to check one by one. Lookup writes
 * nothing but the fetch audit. The query is never logged or stored except as the provider request
 * it became (and that request's audit row, as every provider request has).
 */
import { MarketDataFetchOutcome } from "@prisma/client";
import { isIsin, isTickerSymbol } from "@/lib/ledger/identifiers";
import { hasTimeFor, timeBudget } from "@/lib/market-data/budget";
import { exchangeSuffixCandidates } from "@/lib/market-data/exchanges";
import { RateLimitedAbort } from "@/lib/market-data/http";
import { BUDGET_RESERVE_MS, LISTING_REQUEST_BUDGET_MS } from "@/lib/market-data/jobs";
import { YAHOO_SYMBOL_PATTERN } from "@/lib/market-data/links";
import type { FigiListing } from "@/lib/market-data/providers/types";
import { candidateSymbols, createResolutionContext, figiJobFor, searchIsinMatches } from "@/lib/market-data/resolution";
import { fetchOutcome, recordFetch, REQUEST_TRANSACTION_OPTIONS, YAHOO } from "@/lib/market-data/store";
import { adminCurrencyOf, evaluateForUser, evaluationEvidence, instrumentOf, type ListingDeps } from "@/lib/listings/choose";
import { evidenceOf } from "@/lib/listings/evidence";
import { ListingRouteError } from "@/lib/listings/errors";
import { usableCurrency } from "@/lib/listings/review";
import type { ListingAlternative, LookupListingsRequest, LookupListingsResponse } from "@/lib/listings/types";
import type { VaultContext } from "@/lib/vault/context";

/** The longest query read. */
export const LOOKUP_QUERY_MAX_LENGTH = 40;
/** At most this many of a lookup's candidates are fetched in one request. */
export const LOOKUP_EVALUATED = 3;

/** What a query is: an ISIN (upper-cased, check digit agreeing), a ticker, or neither (null). */
export function classifyQuery(raw: string): { query: "ISIN"; value: string } | { query: "TICKER"; value: string } | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > LOOKUP_QUERY_MAX_LENGTH) return null;
  const upper = trimmed.toUpperCase();
  if (isIsin(upper)) return { query: "ISIN", value: upper };
  if (isTickerSymbol(trimmed) && YAHOO_SYMBOL_PATTERN.test(trimmed)) return { query: "TICKER", value: trimmed };
  return null;
}

export async function lookupListings(deps: ListingDeps, vault: VaultContext, req: LookupListingsRequest): Promise<LookupListingsResponse> {
  // The shape first: a query that is neither makes no request, whatever else holds.
  const classified = classifyQuery(req.query);
  if (!classified) throw new ListingRouteError("Type a ticker (such as VUSA.L) or an ISIN.", 400, "NOT_A_TICKER_OR_ISIN");
  const { facts } = await instrumentOf(deps, vault, req.instrumentToken);
  const providers = deps.providers;
  if (!providers) throw new ListingRouteError("Market data is turned off, so listings cannot be looked up.", 503, "MARKET_DATA_DISABLED");
  const now = deps.now ?? new Date();
  const budget = deps.budget ?? timeBudget(LISTING_REQUEST_BUDGET_MS, { reserveMs: BUDGET_RESERVE_MS });
  const ctx = createResolutionContext({ prisma: deps.prisma, providers, now, transactions: REQUEST_TRANSACTION_OPTIONS });
  let incomplete = false;
  let symbols: string[];

  try {
    if (classified.query === "ISIN") {
      // The instrument as the user's query names it: the typed ISIN, no FIGI, and no ticker (so the
      // file's own ticker is never tried in the identifier providers' place).
      const asked = { ...facts.instrument, isin: classified.value, figi: null, symbol: null };
      const isinMatches = await searchIsinMatches(ctx, asked);
      let figiListings: FigiListing[] | null = null;
      const job = figiJobFor(asked);
      if (job) {
        const mapped = await providers.ids.map([job]);
        ctx.requests.openfigi += mapped.raw.length;
        figiListings = mapped.results[0] ?? null;
        for (const raw of mapped.raw) {
          const ok = raw.status !== null && raw.status >= 200 && raw.status < 300;
          await recordFetch(deps.prisma, {
            provider: "openfigi",
            requestKey: "openfigi mapping",
            raw,
            outcome: ok ? MarketDataFetchOutcome.OK : fetchOutcome({ kind: "error", rateLimited: raw.status === 429 }, raw)
          });
        }
      }
      if (isinMatches === null || figiListings === null) incomplete = true;
      symbols = candidateSymbols(asked, figiListings, isinMatches).map((candidate) => candidate.symbol);
      if (symbols.length === 0 && isinMatches === null && figiListings === null) {
        throw new ListingRouteError("The price providers could not be reached. Try again later.", 502, "PROVIDER_ERROR");
      }
    } else {
      symbols = [classified.value, ...exchangeSuffixCandidates({ symbol: classified.value, exchange: facts.instrument.exchange, currency: facts.instrument.currency })];
    }
    symbols = [...new Set(symbols)];

    const stored = new Map(
      (await deps.prisma.marketSymbol.findMany({
        where: { provider: YAHOO, symbol: { in: symbols } },
        select: { symbol: true, exchangeName: true, quoteCurrency: true, providerCurrencyRaw: true, currencyInferred: true }
      })).map((listing) => [listing.symbol, listing])
    );
    const alternatives: ListingAlternative[] = [];
    for (const [index, symbol] of symbols.entries()) {
      const listing = stored.get(symbol);
      const base = { symbol, exchange: listing?.exchangeName ?? null, quoteCurrency: listing ? usableCurrency(listing) : null, origin: "LOOKUP" as const, foundBy: "your search" };
      if (index >= LOOKUP_EVALUATED || !hasTimeFor(budget)) {
        if (index < LOOKUP_EVALUATED) incomplete = true;
        alternatives.push({ ...base, evidence: evidenceOf({ check: null, failure: "not_fetched", pricedTrades: facts.trades.length }) });
        continue;
      }
      const evaluation = await evaluateForUser(ctx, facts, symbol, "user_lookup", adminCurrencyOf(listing));
      const fetched = evaluation.accepted ? evaluation : evaluation.fetched;
      alternatives.push({
        ...base,
        symbol: fetched?.result.symbol || symbol,
        exchange: fetched?.result.meta.exchangeName ?? base.exchange,
        quoteCurrency: fetched?.quoteCurrency ?? base.quoteCurrency,
        evidence: evaluationEvidence(evaluation, facts.trades.length)
      });
    }
    return { query: classified.query, alternatives, incomplete };
  } catch (error) {
    if (error instanceof RateLimitedAbort) throw new ListingRouteError("The price provider is busy. Try again in a few minutes.", 503, "PROVIDER_RATE_LIMITED");
    throw error;
  }
}
