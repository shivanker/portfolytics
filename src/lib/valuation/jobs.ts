/**
 * Valuation jobs as plain functions (no queue). `rebuildValuation` (persist.ts) is the rebuild
 * itself: a fingerprint check, then a whole-user build stored in one statement, guarded by a
 * per-user build lease (a concurrent build returns BUSY). This module adds what used to
 * happen around it in the worker, for callers that change the ledger in a request.
 *
 * Callers: the import commit and rollback routes (`rebuildAfterLedgerChange`), the Update-now
 * route (`src/lib/analytics/services/recompute.ts`), and `scripts/valuation.ts` (directly).
 */
import type { PrismaClient } from "@prisma/client";
import type { VaultContext } from "@/lib/vault/context";
import { env } from "@/lib/env";
import { loadUserInstrumentFacts } from "@/lib/ledger/instrument-facts";
import { loadLedgerInstrumentIds } from "@/lib/ledger/loader";
import {
  backfillNewInstruments,
  mayHavePendingInstruments,
  pendingInstruments,
  summarizeRun,
  type MarketDataJobDeps,
  type MarketDataRunSummary
} from "@/lib/market-data/jobs";
import { log, safeError } from "@/lib/log";
import { rebuildValuation, type RebuildStatus } from "@/lib/valuation/persist";

/**
 * The pending count an import commit answers instead of backfilling (WP32 phase 1): how many of the
 * user's instruments still have no market listing (or a retry due), and what happens to them.
 * `ON_NEXT_VISIT`: some are pending; the import form's prepare loop matches them if the user stays,
 * and the next page the user opens (WP30's on-open preparation) if not. `NOTHING_TO_DO`: none are.
 * `DISABLED`: market data is off (or the installation serves demo figures, for which no page
 * prepares anything), so nothing will be matched and the count is 0.
 */
export type PendingInstrumentsOutcome = { status: "ON_NEXT_VISIT" | "NOTHING_TO_DO" | "DISABLED"; instrumentsPending: number };

export type LedgerChangeOutcome = {
  /**
   * The command line's backfill (`MarketDataRunSummary`), the commit's pending count
   * (`PendingInstrumentsOutcome`), FAILED when either could not be made, or null when the caller
   * asked for neither (a rollback adds no instrument).
   */
  marketData: MarketDataRunSummary | PendingInstrumentsOutcome | { status: "FAILED" } | null;
  valuation: { status: RebuildStatus; runId?: string } | { status: "FAILED" };
};

/**
 * Counts the user's pending instruments with no provider request, by the rule the page-open refresh
 * route answers with (`POST /api/market-data/refresh`): the cheap look at the ledger's instrument
 * ids first (`mayHavePendingInstruments`), then, only when something may be pending, the resolver's
 * own rule over the user's instrument facts (`pendingInstruments`). So instruments a commit calls
 * pending are the ones the next page's refresh counts, and that page then prepares them.
 */
async function countPendingInstruments(prisma: PrismaClient, vault: VaultContext, now: Date): Promise<PendingInstrumentsOutcome> {
  if (!env.MARKET_DATA_ENABLED || env.ANALYTICS_DEMO_DATA) return { status: "DISABLED", instrumentsPending: 0 };
  const instrumentIds = await loadLedgerInstrumentIds(prisma, vault);
  const instrumentsPending = (await mayHavePendingInstruments(prisma, instrumentIds, now)) ? await pendingInstruments(prisma, await loadUserInstrumentFacts(prisma, vault), now) : 0;
  return { status: instrumentsPending > 0 ? "ON_NEXT_VISIT" : "NOTHING_TO_DO", instrumentsPending };
}

/**
 * After a ledger change has committed: optionally backfill market data for instruments the
 * user's ledger references without a market link (budgeted; the command-line import), or only
 * count them with no provider request (`countPending`; the import commit route, whose answer does
 * not wait for providers), then rebuild the user's valuation if its inputs changed. With both,
 * the backfill runs and nothing is counted separately. Never throws: the ledger change already
 * stands, and a failure here leaves the valuation stale (or FAILED) for Update now to retry. The
 * outcome carries statuses and counts only.
 */
export async function rebuildAfterLedgerChange(
  prisma: PrismaClient,
  vault: VaultContext,
  options: {
    backfill: boolean;
    countPending?: boolean;
    now?: () => Date;
    providers?: MarketDataJobDeps["providers"];
    clock?: () => number;
    backfillBudgetMs?: number;
  }
): Promise<LedgerChangeOutcome> {
  const started = Date.now();
  let marketData: LedgerChangeOutcome["marketData"] = null;
  if (options.backfill) {
    try {
      // The user's instrument facts, read in this request through the ledger loader: the
      // resolution cross-check uses this user's trades only.
      const facts = await loadUserInstrumentFacts(prisma, vault);
      const result = await backfillNewInstruments(
        { prisma, providers: options.providers, now: options.now, clock: options.clock },
        facts,
        { budgetMs: options.backfillBudgetMs }
      );
      marketData = summarizeRun(result);
    } catch (error) {
      log.error("ledger.follow_up_market_data_failed", { userId: vault.userId, error: safeError(error) });
      marketData = { status: "FAILED" };
    }
  } else if (options.countPending) {
    try {
      marketData = await countPendingInstruments(prisma, vault, options.now?.() ?? new Date());
    } catch (error) {
      log.error("ledger.follow_up_market_data_failed", { userId: vault.userId, error: safeError(error) });
      marketData = { status: "FAILED" };
    }
  }

  let valuation: LedgerChangeOutcome["valuation"];
  try {
    const result = await rebuildValuation(prisma, vault, { now: options.now?.() });
    valuation = result.runId ? { status: result.status, runId: result.runId } : { status: result.status };
  } catch (error) {
    // rebuildValuation has already recorded the failure; the trust strip shows it.
    log.error("ledger.follow_up_valuation_failed", { userId: vault.userId, error: safeError(error) });
    valuation = { status: "FAILED" };
  }
  log.event("ledger.follow_up", {
    userId: vault.userId,
    backfill: options.backfill,
    marketData: marketData?.status ?? null,
    listingsFetchedCount: marketData && "listingsFetched" in marketData ? marketData.listingsFetched : null,
    linksResolvedCount: marketData && "linksResolved" in marketData ? marketData.linksResolved : null,
    instrumentsPendingCount: marketData && "instrumentsPending" in marketData ? marketData.instrumentsPending : null,
    valuation: valuation.status,
    runId: "runId" in valuation ? (valuation.runId ?? null) : null,
    durationMs: Date.now() - started
  });
  return { marketData, valuation };
}
