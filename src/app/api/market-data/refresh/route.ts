import { jsonError, noStoreJson } from "@/lib/api/response";
import { env } from "@/lib/env";
import { loadLedgerInstrumentIds, loadListingChoices } from "@/lib/ledger/loader";
import { loadUserInstrumentFacts } from "@/lib/ledger/instrument-facts";
import { mayHavePendingInstruments, pendingInstruments, refreshOnOpen } from "@/lib/market-data/jobs";
import { openRefreshScope, type OpenRefreshAnswer } from "@/lib/market-data/top-up";
import { log, safeError } from "@/lib/log";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";
import { getValuationState } from "@/lib/valuation/persist";

/**
 * Seconds the platform lets this function run (docs/DEPLOYMENT.md "Function durations"): the reads
 * of the user's instruments and choices before the budget starts (a 20 s allowance); the last
 * provider request of the 20 s page-open budget starts by 16 s (`OPEN_REFRESH_BUDGET_MS` less
 * `BUDGET_RESERVE_MS`), because the budget is checked after each claim (which never waits for a
 * row lock) and immediately before each per-listing request, a full refetch included; what follows
 * that start is one provider request and one transaction under a request's limits
 * (`REQUEST_TRANSACTION_OPTIONS`); then the pending-instrument count, which may decrypt the whole
 * ledger, and the valuation state (a 20 s allowance): 123.5 s. A refresh normally ends in a second
 * or two.
 */
export const maxDuration = 130;

/**
 * The page-open price refresh (WP30): tops up the closes of the listings the session user's
 * valuation prices from and fills FX, then answers counts only:
 *
 *   { status: "DISABLED" | "COMPLETE" | "PARTIAL", listingsUpdated, instrumentsPending, valuationStale }
 *
 * `valuationStale` says whether the user's stored valuation no longer matches its inputs (the page
 * then asks for one unforced rebuild), and `instrumentsPending` how many of the user's instruments
 * still have no listing (the page then drives `POST /api/market-data/prepare`). Nothing here
 * rebuilds. A rate-limited or partial refresh still answers 200: the stored figures stay.
 */
export async function POST() {
  const started = Date.now();
  let userId: string | null = null;
  try {
    const vault = await requireApiVault();
    userId = vault.userId;
    if (!env.MARKET_DATA_ENABLED || env.ANALYTICS_DEMO_DATA) {
      const disabled: OpenRefreshAnswer = { status: "DISABLED", listingsUpdated: 0, instrumentsPending: 0, valuationStale: false };
      return noStoreJson(disabled);
    }
    const instrumentIds = await loadLedgerInstrumentIds(prisma, vault);
    const choices = await loadListingChoices(prisma, vault, instrumentIds);
    const scope = await openRefreshScope(prisma, instrumentIds, choices);
    const run = await refreshOnOpen({ prisma }, scope);
    const now = new Date();
    const instrumentsPending = (await mayHavePendingInstruments(prisma, instrumentIds, now)) ? await pendingInstruments(prisma, await loadUserInstrumentFacts(prisma, vault), now) : 0;
    const state = await getValuationState(prisma, vault);
    const report = "report" in run ? run.report : null;
    const answer: OpenRefreshAnswer = {
      status: run.status,
      listingsUpdated: report?.changedMarketSymbolIds.length ?? 0,
      instrumentsPending,
      valuationStale: state.snapshot !== null && !state.isCurrent
    };
    log.event("market_data.open_refresh", {
      userId,
      status: run.status,
      listingCount: report?.listings ?? 0,
      requestCount: report?.requests ?? 0,
      appendedCount: report?.appended ?? 0,
      fallbackCount: report?.fallbacks.length ?? 0,
      changedCount: answer.listingsUpdated,
      rateLimited: report?.rateLimited ?? false,
      durationMs: Date.now() - started
    });
    return noStoreJson(answer);
  } catch (error) {
    if (userId) log.error("market_data.open_refresh_failed", { userId, error: safeError(error), durationMs: Date.now() - started });
    return jsonError(error);
  }
}
