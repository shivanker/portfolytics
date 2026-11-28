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
import { loadUserInstrumentFacts } from "@/lib/ledger/instrument-facts";
import { backfillNewInstruments, summarizeRun, type MarketDataJobDeps, type MarketDataRunSummary } from "@/lib/market-data/jobs";
import { log, safeError } from "@/lib/log";
import { rebuildValuation, type RebuildStatus } from "@/lib/valuation/persist";

export type LedgerChangeOutcome = {
  /** null when the caller asked for no market-data backfill (a rollback adds no instrument). */
  marketData: MarketDataRunSummary | { status: "FAILED" } | null;
  valuation: { status: RebuildStatus; runId?: string } | { status: "FAILED" };
};

/**
 * After a ledger change has committed: optionally backfill market data for instruments the
 * user's ledger references without a market link (budgeted), then rebuild the user's
 * valuation if its inputs changed. Never throws: the ledger change already stands, and a
 * failure here leaves the valuation stale (or FAILED) for Update now to retry. The outcome
 * carries statuses and counts only.
 */
export async function rebuildAfterLedgerChange(
  prisma: PrismaClient,
  vault: VaultContext,
  options: { backfill: boolean; now?: () => Date; providers?: MarketDataJobDeps["providers"]; clock?: () => number; backfillBudgetMs?: number }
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
    valuation: valuation.status,
    runId: "runId" in valuation ? (valuation.runId ?? null) : null,
    durationMs: Date.now() - started
  });
  return { marketData, valuation };
}
