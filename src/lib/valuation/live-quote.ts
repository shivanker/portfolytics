/**
 * The rule for using a live quote (WP31; docs/PLAN.md "WP31", "The rule for using a quote"). Pure.
 * A quote prices an instrument only on the valuation date (the engine's last day), only while the
 * listing has no stored close of the quote's session, and only within a band of the last close: a
 * quote is never a close, and every earlier day is priced exactly as without it.
 */
import { daysBetween } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import { D, type Decimal } from "@/lib/decimal";
import { normalizeQuoteUnit } from "@/lib/valuation/fallback";
import { MARKET_FRESH_DAYS } from "@/lib/valuation/market-fresh";

export type ValuationQuote = {
  marketSymbolId: string;
  price: Decimal;
  currencyRaw: string | null;
  quotedAt: Date;
  sessionDate: LocalDate;
  sessionEnd: Date | null;
  delayed: boolean;
};

/** A quote off by more than this ratio either way from the last close, carried across known splits, is set aside. */
export const LIVE_QUOTE_BAND = 0.7; // kept when 0.7 < quote / close < 1 / 0.7
const BAND_LOW = D(LIVE_QUOTE_BAND);
const BAND_HIGH = D(1).div(LIVE_QUOTE_BAND);

export const QUOTE_SET_ASIDE = ["NOT_VALUATION_DATE", "NO_QUOTE", "NO_CLOSE", "NOT_NEWER", "AFTER_DATE", "TOO_OLD", "CURRENCY", "OUT_OF_BAND"] as const;
export type QuoteSetAside = (typeof QUOTE_SET_ASIDE)[number];
export type QuoteDecision = { use: true; price: Decimal; sessionDate: LocalDate } | { use: false; reason: QuoteSetAside };

/**
 * Whether a listing's quote prices instrument i on `date`; the first rule that fails is the reason:
 *
 * 1. `date` is the valuation date (`NOT_VALUATION_DATE`), the listing has a quote (`NO_QUOTE`) and a
 *    stored close on or before `date` (`NO_CLOSE`: a listing without history stays on the fallback chain);
 * 2. the quote's session is after the last close's date (`NOT_NEWER`: once the close is stored it
 *    wins) and on or before `date` (`AFTER_DATE`: a Tokyo Monday while the user's date is Sunday);
 * 3. `date` minus the session date is at most `MARKET_FRESH_DAYS` (`TOO_OLD`);
 * 4. its currency, normalised, is the listing's stored currency; a quote without one only for a
 *    listing whose currency the provider stated, never an admin's (`CURRENCY`);
 * 5. divided by the splits after its session up to `date` (normally none) it is in `date`'s units,
 *    and it lies strictly within `LIVE_QUOTE_BAND` of the last close carried across the splits up
 *    to the quote's session (`OUT_OF_BAND`: a split today the stored data does not show yet).
 */
export function decideQuote(input: {
  date: LocalDate;
  valuationDate: LocalDate;
  quote: ValuationQuote | null;
  /** The newest stored close on or before `date`, raw (its own session's units). */
  lastClose: { date: LocalDate; close: Decimal } | null;
  /** The listing's stored quote currency, normalised ("GBX" for pence). */
  listingCurrency: string;
  /** Whether the listing's currency was stated by the provider (`listingCurrencyOrigin` "provider"). */
  providerCurrency: boolean;
  /** The resolver's `splitFactorBetween` for this instrument and listing. */
  splitFactor: (from: LocalDate, to: LocalDate) => Decimal;
}): QuoteDecision {
  const { date, quote, lastClose } = input;
  if (date !== input.valuationDate) return { use: false, reason: "NOT_VALUATION_DATE" };
  if (!quote) return { use: false, reason: "NO_QUOTE" };
  if (!lastClose) return { use: false, reason: "NO_CLOSE" };
  if (quote.sessionDate <= lastClose.date) return { use: false, reason: "NOT_NEWER" };
  if (quote.sessionDate > date) return { use: false, reason: "AFTER_DATE" };
  if (daysBetween(quote.sessionDate, date) > MARKET_FRESH_DAYS) return { use: false, reason: "TOO_OLD" };
  if (quote.currencyRaw === null ? !input.providerCurrency : normalizeQuoteUnit(quote.currencyRaw) !== normalizeQuoteUnit(input.listingCurrency)) {
    return { use: false, reason: "CURRENCY" };
  }
  const afterSession = input.splitFactor(quote.sessionDate, date);
  const price = afterSession.eq(1) ? quote.price : quote.price.div(afterSession);
  const closeAtSession = lastClose.close.div(input.splitFactor(lastClose.date, quote.sessionDate));
  if (!closeAtSession.gt(0)) return { use: false, reason: "OUT_OF_BAND" };
  const ratio = quote.price.div(closeAtSession);
  if (!ratio.gt(BAND_LOW) || !ratio.lt(BAND_HIGH)) return { use: false, reason: "OUT_OF_BAND" };
  return { use: true, price, sessionDate: quote.sessionDate };
}
