import { describe, expect, it } from "vitest";
import type { MarketDataEnv } from "@/lib/env";
import { DEFAULT_YAHOO_USER_AGENT } from "@/lib/env";
import { createDefaultMarketDataProviders, MarketDataDisabledError } from "@/lib/market-data/providers";

const baseEnv: MarketDataEnv = {
  MARKET_DATA_ENABLED: true,
  MARKET_DATA_ALLOW_NETWORK_IN_TESTS: false,
  YAHOO_CHART_BASE_URL: "https://query1.finance.yahoo.com",
  YAHOO_USER_AGENT: DEFAULT_YAHOO_USER_AGENT,
  FRANKFURTER_BASE_URL: "https://api.frankfurter.dev",
  OPENFIGI_BASE_URL: "https://api.openfigi.com",
  OPENFIGI_API_KEY: undefined,
  MARKET_DATA_MIN_INTERVAL_MS: 1500
};

describe("network guard", () => {
  it("refuses to bind the network under vitest", () => {
    expect(process.env.VITEST).toBeTruthy();
    expect(() => createDefaultMarketDataProviders(baseEnv)).toThrow(/blocked under vitest/);
  });

  it("refuses when market data is disabled", () => {
    expect(() => createDefaultMarketDataProviders({ ...baseEnv, MARKET_DATA_ENABLED: false, MARKET_DATA_ALLOW_NETWORK_IN_TESTS: true })).toThrow(MarketDataDisabledError);
  });

  it("builds providers only with the explicit test opt-in (no request is made)", () => {
    const providers = createDefaultMarketDataProviders({ ...baseEnv, MARKET_DATA_ALLOW_NETWORK_IN_TESTS: true });
    expect([providers.prices.id, providers.fx.id, providers.ids.id]).toEqual(["yahoo", "frankfurter", "openfigi"]);
  });
});
