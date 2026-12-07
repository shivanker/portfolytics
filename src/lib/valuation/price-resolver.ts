import type { PriceSource } from "@/lib/analytics/types";
import type { LocalDate } from "@/lib/analytics/types";
import { daysBetween } from "@/lib/analytics/dates";
import { Decimal } from "@/lib/decimal";
import {
  estimateFallbackPrice,
  normalizeQuoteUnit,
  type FallbackEstimate,
  type InstrumentFallback
} from "@/lib/valuation/fallback";
import { isMarketLink, type ValuationLink } from "@/lib/valuation/inputs";
import { decideQuote, type QuoteSetAside, type ValuationQuote } from "@/lib/valuation/live-quote";

import { MARKET_FRESH_DAYS } from "@/lib/valuation/market-fresh";

export { MARKET_FRESH_DAYS };

export type ResolvedPrice = {
  price: Decimal | null; // raw, in `currency` units
  currency: string | null; // "USD", "GBX", ...
  priceDate: LocalDate | null; // session or anchor date the price comes from
  source: PriceSource;
  /** Present for fallback prices: how the estimate was made. */
  fallback?: Pick<FallbackEstimate, "method" | "carriedDays">;
  /** Present for market prices: the close's age in calendar days. */
  marketAgeDays?: number;
  /** Present when a carried close crossed a split: the ratio it was divided by. */
  carriedSplitFactor?: Decimal;
  /** Present for a live quote (`MARKET_LIVE`, WP31): when it traded, its session's end, and whether it was delayed. */
  live?: { quotedAt: Date; sessionEnd: Date | null; delayed: boolean };
  /** Present on the valuation date when the listing had a quote that was set aside, and why (for the engine's issues). */
  quoteSetAside?: QuoteSetAside;
};

export interface PriceResolver {
  priceOn(instrumentId: string, date: LocalDate): ResolvedPrice;
}

/** Everything `explain` shows about one price point. */
/** What became of the listing's live quote on a day (WP31). */
export type QuoteExplanation = { decision: "USED" | QuoteSetAside; price: Decimal | null; quotedAt: Date | null; sessionDate: LocalDate | null };

/** The latest-close step of the market path. */
export type CloseStep =
  | { used: false; reason: "NO_LINK" | "NOT_A_MARKET_LINK" | "NO_QUOTE_CURRENCY" | "NO_CLOSES" | "BEFORE_FIRST_CLOSE"; firstCloseDate: LocalDate | null }
  | { used: true; closeDate: LocalDate; close: Decimal; rawClose: Decimal; carriedSplitFactor: Decimal; ageDays: number; firstCloseDate: LocalDate };

export type PriceExplanation = {
  instrumentId: string;
  date: LocalDate;
  link: ValuationLink | null;
  market: CloseStep & { quote: QuoteExplanation };
  fallback: (FallbackEstimate & { anchorCurrency: string | null; anchorCount: number; splitFactorAfter: Decimal | null }) | null;
  result: ResolvedPrice;
};

type Closes = { dates: LocalDate[]; closes: Decimal[] };

/**
 * Answers "what is the price of instrument i on calendar day D?" for one user's run
 * (TECH_PLAN 3.1 and 3.3).
 *
 * Market path: a RESOLVED, RESOLVED_UNVERIFIED, or MANUAL link with a listing and a quote
 * currency uses the latest stored close with session date ≤ D, in the listing's quote currency
 * (never `Instrument.currency`). A close more than 5 days old is MARKET_STALE. Before the
 * listing's first close, or without a usable link, the fallback chain prices it.
 *
 * Stored closes are the raw tape, in the share units of their own session. A close carried
 * forward from session P to day D is therefore divided by the ratio of every split that took
 * effect in (P, D], so it stays in the units the ledger quantity on D is in. Without this, a
 * missing ex-date close (the provider publishes it late) would value a post-split quantity at
 * the pre-split price. Provider split events decide the factor; when the provider has none in
 * that window, the ledger's own SPLIT rows do (the provider may not list the split yet).
 *
 * Live quotes (WP31): on `valuationDate` only, a market-priced position asks `decideQuote` whether
 * its listing's quote replaces the latest close (source `MARKET_LIVE`, price date the quote's
 * session). The fallback chain never reads a quote.
 */
export function createPriceResolver(params: {
  links: Map<string, ValuationLink>;
  prices: Map<string, Array<{ date: LocalDate; close: Decimal }>>;
  fallback: Map<string, InstrumentFallback>;
  /** Provider split events by listing id (`ValuationInputs.providerSplits`). */
  providerSplits?: Map<string, Array<{ exDate: LocalDate; ratio: Decimal }>>;
  /** Live quotes by listing id (`ValuationInputs.quotes`), used on `valuationDate` only. */
  quotes?: Map<string, ValuationQuote>;
  valuationDate?: LocalDate;
}): PriceResolver & { explain(instrumentId: string, date: LocalDate): PriceExplanation } {
  const closesByListing = new Map<string, Closes>();
  for (const [listingId, rows] of params.prices) {
    closesByListing.set(listingId, { dates: rows.map((r) => r.date), closes: rows.map((r) => r.close) });
  }

  function latestClose(closes: Closes, date: LocalDate): number {
    let lo = 0;
    let hi = closes.dates.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (closes.dates[mid] <= date) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found;
  }

  const ONE = new Decimal(1);

  /** Ratio of the splits that took effect after session `closeDate`, up to and including `date`. */
  function splitFactorBetween(instrumentId: string, listingId: string, closeDate: LocalDate, date: LocalDate): Decimal {
    if (closeDate >= date) return ONE;
    let provider = ONE;
    let providerSeen = false;
    for (const event of params.providerSplits?.get(listingId) ?? []) {
      if (event.exDate > closeDate && event.exDate <= date && event.ratio.gt(0)) {
        provider = provider.times(event.ratio);
        providerSeen = true;
      }
    }
    if (providerSeen) return provider;
    const ledger = params.fallback.get(instrumentId)?.splits;
    if (!ledger) return ONE;
    const after = ledger.after(date);
    return after.isZero() ? ONE : ledger.after(closeDate).div(after);
  }

  /** The latest close step (as before WP31). */
  function closeStep(instrumentId: string, date: LocalDate): CloseStep & { currency?: string } {
    const link = params.links.get(instrumentId);
    if (!link) return { used: false, reason: "NO_LINK", firstCloseDate: null };
    if (!isMarketLink(link)) return { used: false, reason: "NOT_A_MARKET_LINK", firstCloseDate: null };
    const closes = closesByListing.get(link.marketSymbolId);
    if (!link.quoteCurrency) return { used: false, reason: "NO_QUOTE_CURRENCY", firstCloseDate: closes?.dates[0] ?? null };
    if (!closes || !closes.dates.length) return { used: false, reason: "NO_CLOSES", firstCloseDate: null };
    const index = latestClose(closes, date);
    if (index < 0) return { used: false, reason: "BEFORE_FIRST_CLOSE", firstCloseDate: closes.dates[0] };
    const rawClose = closes.closes[index];
    const carriedSplitFactor = splitFactorBetween(instrumentId, link.marketSymbolId, closes.dates[index], date);
    return {
      used: true,
      closeDate: closes.dates[index],
      close: carriedSplitFactor.eq(1) ? rawClose : rawClose.div(carriedSplitFactor),
      rawClose,
      carriedSplitFactor,
      ageDays: daysBetween(closes.dates[index], date),
      firstCloseDate: closes.dates[0],
      currency: normalizeQuoteUnit(link.quoteCurrency)
    };
  }

  /** The listing's live quote on `date` (WP31): used, or why not; null price and times without a quote. */
  function quoteStep(instrumentId: string, date: LocalDate, close: ReturnType<typeof closeStep>): QuoteExplanation & { sessionEnd: Date | null; delayed: boolean } {
    const link = params.links.get(instrumentId);
    const quote = isMarketLink(link) ? params.quotes?.get(link.marketSymbolId) ?? null : null;
    const none = { price: null, quotedAt: quote?.quotedAt ?? null, sessionDate: quote?.sessionDate ?? null, sessionEnd: quote?.sessionEnd ?? null, delayed: quote?.delayed ?? false };
    if (date !== params.valuationDate) return { decision: "NOT_VALUATION_DATE", ...none };
    if (!quote || !isMarketLink(link) || !link.quoteCurrency) return { decision: "NO_QUOTE", ...none };
    if (!close.used) return { decision: "NO_CLOSE", ...none };
    const decision = decideQuote({
      date,
      valuationDate: params.valuationDate,
      quote,
      lastClose: { date: close.closeDate, close: close.rawClose },
      listingCurrency: link.quoteCurrency,
      providerCurrency: link.quoteCurrencyFromProvider === true,
      splitFactor: (from, to) => splitFactorBetween(instrumentId, link.marketSymbolId, from, to)
    });
    if (!decision.use) return { decision: decision.reason, ...none };
    return { decision: "USED", price: decision.price, quotedAt: quote.quotedAt, sessionDate: decision.sessionDate, sessionEnd: quote.sessionEnd, delayed: quote.delayed };
  }

  function marketStep(instrumentId: string, date: LocalDate): PriceExplanation["market"] & { currency?: string; live?: { sessionEnd: Date | null; delayed: boolean } } {
    const close = closeStep(instrumentId, date);
    const { sessionEnd, delayed, ...quote } = quoteStep(instrumentId, date, close);
    return { ...close, quote, ...(quote.decision === "USED" ? { live: { sessionEnd, delayed } } : {}) };
  }

  function fromFallback(estimate: FallbackEstimate): ResolvedPrice {
    return {
      price: estimate.price,
      currency: estimate.currency,
      priceDate: estimate.priceDate,
      source: estimate.source,
      fallback: { method: estimate.method, carriedDays: estimate.carriedDays }
    };
  }

  function priceOn(instrumentId: string, date: LocalDate): ResolvedPrice {
    const market = marketStep(instrumentId, date);
    if (market.used && market.quote.decision === "USED" && market.quote.price && market.quote.sessionDate && market.quote.quotedAt && market.live) {
      const ageDays = daysBetween(market.quote.sessionDate, date);
      return {
        price: market.quote.price,
        currency: market.currency ?? null,
        priceDate: market.quote.sessionDate,
        source: "MARKET_LIVE",
        marketAgeDays: ageDays,
        live: { quotedAt: market.quote.quotedAt, sessionEnd: market.live.sessionEnd, delayed: market.live.delayed }
      };
    }
    // A quote looked at on the valuation date and set aside for a reason the engine reports.
    const setAside = date === params.valuationDate && market.quote.decision !== "USED" && market.quote.decision !== "NO_QUOTE" && market.quote.decision !== "NOT_VALUATION_DATE" ? { quoteSetAside: market.quote.decision } : {};
    if (market.used) {
      return {
        ...setAside,
        price: market.close,
        currency: market.currency ?? null,
        priceDate: market.closeDate,
        source: market.ageDays <= MARKET_FRESH_DAYS ? "MARKET" : "MARKET_STALE",
        marketAgeDays: market.ageDays,
        ...(market.carriedSplitFactor.eq(1) ? {} : { carriedSplitFactor: market.carriedSplitFactor })
      };
    }
    return fromFallback(estimateFallbackPrice(params.fallback.get(instrumentId), date));
  }

  function explain(instrumentId: string, date: LocalDate): PriceExplanation {
    const market = marketStep(instrumentId, date);
    const fallback = params.fallback.get(instrumentId);
    const estimate = estimateFallbackPrice(fallback, date);
    const { currency: _currency, live: _live, ...marketOnly } = market;
    void _currency;
    void _live;
    return {
      instrumentId,
      date,
      link: params.links.get(instrumentId) ?? null,
      market: marketOnly as PriceExplanation["market"],
      fallback: {
        ...estimate,
        anchorCurrency: fallback?.currency ?? null,
        anchorCount: fallback?.anchors.length ?? 0,
        splitFactorAfter: fallback ? fallback.splits.after(date) : null
      },
      result: priceOn(instrumentId, date)
    };
  }

  return { priceOn, explain };
}
