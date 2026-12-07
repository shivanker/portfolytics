/**
 * Wording for the holdings pages that server and client components both use. Kept in a
 * plain module: a constant imported from a "use client" file reaches a server component
 * as a client reference, not as the object.
 */
import type { LiveQuoteMark, LiveRateMark, PriceSource } from "@/lib/analytics/types";
import { quoteText, rateText } from "@/components/analytics/shared/live";

/** How a price was obtained, in the evidence strip's words. */
export const PRICE_SOURCE_LABELS: Record<PriceSource, string> = {
  MARKET: "Market close",
  MARKET_LIVE: "Live quote",
  MARKET_STALE: "Stale market close",
  BROKER_SNAPSHOT: "Broker snapshot",
  TRADE_INTERPOLATED: "Interpolated between trades",
  TRADE_CARRIED: "Last trade price",
  UNPRICED: "No usable price"
};

/**
 * The title of a live-priced cell (WP31): "Live quote · 15:42 · USD at live rate 1.3007 (08:10)"
 * (" · delayed" when its quote is; "Latest quote" once its session is over). Only the rate part
 * for a close converted at a live rate; null when nothing behind the price is live.
 */
export function livePriceTitle(mark: { liveQuote?: LiveQuoteMark | null; liveRate?: LiveRateMark | null }): string | null {
  const parts = [mark.liveQuote ? quoteText(mark.liveQuote) : null, mark.liveRate ? rateText(mark.liveRate) : null].filter((p): p is string => p !== null);
  return parts.length ? parts.join(" · ") : null;
}

/**
 * Where holding detail shows its last price's source and date (WP31): "Live quote · 15:42 · USD at
 * live rate 08:10" (the rate's time only); "As at 20 Nov 2026 · USD at live rate 08:10" for a close
 * converted live; null when nothing is live.
 */
export function liveLastPriceText(last: { date: string; liveQuote?: LiveQuoteMark | null; liveRate?: LiveRateMark | null }, asAt: (date: string) => string): string | null {
  if (!last.liveQuote && !last.liveRate) return null;
  const head = last.liveQuote ? quoteText(last.liveQuote) : asAt(last.date);
  return last.liveRate ? `${head} · ${rateText(last.liveRate, { withValue: false })}` : head;
}
