/**
 * Wording for the holdings pages that server and client components both use. Kept in a
 * plain module: a constant imported from a "use client" file reaches a server component
 * as a client reference, not as the object.
 */
import type { PriceSource } from "@/lib/analytics/types";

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
