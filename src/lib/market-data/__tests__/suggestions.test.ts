/**
 * The suggestion source's pure parts (docs/PLAN.md WP29 "Tests"): the cache digest, freshness,
 * and when suggestions are on. The cache, the cap, and the audit are in
 * `tests/integration/listing-suggestions.test.ts`. All values are synthetic.
 */
import { describe, expect, it } from "vitest";
import {
  createDefaultSuggestionProvider,
  createSuggestionSource,
  suggestionIsFresh,
  suggestionRequestDigest,
  suggestionRequestKey,
  suggestionsConfigured,
  type SuggestionFacts
} from "@/lib/market-data/suggestions";
import { SUGGESTION_PROMPT_VERSION } from "@/lib/market-data/providers/anthropic";
import type { PrismaClient } from "@prisma/client";

const FACTS: SuggestionFacts = {
  name: "Example Global Equity UCITS ETF",
  symbol: "EXGE",
  isin: "IE00B4L5Y983",
  currency: "GBP",
  exchange: "LSE",
  assetType: "etf",
  brokers: ["Interactive Brokers"]
};

describe("requestDigest", () => {
  it("is stable for the same facts and version", () => {
    expect(suggestionRequestDigest({ ...FACTS })).toBe(suggestionRequestDigest(FACTS));
    expect(suggestionRequestDigest(FACTS)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes with the prompt version", () => {
    expect(suggestionRequestDigest(FACTS, `${SUGGESTION_PROMPT_VERSION}-next`)).not.toBe(suggestionRequestDigest(FACTS));
  });

  it.each<[keyof SuggestionFacts, SuggestionFacts[keyof SuggestionFacts]]>([
    ["name", "Example Global Equity UCITS ETF (Acc)"],
    ["symbol", "EXGA"],
    ["symbol", null],
    ["isin", "IE00B3RBWM25"],
    ["isin", null],
    ["currency", "USD"],
    ["exchange", "XETRA"],
    ["exchange", null],
    ["assetType", "fund"],
    ["brokers", ["Interactive Brokers", "Trading 212"]],
    ["brokers", []]
  ])("changes when %s changes", (field, value) => {
    expect(suggestionRequestDigest({ ...FACTS, [field]: value })).not.toBe(suggestionRequestDigest(FACTS));
  });
});

describe("freshness", () => {
  const now = new Date("2026-12-04T15:00:00Z");
  const day = (iso: string) => new Date(`${iso}T00:00:00Z`);

  it("keeps an answer for 30 days", () => {
    for (const outcome of ["SUGGESTED", "NONE", "REFUSED"]) {
      expect(suggestionIsFresh({ outcome, askedOn: day("2026-12-04") }, now)).toBe(true);
      expect(suggestionIsFresh({ outcome, askedOn: day("2026-11-05") }, now)).toBe(true);
      expect(suggestionIsFresh({ outcome, askedOn: day("2026-11-04") }, now)).toBe(false);
    }
  });

  it("keeps a failure for one day only", () => {
    expect(suggestionIsFresh({ outcome: "FAILED", askedOn: day("2026-12-04") }, now)).toBe(true);
    expect(suggestionIsFresh({ outcome: "FAILED", askedOn: day("2026-12-03") }, now)).toBe(false);
  });
});

describe("configuration", () => {
  it("is on only with market data enabled and a key", () => {
    expect(suggestionsConfigured({ MARKET_DATA_ENABLED: true, MARKET_DATA_ALLOW_NETWORK_IN_TESTS: false, ANTHROPIC_API_KEY: "sk-ant-synthetic" })).toBe(true);
    expect(suggestionsConfigured({ MARKET_DATA_ENABLED: true, MARKET_DATA_ALLOW_NETWORK_IN_TESTS: false, ANTHROPIC_API_KEY: undefined })).toBe(false);
    expect(suggestionsConfigured({ MARKET_DATA_ENABLED: false, MARKET_DATA_ALLOW_NETWORK_IN_TESTS: false, ANTHROPIC_API_KEY: "sk-ant-synthetic" })).toBe(false);
  });

  it("builds no provider when off, and none under vitest unless a test opts in", () => {
    expect(createDefaultSuggestionProvider({ MARKET_DATA_ENABLED: true, MARKET_DATA_ALLOW_NETWORK_IN_TESTS: false, ANTHROPIC_API_KEY: undefined })).toBeNull();
    expect(() => createDefaultSuggestionProvider({ MARKET_DATA_ENABLED: true, MARKET_DATA_ALLOW_NETWORK_IN_TESTS: false, ANTHROPIC_API_KEY: "sk-ant-synthetic" })).toThrow(/blocked under vitest/);
    expect(createDefaultSuggestionProvider({ MARKET_DATA_ENABLED: true, MARKET_DATA_ALLOW_NETWORK_IN_TESTS: true, ANTHROPIC_API_KEY: "sk-ant-synthetic" })).not.toBeNull();
  });

  it("answers disabled without touching the database when there is no provider", async () => {
    const prisma = new Proxy({}, { get: () => { throw new Error("no database access expected"); } }) as unknown as PrismaClient;
    await expect(createSuggestionSource({ prisma, provider: null }).suggest("instrument", undefined)).resolves.toEqual({ kind: "unavailable", reason: "disabled" });
  });

  it("names the audit row by ISIN, else ticker", () => {
    expect(suggestionRequestKey(FACTS)).toBe("suggest IE00B4L5Y983");
    expect(suggestionRequestKey({ isin: null, symbol: "EXGE" })).toBe("suggest EXGE");
    expect(suggestionRequestKey({ isin: null, symbol: null })).toBe("suggest -");
  });
});
