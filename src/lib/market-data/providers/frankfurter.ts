/**
 * Frankfurter adapter (TECH_PLAN 2.2): ECB reference rates, EUR based, business days only.
 * The request carries a date range and ISO currency codes. Frankfurter silently omits a
 * currency the ECB does not publish, so those are reported as `missingQuotes`.
 */
import { parse as parseLossless } from "lossless-json";
import { isLocalDate } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import { D } from "@/lib/decimal";
import { fitsMarketNumeric } from "@/lib/market-data/numeric";
import { DEFAULT_HTTP_POLICY, httpExchange, type Clock, type HttpPolicy, type RateLimiter } from "@/lib/market-data/http";
import type { FxProvider, FxResult, RawExchange } from "@/lib/market-data/providers/types";

export type FrankfurterProviderOptions = {
  baseUrl: string;
  fetchImpl: typeof fetch;
  limiter: RateLimiter;
  policy?: HttpPolicy;
  clock?: Clock;
};

export function frankfurterUrl(baseUrl: string, range: { from: LocalDate; to: LocalDate }, quotes: string[]): string {
  const base = baseUrl.replace(/\/+$/, "");
  return `${base}/v1/${range.from}..${range.to}?base=EUR&symbols=${quotes.join(",")}`;
}

export function parseFrankfurterRange(body: string, requested: string[], raw: RawExchange): FxResult {
  let parsed: unknown;
  try {
    parsed = parseLossless(body, undefined, (value: string) => value);
  } catch (error) {
    return { kind: "error", retryable: false, message: `Malformed JSON: ${(error as Error).message}`, raw };
  }
  const root = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  if (!root || root.base !== "EUR" || root.rates === null || typeof root.rates !== "object" || Array.isArray(root.rates)) {
    return { kind: "error", retryable: false, message: "Unexpected Frankfurter body", raw };
  }
  const rates: Array<{ date: LocalDate; quote: string; rate: string }> = [];
  const seen = new Set<string>();
  const wanted = new Set(requested);
  // An entry that is not a positive rate of a requested currency on a date is counted, not
  // dropped silently: the answer is then incomplete (`malformed`), and callers credit no coverage
  // from it.
  let malformed = 0;
  // The requested quotes a malformed entry may belong to (`malformedQuotes`): its own quote, or
  // every requested one when the entry names none of them.
  const malformedQuotes = new Set<string>();
  for (const [date, perQuote] of Object.entries(root.rates as Record<string, unknown>)) {
    // An array is an object too, and an empty one would pass as a day with nothing to read.
    if (!isLocalDate(date) || perQuote === null || typeof perQuote !== "object" || Array.isArray(perQuote)) {
      malformed += 1;
      for (const quote of requested) malformedQuotes.add(quote);
      continue;
    }
    for (const [key, value] of Object.entries(perQuote as Record<string, unknown>)) {
      const quote = key.toUpperCase();
      if (!wanted.has(quote)) {
        malformed += 1;
        for (const each of requested) malformedQuotes.add(each);
        continue;
      }
      if (typeof value !== "string" || !/^\d+(\.\d+)?([eE][-+]?\d+)?$/.test(value)) {
        malformed += 1;
        malformedQuotes.add(quote);
        continue;
      }
      const rate = D(value);
      // A rate its column (`numeric(24,10)`) cannot hold exactly is malformed: stored, it would be
      // rounded or would abort the whole answer's write.
      if (!rate.isFinite() || rate.lte(0) || !fitsMarketNumeric(rate)) {
        malformed += 1;
        malformedQuotes.add(quote);
        continue;
      }
      rates.push({ date, quote, rate: rate.toFixed() });
      seen.add(quote);
    }
  }
  rates.sort((a, b) => a.date.localeCompare(b.date) || a.quote.localeCompare(b.quote));
  return { kind: "ok", base: "EUR", rates, raw, missingQuotes: requested.filter((quote) => !seen.has(quote)), malformed, malformedQuotes: [...malformedQuotes].sort() };
}

export function createFrankfurterProvider(options: FrankfurterProviderOptions): FxProvider {
  const policy = options.policy ?? DEFAULT_HTTP_POLICY;
  return {
    id: "frankfurter",
    async fetchRange(range, quotes) {
      const requested = [...new Set(quotes.map((quote) => quote.trim().toUpperCase()).filter((quote) => quote && quote !== "EUR"))].sort();
      if (requested.length === 0) {
        return {
          kind: "ok",
          base: "EUR",
          rates: [],
          missingQuotes: [],
          raw: { url: "", status: null, body: null, startedAt: new Date(options.clock?.now() ?? Date.now()), durationMs: 0, attempts: 0 }
        };
      }
      const url = frankfurterUrl(options.baseUrl, range, requested);
      const raw = await httpExchange(
        { fetchImpl: options.fetchImpl, limiter: options.limiter, policy, clock: options.clock },
        url,
        { method: "GET", headers: { Accept: "application/json" } }
      );
      if (raw.status === null) return { kind: "error", retryable: true, message: `Network error: ${raw.networkError ?? "unknown"}`, raw };
      if (raw.status === 429) return { kind: "error", retryable: true, rateLimited: true, message: "HTTP 429 Too Many Requests", raw };
      if (raw.status >= 500) return { kind: "error", retryable: true, message: `HTTP ${raw.status}`, raw };
      if (raw.status < 200 || raw.status >= 300) return { kind: "error", retryable: false, message: `HTTP ${raw.status}`, raw };
      return parseFrankfurterRange(raw.body ?? "", requested, raw);
    }
  };
}
