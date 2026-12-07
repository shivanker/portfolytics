/**
 * Checking and choosing a listing for one of the user's instruments (WP28, docs/PLAN.md
 * "Choosing, checking, lookup"). A choice is the user's own sealed row; it never writes the shared
 * market link (Decision 5).
 *
 * - **Check** fetches one listing (`evaluateForUser`) and answers this user's evidence. It stores
 *   the fetched closes when it read them in a currency (shared reference data, so the choice that
 *   usually follows makes no second request), under the listing lock below; no link, no need, no
 *   choice.
 * - **Choose** a listing: fetched only when the stored history does not cover the user's need
 *   (Decision 7), else checked against the stored closes with no request. A failed check needs
 *   `acknowledgeMismatch`. Then one transaction, locks in this order: the listing row (created if
 *   missing, `FOR UPDATE`; its currency must still be the one the check read), its closes when
 *   fetched (`storeAcceptedListing`), its need (`lowerListingNeed`), and the user's own row
 *   (`saveListingChoice` over the revision the client sent). No writer here takes an instrument or
 *   link lock, and the writers that do (resolution, a manual link) take the listing last, so no
 *   cycle forms.
 * - **No market price** and **clearing** write only the user's row.
 *
 * Each request runs under `LISTING_REQUEST_BUDGET_MS` with the interactive HTTP policy and makes at
 * most one chart request and one FX request. Nothing "pending" is stored: the request holds until
 * its fetch ends. Neither the symbol's evidence nor the user's figures are logged.
 */
import { lockUserForWrite } from "@/lib/security/move-lock";
import type { Prisma, PrismaClient } from "@prisma/client";
import { addDays, fromDbDate, todayIn, toDbDate } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import { env } from "@/lib/env";
import { isTickerSymbol } from "@/lib/ledger/identifiers";
import { loadUserInstrumentFacts } from "@/lib/ledger/instrument-facts";
import { resolveInstrumentToken } from "@/lib/ledger/instrument-token";
import { hasTimeFor, timeBudget, type TimeBudget } from "@/lib/market-data/budget";
import { crossCheckTrades, type PriceCheck } from "@/lib/market-data/cross-check";
import type { InstrumentFacts } from "@/lib/market-data/facts";
import { BACKFILL_LEAD_DAYS, createEcbLookup, loadEcbRows } from "@/lib/market-data/fx";
import { INTERACTIVE_HTTP_POLICY, RateLimitedAbort } from "@/lib/market-data/http";
import { BUDGET_RESERVE_MS, LISTING_REQUEST_BUDGET_MS } from "@/lib/market-data/jobs";
import { lowerListingNeed } from "@/lib/market-data/listing-needs";
import { YAHOO_SYMBOL_PATTERN } from "@/lib/market-data/links";
import { createDefaultMarketDataProviders } from "@/lib/market-data/providers";
import type { MarketDataProviders } from "@/lib/market-data/providers/types";
import {
  createResolutionContext,
  evaluateCandidate,
  storeAcceptedListing,
  type CandidateEvaluation,
  type CandidateMethod,
  type CandidateRecord,
  type ResolutionContext
} from "@/lib/market-data/resolution";
import { lastFullFetchFrom, listingCurrencyOrigin, REQUEST_TRANSACTION_OPTIONS, sameListingCurrency, YAHOO, type ListingCurrency } from "@/lib/market-data/store";
import { evidenceOf, type EvidenceFailure } from "@/lib/listings/evidence";
import { ListingRouteError } from "@/lib/listings/errors";
import { checkOutcomeOf, closeWindowDays, foundByOf, fxQuotesFor, loadClosesOnDays, loadReviewRow, usableCurrency } from "@/lib/listings/review";
import type {
  CheckListingRequest,
  CheckListingResponse,
  ChooseListingRequest,
  ChooseListingResponse,
  ClearListingChoiceRequest,
  ListingAlternative,
  ListingEvidence
} from "@/lib/listings/types";
import { getValuationState } from "@/lib/valuation/persist";
import type { VaultContext } from "@/lib/vault/context";
import { deleteListingChoice, getListingChoice, ListingChoiceConflict, saveListingChoice, type ListingCheckOutcome } from "@/lib/vault/repos/listing-choices";

export type ListingDeps = { prisma: PrismaClient; providers: MarketDataProviders | null; now?: Date; budget?: TimeBudget };

/** Check and choose write in one transaction under these limits; storing a full history of closes is the slow part. */
export const LISTING_CHOICE_TRANSACTION_LIMITS = { maxWaitMs: 5_000, timeoutMs: 60_000 } as const;

const TX_OPTIONS = { maxWait: LISTING_CHOICE_TRANSACTION_LIMITS.maxWaitMs, timeout: LISTING_CHOICE_TRANSACTION_LIMITS.timeoutMs } as const;

/** A stored history covers the user's need when it reaches back to 30 days before it and forward to five days before today (Decision 7). */
export const COVERED_UNTIL_DAYS_BEFORE_TODAY = 5;

/** The real providers for a signed-in request when market data is on (interactive policy: no long 429 waits); null when it is off. */
export function requestProviders(): MarketDataProviders | null {
  if (env.MARKET_DATA_ENABLED !== true) return null;
  return createDefaultMarketDataProviders(env, { policy: INTERACTIVE_HTTP_POLICY });
}

/** The listing symbol a request names: trimmed, a ticker's shape and the price provider's (nothing else reaches a request). */
export function listingSymbolOf(raw: string): string {
  const symbol = raw.trim();
  if (!isTickerSymbol(symbol) || !YAHOO_SYMBOL_PATTERN.test(symbol)) throw new ListingRouteError("That is not a listing symbol.", 400, "INVALID_REQUEST");
  return symbol;
}

/** The instrument a token names in the user's ledger, with the user's facts for it; 404 otherwise. */
export async function instrumentOf(deps: Pick<ListingDeps, "prisma">, vault: VaultContext, token: string): Promise<{ instrumentId: string; facts: InstrumentFacts }> {
  const instrumentId = await resolveInstrumentToken(deps.prisma, vault, token);
  const facts = instrumentId ? (await loadUserInstrumentFacts(deps.prisma, vault)).get(instrumentId) : undefined;
  if (!instrumentId || !facts) throw new ListingRouteError("Instrument not found", 404, "INSTRUMENT_NOT_FOUND");
  return { instrumentId, facts };
}

function budgetOf(deps: ListingDeps): TimeBudget {
  return deps.budget ?? timeBudget(LISTING_REQUEST_BUDGET_MS, { reserveMs: BUDGET_RESERVE_MS });
}

function failureOf(evaluation: CandidateEvaluation): EvidenceFailure | undefined {
  if (evaluation.accepted) return undefined;
  switch (evaluation.failure) {
    case "not_found":
      return "not_found";
    case "transient":
    case "error":
      return "error";
    case "data":
      return evaluation.record.outcome === "no_currency" ? "no_currency" : "no_bars_in_range";
    default:
      return undefined;
  }
}

/** The evidence of one evaluation for this user. */
export function evaluationEvidence(evaluation: CandidateEvaluation, pricedTrades: number): ListingEvidence {
  return evidenceOf({ check: evaluation.priceCheck, failure: failureOf(evaluation), pricedTrades });
}

/** What a fetched evaluation gives to store: its bars when it read them in a currency (a pass or a failed check), else null. */
function fetchedBars(evaluation: CandidateEvaluation) {
  if (evaluation.accepted) return evaluation;
  if (evaluation.failure === "price_check" && evaluation.fetched?.quoteCurrency) return { ...evaluation.fetched, quoteCurrency: evaluation.fetched.quoteCurrency };
  return null;
}

/** Locks the listing row (created if missing) and reads its currency fields. Call inside a transaction. */
async function lockListing(tx: Prisma.TransactionClient, symbol: string): Promise<{ id: string; currency: ListingCurrency }> {
  await tx.marketSymbol.createMany({ data: [{ provider: YAHOO, symbol }], skipDuplicates: true });
  const rows = await tx.$queryRaw<Array<ListingCurrency & { id: string }>>`
    SELECT "id", "quoteCurrency", "providerCurrencyRaw", "currencyInferred" FROM "MarketSymbol" WHERE "provider" = ${YAHOO} AND "symbol" = ${symbol} FOR UPDATE`;
  const row = rows[0];
  if (!row) throw new Error("The listing row could not be locked");
  return { id: row.id, currency: { quoteCurrency: row.quoteCurrency, providerCurrencyRaw: row.providerCurrencyRaw, currencyInferred: row.currencyInferred } };
}

/**
 * The currency an admin stated for a stored listing whose provider states none
 * (`listingCurrencyOrigin` "admin"), or null. A provider's currency needs no statement (the
 * evaluation reads it itself), and an earlier build's trade inference is never used.
 */
export function adminCurrencyOf(listing: ListingCurrency | null | undefined): string | null {
  return listing && listingCurrencyOrigin(listing) === "admin" ? listing.quoteCurrency : null;
}

const LISTING_CURRENCY_SELECT = { quoteCurrency: true, providerCurrencyRaw: true, currencyInferred: true } as const;

/**
 * Evaluates one listing for a user's check, choice, or lookup. Automatic resolution reads a chart
 * that states no currency only in a provider's earlier answer; a user's own check also accepts the
 * currency an admin stated for the stored listing (`adminCurrency`, from `adminCurrencyOf`), as the
 * check from stored closes does (`usableCurrency`), whether or not the closes must be fetched. A
 * chart that states a currency still wins. The admin's currency counts only while the listing row
 * the evaluation read (the chart's own symbol, `currencyRead`) still records it as an admin's:
 * otherwise the evaluation answers no currency, so closes are never read in a currency the listing
 * they are stored under does not record. Resolution's own calls are unchanged.
 */
export async function evaluateForUser(ctx: ResolutionContext, facts: InstrumentFacts, symbol: string, method: CandidateMethod, adminCurrency: string | null): Promise<CandidateEvaluation> {
  const evaluation = await evaluateCandidate(ctx, facts, symbol, method, { statedCurrency: adminCurrency });
  return withHeldAdminCurrency(evaluation, adminCurrency);
}

/** An evaluation that read its closes in an admin's currency the listing row it read does not hold as `adminCurrency`, answered as no currency. */
function withHeldAdminCurrency(evaluation: CandidateEvaluation, adminCurrency: string | null): CandidateEvaluation {
  // Only a pass or a failed check read closes in the currency; a listing with no closes in range is refused before it.
  if (!evaluation.accepted && evaluation.failure !== "price_check") return evaluation;
  const fetched = evaluation.accepted ? evaluation : evaluation.fetched;
  if (!fetched || fetched.currencySource !== "admin") return evaluation;
  const read = fetched.currencyRead;
  if (adminCurrency !== null && read !== null && adminCurrencyOf(read) === adminCurrency) return evaluation;
  const record: CandidateRecord = {
    symbol: evaluation.record.symbol,
    method: evaluation.record.method,
    outcome: "no_currency",
    detail: "provider stated no quote currency, and the listing no longer records the one an admin stated"
  };
  return {
    accepted: false,
    failure: "data",
    priceCheck: null,
    record,
    sources: evaluation.sources,
    sharedRecord: record,
    fxSkips: [],
    fetched: { result: fetched.result, processed: fetched.processed, range: fetched.range, fetchId: fetched.fetchId, version: fetched.version, quoteCurrency: null, currencySource: null, currencyInferred: false, currencyRead: read }
  };
}

/** Runs one evaluation under the request's budget, turning a rate limit into the route's error. */
async function evaluate(
  deps: ListingDeps,
  providers: MarketDataProviders,
  facts: InstrumentFacts,
  symbol: string,
  method: CandidateMethod,
  adminCurrency: string | null
): Promise<CandidateEvaluation> {
  const budget = budgetOf(deps);
  if (!hasTimeFor(budget)) throw new ListingRouteError("There was no time left to fetch prices. Try again.", 503, "PROVIDER_ERROR");
  const ctx = createResolutionContext({ prisma: deps.prisma, providers, now: deps.now ?? new Date(), transactions: REQUEST_TRANSACTION_OPTIONS });
  try {
    return await evaluateForUser(ctx, facts, symbol, method, adminCurrency);
  } catch (error) {
    if (error instanceof RateLimitedAbort) throw new ListingRouteError("The price provider is busy. Try again in a few minutes.", 503, "PROVIDER_RATE_LIMITED");
    throw error;
  }
}

/**
 * The method a listing is evaluated under: the shared link candidate's own, when resolution tried
 * it, else `user_lookup`. Only the evaluation's record carries it; a check or a choice stores no
 * candidate record anywhere.
 */
async function methodOf(prisma: PrismaClient, instrumentId: string, symbol: string): Promise<CandidateMethod> {
  const link = await prisma.instrumentMarketLink.findUnique({ where: { instrumentId }, select: { candidates: true } });
  const candidates = Array.isArray(link?.candidates) ? (link!.candidates as unknown as CandidateRecord[]) : [];
  const candidate = candidates.find((entry) => entry && entry.symbol === symbol);
  return candidate && candidate.method !== "manual" ? candidate.method : "user_lookup";
}

export async function checkListing(deps: ListingDeps, vault: VaultContext, req: CheckListingRequest): Promise<CheckListingResponse> {
  const symbol = listingSymbolOf(req.symbol);
  const { instrumentId, facts } = await instrumentOf(deps, vault, req.instrumentToken);
  if (!deps.providers) throw new ListingRouteError("Market data is turned off, so listings cannot be checked.", 503, "MARKET_DATA_DISABLED");
  const method = await methodOf(deps.prisma, instrumentId, symbol);
  const stored = await deps.prisma.marketSymbol.findUnique({ where: { provider_symbol: { provider: YAHOO, symbol } }, select: LISTING_CURRENCY_SELECT });
  const evaluation = await evaluate(deps, deps.providers, facts, symbol, method, adminCurrencyOf(stored));
  // A transport failure is the provider's, not the listing's: the user is asked to try again.
  if (!evaluation.accepted && (evaluation.failure === "transient" || evaluation.failure === "error")) throw refusal("error", facts);
  const bars = fetchedBars(evaluation);
  const listingSymbol = bars?.result.symbol || symbol;
  if (bars) {
    // Shared reference data: stored so the choice that usually follows makes no second request.
    // Skipped, not refused, when the listing's currency changed since the check read it.
    await deps.prisma.$transaction(async (tx) => {
      const locked = await lockListing(tx, listingSymbol);
      if (bars.currencyRead !== null && !sameListingCurrency(locked.currency, bars.currencyRead)) return;
      await storeAcceptedListing(tx, { symbol, result: bars.result, processed: bars.processed, range: bars.range, fetchId: bars.fetchId, version: bars.version, now: deps.now ?? new Date() });
    }, TX_OPTIONS);
  }
  const fetched = evaluation.accepted ? evaluation : evaluation.fetched;
  const alternative: ListingAlternative = {
    symbol: listingSymbol,
    exchange: fetched?.result.meta.exchangeName ?? null,
    quoteCurrency: fetched?.quoteCurrency ?? null,
    origin: method === "user_lookup" ? "LOOKUP" : "CANDIDATE",
    foundBy: foundByOf(method),
    evidence: evaluationEvidence(evaluation, facts.trades.length)
  };
  return { alternative };
}

/** The listing the user's row is priced from now: their choice's, else the shared link's usable listing. */
async function currentListingSymbol(prisma: PrismaClient, vault: VaultContext, instrumentId: string): Promise<string | null> {
  const choice = await getListingChoice(prisma, vault, instrumentId);
  if (choice) return choice.choice.kind === "LISTING" ? choice.choice.symbol : null;
  const link = await prisma.instrumentMarketLink.findUnique({ where: { instrumentId }, select: { status: true, marketSymbol: { select: { symbol: true } } } });
  if (!link?.marketSymbol) return null;
  return link.status === "RESOLVED" || link.status === "RESOLVED_UNVERIFIED" || link.status === "MANUAL" ? link.marketSymbol.symbol : null;
}

/** The user's need for an instrument's prices as days: 30 days before its first trade year, and the window its trades' closes fall in. */
function needRange(facts: InstrumentFacts, now: Date): { from: LocalDate; until: LocalDate; ledgerFrom: LocalDate; ledgerTo: LocalDate } {
  const today = todayIn("UTC", now);
  return {
    from: addDays(todayIn("UTC", facts.neededFrom), -BACKFILL_LEAD_DAYS),
    until: addDays(today, -COVERED_UNTIL_DAYS_BEFORE_TODAY),
    // The same margins resolution uses to ask whether a listing has closes for the held dates.
    ledgerFrom: addDays(todayIn("UTC", facts.firstTransaction), -3),
    ledgerTo: facts.held ? today : addDays(todayIn("UTC", facts.lastTransaction), 3)
  };
}

type Decided = {
  listingSymbol: string;
  check: PriceCheck | null;
  /** Set when fetched: what to store, and the currency fields the check read (null when the chart stated one). */
  store: ReturnType<typeof fetchedBars>;
  /** The listing's currency fields as read before the transaction (the stored path compares them again under the lock). */
  storedCurrency: ListingCurrency | null;
};

export async function chooseListing(deps: ListingDeps, vault: VaultContext, req: ChooseListingRequest): Promise<ChooseListingResponse> {
  const now = deps.now ?? new Date();
  if (req.kind === "NO_MARKET_DATA") {
    const instrumentId = await resolveInstrumentToken(deps.prisma, vault, req.instrumentToken);
    if (!instrumentId) throw new ListingRouteError("Instrument not found", 404, "INSTRUMENT_NOT_FOUND");
    await saveChoice(() =>
      saveListingChoice(deps.prisma, vault, { instrumentId, choice: { kind: "NO_MARKET_DATA" }, origin: null, checkAtChoice: null, chosenAt: now, expectedRevision: req.expectedRevision })
    );
    return answer(deps.prisma, vault, instrumentId);
  }

  const symbol = listingSymbolOf(req.symbol);
  const { instrumentId, facts } = await instrumentOf(deps, vault, req.instrumentToken);
  if (req.origin === "CONFIRMED" && (await currentListingSymbol(deps.prisma, vault, instrumentId)) !== symbol) {
    throw new ListingRouteError("Only the listing that prices this instrument now can be confirmed.", 400, "CONFIRM_NOT_CURRENT");
  }

  const decided = await decide(deps, facts, symbol, await methodOf(deps.prisma, instrumentId, symbol));
  const outcome = checkOutcomeOf(decided.check);
  if (outcome === "FAILED" && req.acknowledgeMismatch !== true) {
    throw new ListingRouteError(
      "Your trade prices do not match this listing. Tick the box to use it anyway.",
      422,
      "MISMATCH_NOT_ACKNOWLEDGED",
      evidenceOf({ check: decided.check, pricedTrades: facts.trades.length })
    );
  }

  await saveChoice(() =>
    deps.prisma.$transaction(async (tx) => {
      // 0. The user's row lock, before anything else (src/lib/security/move-lock.ts).
      await lockUserForWrite(tx, vault.userId);
      // 1. The listing, locked; its currency must still be the one the check read.
      const locked = await lockListing(tx, decided.listingSymbol);
      const read = decided.store?.currencyRead ?? decided.storedCurrency;
      if (read !== null && read !== undefined && !sameListingCurrency(locked.currency, read)) {
        throw new ListingRouteError("The listing's currency changed while it was checked. Try again.", 409, "LISTING_CURRENCY_CHANGED");
      }
      // 2. Its closes, when this request fetched them.
      if (decided.store) {
        await storeAcceptedListing(tx, { symbol, result: decided.store.result, processed: decided.store.processed, range: decided.store.range, fetchId: decided.store.fetchId, version: decided.store.version, now });
      }
      // 3. Its need, so the cron keeps it fresh (shared, no user, no instrument).
      await lowerListingNeed(tx, locked.id, facts.neededFrom);
      // 4. The user's own row, over the revision the client read.
      await saveListingChoice(tx, vault, {
        instrumentId,
        choice: { kind: "LISTING", provider: "yahoo", symbol: decided.listingSymbol },
        origin: req.origin,
        checkAtChoice: outcome satisfies ListingCheckOutcome,
        chosenAt: now,
        expectedRevision: req.expectedRevision
      });
    }, TX_OPTIONS)
  );
  return answer(deps.prisma, vault, instrumentId);
}

/**
 * Whether the listing can be checked from stored closes (its history covers the need and it has a
 * provider's or an admin's currency), else fetches it (reading a chart that states no currency in
 * the admin's, `evaluateForUser`). Refuses a listing with no data, no
 * currency, or no closes for the held dates (422), and a provider failure (502).
 */
async function decide(deps: ListingDeps, facts: InstrumentFacts, symbol: string, method: CandidateMethod): Promise<Decided> {
  const now = deps.now ?? new Date();
  const range = needRange(facts, now);
  const stored = await deps.prisma.marketSymbol.findUnique({
    where: { provider_symbol: { provider: YAHOO, symbol } },
    select: { id: true, symbol: true, quoteCurrency: true, providerCurrencyRaw: true, currencyInferred: true, exchangeTimezone: true, historyFrom: true, historyTo: true }
  });
  const currency = stored ? usableCurrency(stored) : null;
  // Covered from the need: the stored closes begin by then, or the newest full fetch was asked from
  // then (a range that starts on a weekend stores its first close a day or two later), as planning reads it.
  const coveredFrom = async (listing: { id: string; historyFrom: Date | null }) =>
    (listing.historyFrom !== null && fromDbDate(listing.historyFrom) <= range.from) || ((await lastFullFetchFrom(deps.prisma, listing.id)) ?? "9999-12-31") <= range.from;
  if (stored && currency && stored.historyTo && fromDbDate(stored.historyTo) >= range.until && (await coveredFrom(stored))) {
    const inRange = await deps.prisma.marketPrice.count({ where: { marketSymbolId: stored.id, date: { gte: toDbDate(range.ledgerFrom), lte: toDbDate(range.ledgerTo) } } });
    if (inRange === 0) throw refusal("no_bars_in_range", facts);
    let check: PriceCheck | null = null;
    if (facts.trades.length > 0) {
      const closes = await loadClosesOnDays(deps.prisma, [stored.id], closeWindowDays(facts.trades));
      const quotes = fxQuotesFor(facts.trades, [currency]);
      const fxRows = quotes.length > 0 ? await loadEcbRows(deps.prisma, quotes, todayIn("UTC", facts.trades[0].tradeDate)) : [];
      check = crossCheckTrades({ trades: facts.trades, closes: closes.get(stored.id) ?? [], quoteCurrency: currency, timeZone: stored.exchangeTimezone ?? "UTC", fx: createEcbLookup(fxRows) });
    }
    return { listingSymbol: stored.symbol, check, store: null, storedCurrency: { quoteCurrency: stored.quoteCurrency, providerCurrencyRaw: stored.providerCurrencyRaw, currencyInferred: stored.currencyInferred } };
  }
  if (!deps.providers) throw new ListingRouteError("Market data is turned off, so this listing's prices cannot be fetched.", 503, "MARKET_DATA_DISABLED");
  const evaluation = await evaluate(deps, deps.providers, facts, symbol, method, adminCurrencyOf(stored));
  const failure = failureOf(evaluation);
  if (failure) throw refusal(failure, facts);
  const bars = fetchedBars(evaluation);
  if (!bars) throw refusal("error", facts);
  return { listingSymbol: bars.result.symbol || symbol, check: evaluation.priceCheck, store: bars, storedCurrency: null };
}

function refusal(failure: EvidenceFailure, facts: InstrumentFacts): ListingRouteError {
  const evidence = evidenceOf({ check: null, failure, pricedTrades: facts.trades.length });
  switch (failure) {
    case "not_found":
      return new ListingRouteError(evidence.sentence, 422, "NO_DATA", evidence);
    case "no_currency":
      return new ListingRouteError(evidence.sentence, 422, "NO_CURRENCY", evidence);
    case "no_bars_in_range":
      return new ListingRouteError(evidence.sentence, 422, "NO_BARS_IN_RANGE", evidence);
    default:
      return new ListingRouteError(evidence.sentence, 502, "PROVIDER_ERROR", evidence);
  }
}

/** Runs a save, turning a revision conflict into the route's 409. */
async function saveChoice<T>(save: () => Promise<T>): Promise<T> {
  try {
    return await save();
  } catch (error) {
    if (error instanceof ListingChoiceConflict) throw new ListingRouteError("Your choice for this instrument changed in another window. The row has been reloaded.", 409, "REVISION_CONFLICT");
    throw error;
  }
}

async function answer(prisma: PrismaClient, vault: VaultContext, instrumentId: string): Promise<ChooseListingResponse> {
  const [row, valuation] = await Promise.all([loadReviewRow(prisma, vault, instrumentId), getValuationState(prisma, vault)]);
  return { row, valuationStale: !valuation.isCurrent };
}

export async function clearListingChoice(deps: ListingDeps, vault: VaultContext, req: ClearListingChoiceRequest): Promise<ChooseListingResponse> {
  const instrumentId = await resolveInstrumentToken(deps.prisma, vault, req.instrumentToken);
  if (!instrumentId) throw new ListingRouteError("Instrument not found", 404, "INSTRUMENT_NOT_FOUND");
  await saveChoice(() => deleteListingChoice(deps.prisma, vault, instrumentId, req.expectedRevision));
  return answer(deps.prisma, vault, instrumentId);
}
