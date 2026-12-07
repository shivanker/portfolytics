import { MarketLinkStatus } from "@prisma/client";
import { z } from "zod";
import { readTextBody, requireJsonContentType } from "@/lib/api/request-body";
import { noStoreJson } from "@/lib/api/response";
import { env } from "@/lib/env";
import { loadUserInstrumentFacts } from "@/lib/ledger/instrument-facts";
import { INSTRUMENT_TOKEN_PATTERN, resolveInstrumentToken } from "@/lib/ledger/instrument-token";
import { log, safeError } from "@/lib/log";
import { hasTimeFor, timeBudget, type TimeBudget } from "@/lib/market-data/budget";
import type { InstrumentFacts } from "@/lib/market-data/facts";
import { INTERACTIVE_HTTP_POLICY } from "@/lib/market-data/http";
import { createDefaultMarketDataProviders } from "@/lib/market-data/providers";
import { createDefaultSuggestionProvider, createSuggestionSource } from "@/lib/market-data/suggestions";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";
import { refuseMovedWrite, UserMoved } from "@/lib/security/move-lock";
import type { VaultContext } from "@/lib/vault/context";
import { checkListing } from "@/lib/listings/choose";
import { ListingRouteError } from "@/lib/listings/errors";
import { evidenceOf } from "@/lib/listings/evidence";
import { listingSuggestionsEnabled } from "@/lib/listings/flags";
import { loadReviewRow } from "@/lib/listings/review";
import type { ListingAlternative, ListingErrorBody, SuggestListingsResponse } from "@/lib/listings/types";
import { LISTING_SUGGEST_BUDGET_MS, LISTING_SUGGEST_RESERVE_MS } from "@/lib/market-data/jobs";
import { resolveInstrumentLinks, type LinkResolutionResult } from "@/lib/market-data/resolution";
import { REQUEST_TRANSACTION_OPTIONS } from "@/lib/market-data/store";
import type { SuggestedListing, SuggestionAnswer, SuggestionSource } from "@/lib/market-data/suggestion-source";
import { getValuationState } from "@/lib/valuation/persist";

/**
 * Seconds the platform lets this function run (docs/DEPLOYMENT.md "Function durations"): the
 * 45 s budget (`LISTING_SUGGEST_BUDGET_MS`) less its 20 s reserve (`LISTING_SUGGEST_RESERVE_MS`),
 * by when the last provider request starts; that request and the FX request it may make; and the
 * transactions that can follow them, each under a request's limits
 * (`REQUEST_TRANSACTION_OPTIONS`): the FX rates' store, resolution's publication, and its fallback.
 * That is 195 s; `platform-config.test.ts` holds the sum.
 */
export const maxDuration = 240;

/** `{ "instrumentToken": "<22 characters>" }` with room to spare; anything larger is refused unread. */
const MAX_BODY_BYTES = 4 * 1024;

const bodySchema = z.object({ instrumentToken: z.string().regex(INSTRUMENT_TOKEN_PATTERN) }).strict();

/** The shared link statuses resolution may replace (none, or an automatic one that is not usable). */
const RESOLVABLE: ReadonlySet<MarketLinkStatus> = new Set([MarketLinkStatus.UNRESOLVED, MarketLinkStatus.PRICE_CHECK_FAILED]);

/** Answers the source's answer through to the caller and remembers it (resolution asks at most once). */
function recording(source: SuggestionSource): SuggestionSource & { answer: SuggestionAnswer | null } {
  const wrapper = {
    answer: null as SuggestionAnswer | null,
    async suggest(instrumentId: string, budget: TimeBudget | undefined) {
      wrapper.answer = await source.suggest(instrumentId, budget);
      return wrapper.answer;
    }
  };
  return wrapper;
}

function suggestionAlternative(listing: SuggestedListing, found: Pick<ListingAlternative, "exchange" | "quoteCurrency" | "evidence">): ListingAlternative {
  return { symbol: listing.symbol, ...found, origin: "SUGGESTION", foundBy: "model suggestion", confidence: listing.confidence };
}

/**
 * The shared link is not usable: resolution runs with the suggestion source as its second pass,
 * and may publish a model candidate that passed this user's check (WP29 rule). Each suggestion is
 * offered with the evidence of its evaluation in this run, or as not checked.
 */
async function resolveWithSuggestions(
  instrumentId: string,
  entry: InstrumentFacts,
  source: SuggestionSource,
  budget: TimeBudget,
  now: Date
): Promise<{ answer: SuggestionAnswer; published: boolean; alternatives: ListingAlternative[] }> {
  const providers = createDefaultMarketDataProviders(env, { policy: INTERACTIVE_HTTP_POLICY });
  const asked = recording(source);
  const report = await resolveInstrumentLinks({ prisma, providers, now, instrumentIds: [instrumentId], facts: new Map([[instrumentId, entry]]), suggest: asked, budget, transactions: REQUEST_TRANSACTION_OPTIONS });
  const result: LinkResolutionResult | undefined = report.results.find((item) => item.instrumentId === instrumentId);
  const published = result?.publication === "published" && result.method === "model_suggestion";
  const answer: SuggestionAnswer =
    asked.answer ??
    (report.rateLimited
      ? { kind: "unavailable", reason: "rate_limited" }
      : report.budgetExhausted || !hasTimeFor(budget)
        ? { kind: "unavailable", reason: "no_time" }
        : { kind: "none", cached: false });
  const listings = answer.kind === "suggested" ? answer.listings : [];
  const alternatives = listings.map((listing) => {
    const evaluation = result?.evaluations.find((item) => item.symbol.toUpperCase() === listing.symbol.toUpperCase());
    const evidence = evaluation
      ? evidenceOf({ check: evaluation.priceCheck, failure: evaluation.failure ?? undefined, pricedTrades: entry.trades.length })
      : evidenceOf({ check: null, failure: "not_fetched", pricedTrades: entry.trades.length });
    return suggestionAlternative(listing, { exchange: null, quoteCurrency: evaluation?.quoteCurrency ?? null, evidence });
  });
  return { answer, published, alternatives };
}

/**
 * The shared link is usable (or an admin decided it has no market data): nothing is published.
 * The source is asked, and each suggestion is checked against this user's trades (`checkListing`)
 * while the budget lasts, so the user may choose one for themselves (WP28).
 */
async function suggestForUser(
  vault: VaultContext,
  instrumentId: string,
  token: string,
  entry: InstrumentFacts,
  currentSymbol: string | null,
  source: SuggestionSource,
  budget: TimeBudget,
  now: Date
): Promise<{ answer: SuggestionAnswer; published: boolean; alternatives: ListingAlternative[] }> {
  const answer = await source.suggest(instrumentId, budget);
  if (answer.kind !== "suggested") return { answer, published: false, alternatives: [] };
  const providers = createDefaultMarketDataProviders(env, { policy: INTERACTIVE_HTTP_POLICY });
  const alternatives: ListingAlternative[] = [];
  let stopped = false;
  for (const listing of answer.listings) {
    if (currentSymbol !== null && listing.symbol.toUpperCase() === currentSymbol.toUpperCase()) continue;
    const notChecked = evidenceOf({ check: null, failure: "not_fetched", pricedTrades: entry.trades.length });
    if (stopped || !hasTimeFor(budget)) {
      alternatives.push(suggestionAlternative(listing, { exchange: null, quoteCurrency: null, evidence: notChecked }));
      continue;
    }
    try {
      const checked = await checkListing({ prisma, providers, now, budget }, vault, { instrumentToken: token, symbol: listing.symbol });
      const { exchange, quoteCurrency, evidence } = checked.alternative;
      alternatives.push(suggestionAlternative(listing, { exchange, quoteCurrency, evidence }));
    } catch (error) {
      if (!(error instanceof ListingRouteError)) throw error;
      // The price provider limited or failed this check: offer the rest unchecked (the user may press Check).
      stopped = error.code === "PROVIDER_RATE_LIMITED";
      const evidence = error.evidence ?? (error.code === "PROVIDER_ERROR" || error.code === "PROVIDER_RATE_LIMITED" ? evidenceOf({ check: null, failure: "error", pricedTrades: entry.trades.length }) : notChecked);
      alternatives.push(suggestionAlternative(listing, { exchange: null, quoteCurrency: null, evidence }));
    }
  }
  return { answer, published: false, alternatives };
}

function listingError(status: number, body: ListingErrorBody) {
  return noStoreJson(body, { status });
}

/**
 * POST /api/listings/suggest (docs/PLAN.md WP29): model-suggested listings for one of the
 * signed-in user's instruments, named by its instrument token. The model request carries the
 * instrument's shared catalogue facts only (`src/lib/market-data/suggestions.ts`); its answer is
 * cached for every user and only ever becomes a candidate that must pass a price check. When the
 * shared link is not usable, resolution evaluates the suggestions against this user's trades and
 * may publish one that passes; otherwise each is checked for this user alone. Answers
 * `SuggestListingsResponse`; 503 `SUGGESTIONS_DISABLED` while `ANTHROPIC_API_KEY` is unset or
 * market data is off; 404 `INSTRUMENT_NOT_FOUND` for a token that names nothing of the user's. A
 * 5xx is logged once as `safeError` with the user id; a 4xx is not logged.
 */
export async function POST(request: Request) {
  let userId: string | null = null;
  try {
    const vault = await requireApiVault();
    refuseMovedWrite(vault);
    userId = vault.userId;
    if (!listingSuggestionsEnabled()) throw new ListingRouteError("Listing suggestions are not available on this server.", 503, "SUGGESTIONS_DISABLED");
    requireJsonContentType(request);
    const text = await readTextBody(request, MAX_BODY_BYTES);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new ListingRouteError("Request body must be valid JSON", 400, "INVALID_REQUEST");
    }
    const parsed = bodySchema.safeParse(json);
    if (!parsed.success) throw new ListingRouteError('Body must be { "instrumentToken": "<token>" }', 400, "INVALID_REQUEST");
    const token = parsed.data.instrumentToken;
    const instrumentId = await resolveInstrumentToken(prisma, vault, token);
    const facts = instrumentId ? await loadUserInstrumentFacts(prisma, vault) : null;
    const entry = instrumentId ? facts?.get(instrumentId) : undefined;
    if (!instrumentId || !entry) throw new ListingRouteError("Instrument not found", 404, "INSTRUMENT_NOT_FOUND");

    const now = new Date();
    const budget = timeBudget(LISTING_SUGGEST_BUDGET_MS, { reserveMs: LISTING_SUGGEST_RESERVE_MS });
    const source = createSuggestionSource({ prisma, provider: createDefaultSuggestionProvider() });
    const link = await prisma.instrumentMarketLink.findUnique({ where: { instrumentId }, select: { status: true, marketSymbol: { select: { symbol: true } } } });
    const outcome =
      !link || RESOLVABLE.has(link.status)
        ? await resolveWithSuggestions(instrumentId, entry, source, budget, now)
        : await suggestForUser(vault, instrumentId, token, entry, link.marketSymbol?.symbol ?? null, source, budget, now);

    const [row, valuation] = await Promise.all([loadReviewRow(prisma, vault, instrumentId), getValuationState(prisma, vault)]);
    const response: SuggestListingsResponse = {
      answer: outcome.answer.kind === "suggested" ? "SUGGESTED" : outcome.answer.kind === "none" ? "NONE" : "UNAVAILABLE",
      unavailableReason: outcome.answer.kind === "unavailable" ? outcome.answer.reason : null,
      published: outcome.published,
      valuationStale: !valuation.isCurrent,
      row,
      alternatives: outcome.alternatives
    };
    return noStoreJson(response);
  } catch (error) {
    if (error instanceof ListingRouteError) {
      if (error.status >= 500 && error.code !== "SUGGESTIONS_DISABLED") log.error("listings.suggest_failed", { userId, error: safeError(error) });
      return listingError(error.status, { error: error.message, code: error.code, ...(error.evidence ? { evidence: error.evidence } : {}) });
    }
    const status = typeof error === "object" && error !== null && "status" in error ? Number((error as { status: unknown }).status) : 500;
    if (Number.isInteger(status) && status >= 400 && status < 500 && error instanceof Error) {
      return listingError(status, { error: error.message, code: error instanceof UserMoved ? "USER_MOVED" : "INVALID_REQUEST" });
    }
    log.error("listings.suggest_failed", { userId, error: safeError(error) });
    return listingError(Number.isInteger(status) && status >= 500 && status <= 599 ? status : 500, { error: "Could not suggest listings. Please try again.", code: "PROVIDER_ERROR" });
  }
}
