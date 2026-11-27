/**
 * The only place that binds market-data adapters to the real network (TECH_PLAN 2.1).
 * Refuses when market data is disabled, and under vitest unless a test explicitly opts in,
 * so no test can reach a provider by accident.
 */
import type { MarketDataEnv } from "@/lib/env";
import { DEFAULT_HTTP_POLICY, RateLimiter, type HttpPolicy } from "@/lib/market-data/http";
import { createFrankfurterProvider } from "@/lib/market-data/providers/frankfurter";
import { createOpenFigiProvider } from "@/lib/market-data/providers/openfigi";
import type { MarketDataProviders } from "@/lib/market-data/providers/types";
import { createYahooProvider } from "@/lib/market-data/providers/yahoo";

export type { MarketDataProviders } from "@/lib/market-data/providers/types";

export const OPENFIGI_MIN_INTERVAL_MS = 3_000;
export const FRANKFURTER_MIN_INTERVAL_MS = 1_000;

export class MarketDataDisabledError extends Error {
  readonly status = 503;
  constructor(message = "Market data is disabled (MARKET_DATA_ENABLED is not \"true\")") {
    super(message);
    this.name = "MarketDataDisabledError";
  }
}

export function createDefaultMarketDataProviders(
  env: MarketDataEnv,
  options: { policy?: HttpPolicy } = {}
): MarketDataProviders {
  if (env.MARKET_DATA_ENABLED !== true) throw new MarketDataDisabledError();
  if (process.env.VITEST && env.MARKET_DATA_ALLOW_NETWORK_IN_TESTS !== true) {
    throw new Error("Market-data network access is blocked under vitest; inject fake providers instead");
  }
  const policy = options.policy ?? DEFAULT_HTTP_POLICY;
  const fetchImpl: typeof fetch = (input, init) => fetch(input, init);
  return {
    prices: createYahooProvider({
      baseUrl: env.YAHOO_CHART_BASE_URL,
      userAgent: env.YAHOO_USER_AGENT,
      fetchImpl,
      limiter: new RateLimiter(env.MARKET_DATA_MIN_INTERVAL_MS),
      policy
    }),
    fx: createFrankfurterProvider({
      baseUrl: env.FRANKFURTER_BASE_URL,
      fetchImpl,
      limiter: new RateLimiter(FRANKFURTER_MIN_INTERVAL_MS),
      policy
    }),
    ids: createOpenFigiProvider({
      baseUrl: env.OPENFIGI_BASE_URL,
      apiKey: env.OPENFIGI_API_KEY,
      fetchImpl,
      limiter: new RateLimiter(OPENFIGI_MIN_INTERVAL_MS),
      policy
    })
  };
}
