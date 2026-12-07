import { z } from "zod";
import { jsonError, noStoreJson } from "@/lib/api/response";
import { readTextBody, requireJsonContentType } from "@/lib/api/request-body";
import { env } from "@/lib/env";
import { loadLedgerInstrumentIds, loadListingChoices } from "@/lib/ledger/loader";
import { loadUserInstrumentFacts } from "@/lib/ledger/instrument-facts";
import { mayHavePendingInstruments, pendingInstruments, refreshOnOpen } from "@/lib/market-data/jobs";
import { REFRESH_TRIGGERS, type RefreshTrigger } from "@/lib/market-data/live-gaps";
import { openRefreshScope, refreshStatus, type MarketRefreshAnswer } from "@/lib/market-data/top-up";
import { log, safeError } from "@/lib/log";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";
import { refuseMovedWrite } from "@/lib/security/move-lock";
import { getValuationState } from "@/lib/valuation/persist";

/**
 * Seconds the platform lets this function run (docs/DEPLOYMENT.md "Function durations"): the reads
 * of the user's instruments and choices before the budget starts (a 20 s allowance); the last
 * provider request of the 20 s page-open budget starts by 16 s (`OPEN_REFRESH_BUDGET_MS` less
 * `BUDGET_RESERVE_MS`), because the budget is checked after each claim (which never waits for a
 * row lock) and immediately before each per-listing request, a full refetch included; what follows
 * that start is one provider request and one transaction under a request's limits
 * (`REQUEST_TRANSACTION_OPTIONS`; the live quotes and rates, WP31, are stored in that same
 * transaction, so they add nothing); then the pending-instrument count, which may decrypt the whole
 * ledger, and the valuation state (a 20 s allowance): 123.5 s. A refresh normally ends in a second
 * or two.
 */
export const maxDuration = 130;

const MAX_BODY_BYTES = 256;

/** The optional body: `{ "trigger": "open" | "manual" }` (a page opening, or a press of the refresh control). */
const bodySchema = z.object({ trigger: z.enum(REFRESH_TRIGGERS) }).strict();

function badRequest(message: string) {
  return Object.assign(new Error(message), { status: 400 });
}

/** The trigger: no body is `open`; a JSON body must name one; anything else is refused (400, or 415 when not JSON). */
async function readTrigger(request: Request): Promise<RefreshTrigger> {
  if (!request.body || request.headers.get("content-length") === "0") return "open";
  requireJsonContentType(request);
  const text = await readTextBody(request, MAX_BODY_BYTES);
  if (text === "") return "open";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw badRequest("Request body must be valid JSON");
  }
  const result = bodySchema.safeParse(parsed);
  if (!result.success) throw badRequest("The request body may only name the refresh trigger");
  return result.data.trigger;
}

/** A refusal of the request itself (a bad body, no session): not a failed refresh. */
function isRequestRefusal(error: unknown): boolean {
  const status = typeof error === "object" && error !== null ? Number((error as { status?: unknown }).status) : NaN;
  return Number.isInteger(status) && status >= 400 && status < 500;
}

/**
 * The page-open price refresh (WP30) and the refresh control (WP31): tops up the closes of the
 * listings the session user's valuation prices from, stores their quotes and the live rates of
 * every needed currency, and fills FX, asking again only for listings and pairs outside the
 * trigger's gap (5 minutes on open, 1 minute on a press of refresh). Answers counts only
 * (`MarketRefreshAnswer`):
 *
 *   { status: "UPDATED" | "NOTHING_NEW" | "RATE_LIMITED" | "FAILED" | "DISABLED",
 *     closesStored, quotesChanged, ratesChanged, listingsUpdated, instrumentsPending, valuationStale }
 *
 * `valuationStale` says whether the user's stored valuation no longer matches its inputs (the page
 * then asks for one unforced rebuild), and `instrumentsPending` how many of the user's instruments
 * still have no listing (the page then drives `POST /api/market-data/prepare`). Nothing here
 * rebuilds. A rate-limited or partial refresh still answers 200: the stored figures stay.
 */
export async function POST(request: Request) {
  const started = Date.now();
  let userId: string | null = null;
  try {
    const vault = await requireApiVault();
    refuseMovedWrite(vault);
    userId = vault.userId;
    const trigger = await readTrigger(request);
    if (!env.MARKET_DATA_ENABLED || env.ANALYTICS_DEMO_DATA) {
      const disabled: MarketRefreshAnswer = { status: "DISABLED", closesStored: 0, quotesChanged: 0, ratesChanged: 0, listingsUpdated: 0, instrumentsPending: 0, valuationStale: false };
      return noStoreJson(disabled);
    }
    const instrumentIds = await loadLedgerInstrumentIds(prisma, vault);
    const choices = await loadListingChoices(prisma, vault, instrumentIds);
    const scope = await openRefreshScope(prisma, instrumentIds, choices);
    const run = await refreshOnOpen({ prisma }, scope, { trigger });
    const now = new Date();
    const instrumentsPending = (await mayHavePendingInstruments(prisma, instrumentIds, now)) ? await pendingInstruments(prisma, await loadUserInstrumentFacts(prisma, vault), now) : 0;
    const state = await getValuationState(prisma, vault);
    const report = "report" in run ? run.report : null;
    const closesStored = report?.changedMarketSymbolIds.length ?? 0;
    const answer: MarketRefreshAnswer = {
      status: refreshStatus(report),
      closesStored,
      quotesChanged: report?.quotesChanged ?? 0,
      ratesChanged: report?.ratesChanged ?? 0,
      listingsUpdated: closesStored,
      instrumentsPending,
      valuationStale: state.snapshot !== null && !state.isCurrent
    };
    // Counts only: never a symbol, a price, or a rate.
    log.event("market_data.open_refresh", {
      userId,
      trigger,
      status: answer.status,
      runStatus: run.status,
      listingCount: report?.listings ?? 0,
      requestCount: report?.requests ?? 0,
      appendedCount: report?.appended ?? 0,
      fallbackCount: report?.fallbacks.length ?? 0,
      fallbackDeferredCount: report?.fallbacksDeferred ?? 0,
      changedCount: closesStored,
      quoteStoredCount: report?.quotesStored ?? 0,
      quoteChangedCount: answer.quotesChanged,
      quoteDroppedCount: report ? Object.values(report.quoteDrops).reduce((sum, count) => sum + count, 0) : 0,
      quoteBadPriceCount: report?.quoteDrops.BAD_PRICE ?? 0,
      quoteBadTimeCount: report?.quoteDrops.BAD_TIME ?? 0,
      quoteNoTimeZoneCount: report?.quoteDrops.NO_TIME_ZONE ?? 0,
      quoteNoSessionCount: report?.quoteDrops.NO_SESSION ?? 0,
      quoteOtherSessionCount: report?.quoteDrops.OTHER_SESSION ?? 0,
      quoteFutureTimeCount: report?.quoteDrops.FUTURE_TIME ?? 0,
      pairCount: report?.pairs ?? 0,
      pairClaimedCount: report?.pairsClaimed ?? 0,
      rateStoredCount: report?.ratesStored ?? 0,
      rateChangedCount: answer.ratesChanged,
      rateDroppedCount: report ? Object.values(report.rateDrops).reduce((sum, count) => sum + count, 0) : 0,
      rateBadPriceCount: report?.rateDrops.BAD_PRICE ?? 0,
      rateBadTimeCount: report?.rateDrops.BAD_TIME ?? 0,
      rateWrongCurrencyCount: report?.rateDrops.WRONG_CURRENCY ?? 0,
      rateNoSessionCount: report?.rateDrops.NO_SESSION ?? 0,
      rateOtherSessionCount: report?.rateDrops.OTHER_SESSION ?? 0,
      rateFutureTimeCount: report?.rateDrops.FUTURE_TIME ?? 0,
      rateLimited: report?.rateLimited ?? false,
      durationMs: Date.now() - started
    });
    return noStoreJson(answer);
  } catch (error) {
    if (userId && !isRequestRefusal(error)) log.error("market_data.open_refresh_failed", { userId, error: safeError(error), durationMs: Date.now() - started });
    return jsonError(error);
  }
}
