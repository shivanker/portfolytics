import { describe, expect, it } from "vitest";
import { wellFormedFxRates } from "@/lib/market-data/fx";
import { fxSkipReasons, fxSkipsRetryNextDay } from "@/lib/market-data/resolution";
import { listingCurrencyOrigin } from "@/lib/market-data/store";

const rates = [
  { date: "2024-06-03", quote: "GBP", rate: "0.85" },
  { date: "2024-06-03", quote: "USD", rate: "1.08" },
  { date: "2024-06-05", quote: "USD", rate: "1.09" }
];

describe("an FX answer with malformed entries", () => {
  it("keeps no rate of a currency with a malformed entry, and the other currencies' rates", () => {
    const kept = wellFormedFxRates({ rates, malformed: 1, malformedQuotes: ["USD"] }, ["GBP", "USD"]);
    expect(kept.rates).toEqual([rates[0]]);
    expect([...kept.malformedQuotes]).toEqual(["USD"]);
  });

  it("distrusts every requested currency when it does not say whose entries were malformed", () => {
    const kept = wellFormedFxRates({ rates, malformed: 2 }, ["GBP", "USD"]);
    expect(kept.rates).toEqual([]);
    expect([...kept.malformedQuotes].sort()).toEqual(["GBP", "USD"]);
  });

  it("keeps everything from a clean answer", () => {
    expect(wellFormedFxRates({ rates, malformed: 0, malformedQuotes: [] }, ["GBP", "USD"]).rates).toEqual(rates);
    expect(wellFormedFxRates({ rates }, ["GBP", "USD"]).rates).toEqual(rates);
  });

  it("makes a skipped conversion a malformed answer, retried the next day, not an unpublished currency", () => {
    const fx = { fetched: true, failed: false, requested: new Set(["GBP", "USD"]), omitted: new Set<string>(), malformed: new Set(["GBP"]) };
    const reasons = fxSkipReasons(fx, [{ from: "USD", to: "GBP" }]);
    expect(reasons).toEqual(["malformed_answer"]);
    expect(fxSkipsRetryNextDay(reasons)).toBe(true);
    expect(fxSkipReasons({ ...fx, malformed: new Set(), omitted: new Set(["GBP"]) }, [{ from: "USD", to: "GBP" }])).toEqual(["not_published"]);
  });
});

describe("a listing's currency origin", () => {
  it("tells a provider's answer, an admin's statement, and an earlier build's trade inference apart", () => {
    expect(listingCurrencyOrigin({ quoteCurrency: "USD", providerCurrencyRaw: "USD", currencyInferred: false })).toBe("provider");
    expect(listingCurrencyOrigin({ quoteCurrency: "GBX", providerCurrencyRaw: "GBp", currencyInferred: false })).toBe("provider");
    expect(listingCurrencyOrigin({ quoteCurrency: "USD", providerCurrencyRaw: null, currencyInferred: false })).toBe("admin");
    expect(listingCurrencyOrigin({ quoteCurrency: "USD", providerCurrencyRaw: null, currencyInferred: true })).toBe("trade_inferred");
    expect(listingCurrencyOrigin({ quoteCurrency: null, providerCurrencyRaw: null, currencyInferred: false })).toBeNull();
  });
});
