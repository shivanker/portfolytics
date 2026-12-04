/**
 * The suggestion source (docs/PLAN.md WP29): model-suggested listings for one instrument, from
 * the shared catalogue only, cached per instrument for every user, under a platform-wide daily
 * cap. **The model proposes; the price check decides**: what this returns is only ever a list of
 * candidates; resolution and the suggest route check each against a user's trades.
 *
 * - **What is sent** (`suggestionFactsOf`): the instrument's name, ticker, ISIN, catalogue
 *   currency, exchange code, asset type, and the display names of the catalogue brokers whose
 *   aliases it carries. Each is sent only when it has its catalogue shape (`identifiers.ts`),
 *   otherwise as null. Nothing of any user's: no account, broker of theirs, id, amount, date, or
 *   who asked. This module reads no user's rows.
 * - **Cache** (`ListingSuggestion`, one row per instrument): fresh for `SUGGESTION_FRESH_DAYS`
 *   (outcomes SUGGESTED, NONE, REFUSED) or `FAILED_FRESH_DAYS` (FAILED), and only while its
 *   `requestDigest` (SHA-256 of `SUGGESTION_PROMPT_VERSION` and the facts) is the current one. A
 *   rate-limited call is not cached.
 * - **Daily cap**: at most `LISTING_SUGGESTIONS_DAILY_LIMIT` model requests per UTC day across the
 *   platform, counted from the audit (`MarketDataFetch` rows of provider `anthropic`). A request
 *   reserves its place before it calls the model (`reserveSuggestionRequest`): under one advisory
 *   lock it counts today's rows and, below the limit, inserts its own audit row, so concurrent
 *   requests never pass the count together. A reservation whose request died without an answer
 *   stays counted (outcome `NETWORK_ERROR`, `errorMessage` "pending", `report.pending`).
 * - **Audit**: one `MarketDataFetch` per model request, the reservation completed with the
 *   response JSON gzipped and a report of the facts sent, the symbols kept, how many entries were
 *   dropped, and the usage. `errorMessage` holds the failure's type only. Pruned after 90 days with
 *   the other responses.
 * - **Time**: the model request starts only with `SUGGESTION_MIN_REMAINING_MS` left on the
 *   caller's budget (the call may take up to 20 s); a cached answer needs none.
 */
import { createHash } from "node:crypto";
import { MarketDataFetchOutcome, Prisma, type PrismaClient } from "@prisma/client";
import { todayIn } from "@/lib/analytics/dates";
import { env, type MarketDataEnv } from "@/lib/env";
import { isAssetType, isCurrencyCode, isExchangeCode, isInstrumentName, isIsin, isTickerSymbol } from "@/lib/ledger/identifiers";
import { INSTITUTION_CATALOGUE } from "@/lib/ledger/institutions";
import type { TimeBudget } from "@/lib/market-data/budget";
import {
  ANTHROPIC_MESSAGES_URL,
  checkSuggestedListings,
  createAnthropicSuggestionProvider,
  SUGGESTION_MODEL,
  SUGGESTION_PROMPT_VERSION,
  suggestionRequestFacts,
  type ListingSuggestionProvider,
  type ListingSuggestionResult
} from "@/lib/market-data/providers/anthropic";
import { compressBody } from "@/lib/market-data/store";
import type { SuggestedListing, SuggestionAnswer, SuggestionSource } from "@/lib/market-data/suggestion-source";

export type SuggestionFacts = { name: string; symbol: string | null; isin: string | null; currency: string | null; exchange: string | null; assetType: string | null; brokers: string[] };

/** The audit's provider value (`MarketDataFetch.provider`). */
export const ANTHROPIC_PROVIDER = "anthropic";
export const SUGGESTION_FRESH_DAYS = 30;
export const FAILED_FRESH_DAYS = 1;
export const DEFAULT_LISTING_SUGGESTIONS_DAILY_LIMIT = 500;
/** The model request starts only with this much left on the caller's budget. */
export const SUGGESTION_MIN_REMAINING_MS = 25_000;

export type SuggestionOutcome = "SUGGESTED" | "NONE" | "REFUSED" | "FAILED";

/** The environment the default provider is built from. */
export type SuggestionEnv = Pick<MarketDataEnv, "MARKET_DATA_ENABLED" | "MARKET_DATA_ALLOW_NETWORK_IN_TESTS"> & { ANTHROPIC_API_KEY?: string | undefined };

/** Whether suggestions are configured: market data enabled and an API key set. */
export function suggestionsConfigured(source: SuggestionEnv = env): boolean {
  return source.MARKET_DATA_ENABLED === true && Boolean(source.ANTHROPIC_API_KEY);
}

/**
 * The provider bound to Anthropic's API through the global `fetch`, read at call time (so a
 * test's or the log canary's stub sees the request); null when suggestions are not configured.
 * Refuses under vitest unless a test explicitly opts in, as the market-data providers do.
 */
export function createDefaultSuggestionProvider(source: SuggestionEnv = env): ListingSuggestionProvider | null {
  if (!suggestionsConfigured(source)) return null;
  if (process.env.VITEST && source.MARKET_DATA_ALLOW_NETWORK_IN_TESTS !== true) {
    throw new Error("Model network access is blocked under vitest; inject a fake provider instead");
  }
  return createAnthropicSuggestionProvider({ ANTHROPIC_API_KEY: source.ANTHROPIC_API_KEY! }, { fetch: (input, init) => fetch(input, init) });
}

const BROKER_NAMES: ReadonlyMap<string, string> = new Map(INSTITUTION_CATALOGUE.filter(([slug]) => slug !== "manual").map(([slug, name]) => [slug, name]));

/**
 * One instrument's facts from the shared catalogue: its columns (the ISIN from the canonical
 * alias when the column is empty) and the names of the catalogue brokers whose aliases it carries.
 * A fact without its catalogue shape is null. Throws when the instrument does not exist.
 */
export async function suggestionFactsOf(prisma: PrismaClient, instrumentId: string): Promise<SuggestionFacts> {
  const instrument = await prisma.instrument.findUniqueOrThrow({
    where: { id: instrumentId },
    select: {
      name: true,
      symbol: true,
      isin: true,
      exchange: true,
      currency: true,
      assetType: true,
      aliases: { select: { source: true, aliasType: true, aliasValue: true } }
    }
  });
  const canonicalIsin = instrument.aliases.find((alias) => alias.source === "canonical" && alias.aliasType.toLowerCase() === "isin")?.aliasValue ?? null;
  const isin = instrument.isin ?? canonicalIsin;
  const brokers = [...new Set(instrument.aliases.flatMap((alias) => (BROKER_NAMES.has(alias.source) ? [BROKER_NAMES.get(alias.source)!] : [])))].sort();
  const shaped = (value: string | null, check: (value: string) => boolean) => (value !== null && check(value) ? value : null);
  return {
    name: isInstrumentName(instrument.name) ? instrument.name : "",
    symbol: shaped(instrument.symbol, isTickerSymbol),
    isin: shaped(isin, isIsin),
    currency: shaped(instrument.currency, isCurrencyCode),
    exchange: shaped(instrument.exchange, isExchangeCode),
    assetType: shaped(instrument.assetType, isAssetType),
    brokers
  };
}

/** SHA-256 of the prompt version and the facts as the request states them. */
export function suggestionRequestDigest(facts: SuggestionFacts, promptVersion: string = SUGGESTION_PROMPT_VERSION): string {
  return createHash("sha256").update(JSON.stringify({ promptVersion, facts: suggestionRequestFacts(facts) })).digest("hex");
}

/** The audit's request key: the ISIN, else the ticker. */
export function suggestionRequestKey(facts: Pick<SuggestionFacts, "isin" | "symbol">): string {
  return `suggest ${facts.isin ?? facts.symbol ?? "-"}`;
}

const DAY_MS = 86_400_000;

function utcDay(now: Date): Date {
  return new Date(`${todayIn("UTC", now)}T00:00:00.000Z`);
}

/** Whether a cached answer asked on `askedOn` (a UTC day) is still fresh on `now`'s UTC day. */
export function suggestionIsFresh(row: { outcome: string; askedOn: Date }, now: Date): boolean {
  const days = row.outcome === "FAILED" ? FAILED_FRESH_DAYS : SUGGESTION_FRESH_DAYS;
  return utcDay(now).getTime() - utcDay(row.askedOn).getTime() < days * DAY_MS;
}

/** The stored suggestions, shape-checked again on read (a malformed entry is left out). */
export function storedListings(value: Prisma.JsonValue): SuggestedListing[] {
  if (!Array.isArray(value)) return [];
  const asAnswer = value.map((entry) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? { yahooSymbol: entry.symbol, exchange: entry.exchange ?? null, quoteCurrency: entry.quoteCurrency ?? null, confidence: entry.confidence }
      : null
  );
  return checkSuggestedListings({ listings: asAnswer })?.listings ?? [];
}

function cachedAnswer(row: { outcome: string; suggestions: Prisma.JsonValue }): SuggestionAnswer {
  if (row.outcome === "FAILED") return { kind: "unavailable", reason: "error" };
  if (row.outcome === "SUGGESTED") {
    const listings = storedListings(row.suggestions);
    return listings.length > 0 ? { kind: "suggested", listings, cached: true } : { kind: "none", cached: true };
  }
  return { kind: "none", cached: true };
}

function outcomeOf(result: ListingSuggestionResult): SuggestionOutcome | null {
  switch (result.kind) {
    case "ok":
      return result.listings.length > 0 ? "SUGGESTED" : "NONE";
    case "refused":
      return "REFUSED";
    case "failed":
      return "FAILED";
    case "rate_limited":
      return null;
  }
}

function auditOutcome(result: ListingSuggestionResult): MarketDataFetchOutcome {
  switch (result.kind) {
    case "ok":
    case "refused":
      return MarketDataFetchOutcome.OK;
    case "rate_limited":
      return MarketDataFetchOutcome.RATE_LIMITED;
    case "failed":
      if (result.raw !== null) return MarketDataFetchOutcome.PARSE_ERROR;
      return result.errorType === "timeout" || result.errorType === "connection_error" ? MarketDataFetchOutcome.NETWORK_ERROR : MarketDataFetchOutcome.HTTP_ERROR;
  }
}

/** Model requests recorded since the start of `now`'s UTC day, reservations included. */
export async function suggestionsAskedToday(prisma: PrismaClient | Prisma.TransactionClient, now: Date): Promise<number> {
  return prisma.marketDataFetch.count({ where: { provider: ANTHROPIC_PROVIDER, startedAt: { gte: utcDay(now) } } });
}

/** The first key of the daily cap's advisory lock (an advisory lock's namespace: "sugg"). */
const SUGGESTION_CAP_LOCK_SPACE = 0x73756767;

/** The reservation's transaction: a lock, a count, and an insert (`platform-config.test.ts` counts it). */
export const SUGGESTION_RESERVATION_LIMITS = { maxWait: 2_000, timeout: 5_000 } as const;

/** What a reservation's audit row says until its request records the answer (and after, if it never does). */
export const PENDING_SUGGESTION_ERROR = "pending";

/**
 * Reserves one model request under the daily cap: in one short transaction, takes the cap's
 * transaction-scoped advisory lock (one fixed key for the whole platform), counts today's
 * requests, and below `limit` inserts this request's audit row; null at the limit. Concurrent
 * reservations wait for each other at the lock, and each counts the rows the ones before it
 * committed, so no more than `limit` pass in a day. The lock is the only one the transaction takes
 * and no other transaction takes it, so it waits on nothing else; the model call runs after the
 * commit. The row reads as a request that recorded no answer (`NETWORK_ERROR`, "pending", with
 * `report.pending`) until `completeSuggestionRequest` fills it, so a request that died stays counted.
 */
async function reserveSuggestionRequest(prisma: PrismaClient, facts: SuggestionFacts, startedAt: Date, limit: number): Promise<string | null> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(${SUGGESTION_CAP_LOCK_SPACE}::int4, 0)`);
    if ((await suggestionsAskedToday(tx, startedAt)) >= limit) return null;
    const row = await tx.marketDataFetch.create({
      data: {
        provider: ANTHROPIC_PROVIDER,
        requestKey: suggestionRequestKey(facts),
        url: ANTHROPIC_MESSAGES_URL,
        httpStatus: null,
        outcome: MarketDataFetchOutcome.NETWORK_ERROR,
        startedAt,
        durationMs: 0,
        report: {
          purpose: "listing-suggestion",
          model: SUGGESTION_MODEL,
          promptVersion: SUGGESTION_PROMPT_VERSION,
          request: suggestionRequestFacts(facts) as Prisma.InputJsonObject,
          pending: true
        },
        errorMessage: PENDING_SUGGESTION_ERROR
      },
      select: { id: true }
    });
    return row.id;
  }, SUGGESTION_RESERVATION_LIMITS);
}

/**
 * The suggestion source over the shared cache and the given provider (null: suggestions are off,
 * and every answer is `disabled`). `dailyLimit` defaults to `LISTING_SUGGESTIONS_DAILY_LIMIT`.
 * `suggest` never throws for a provider failure; a database failure propagates.
 */
export function createSuggestionSource(deps: { prisma: PrismaClient; provider: ListingSuggestionProvider | null; now?: () => Date; dailyLimit?: number }): SuggestionSource {
  const { prisma, provider } = deps;
  const now = deps.now ?? (() => new Date());
  return {
    async suggest(instrumentId: string, budget: TimeBudget | undefined): Promise<SuggestionAnswer> {
      if (!provider) return { kind: "unavailable", reason: "disabled" };
      const facts = await suggestionFactsOf(prisma, instrumentId);
      const digest = suggestionRequestDigest(facts);
      const cached = await prisma.listingSuggestion.findUnique({ where: { instrumentId } });
      if (cached && cached.requestDigest === digest && suggestionIsFresh(cached, now())) return cachedAnswer(cached);

      if (budget && budget.deadline - budget.now() < SUGGESTION_MIN_REMAINING_MS) return { kind: "unavailable", reason: "no_time" };
      const limit = deps.dailyLimit ?? env.LISTING_SUGGESTIONS_DAILY_LIMIT;
      const startedAt = now();
      const reservedId = await reserveSuggestionRequest(prisma, facts, startedAt, limit);
      if (reservedId === null) return { kind: "unavailable", reason: "daily_limit" };

      const clockStart = performance.now();
      const result = await provider.suggest(facts);
      const durationMs = Math.max(0, Math.round(performance.now() - clockStart));
      const body = compressBody(result.raw);
      const fetchRow = await prisma.marketDataFetch.update({
        where: { id: reservedId },
        data: {
          httpStatus: result.raw !== null ? 200 : null,
          outcome: auditOutcome(result),
          durationMs,
          responseSha256: body.sha256,
          responseGzip: body.gzip,
          responseBytes: body.bytes,
          report: {
            purpose: "listing-suggestion",
            model: result.kind === "ok" ? result.model : SUGGESTION_MODEL,
            promptVersion: SUGGESTION_PROMPT_VERSION,
            request: suggestionRequestFacts(facts) as Prisma.InputJsonObject,
            symbols: result.kind === "ok" ? result.listings.map((listing) => listing.symbol) : [],
            dropped: result.kind === "ok" ? result.dropped : 0,
            usage: result.kind === "ok" ? result.usage : null
          },
          errorMessage: result.kind === "ok" ? null : result.errorType
        },
        select: { id: true }
      });

      const outcome = outcomeOf(result);
      if (outcome === null) return { kind: "unavailable", reason: "rate_limited" };
      const listings = result.kind === "ok" ? result.listings : [];
      const row = {
        requestDigest: digest,
        askedOn: utcDay(startedAt),
        model: result.kind === "ok" ? result.model : SUGGESTION_MODEL,
        outcome,
        suggestions: listings as unknown as Prisma.InputJsonArray,
        fetchId: fetchRow.id
      };
      await prisma.listingSuggestion.upsert({ where: { instrumentId }, create: { instrumentId, ...row }, update: row });
      if (outcome === "SUGGESTED") return { kind: "suggested", listings, cached: false };
      if (outcome === "FAILED") return { kind: "unavailable", reason: "error" };
      return { kind: "none", cached: false };
    }
  };
}
