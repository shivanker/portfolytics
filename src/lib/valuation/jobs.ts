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
    } catch {
      marketData = { status: "FAILED" };
    }
  }

  let valuation: LedgerChangeOutcome["valuation"];
  try {
    const result = await rebuildValuation(prisma, vault, { now: options.now?.() });
    valuation = result.runId ? { status: result.status, runId: result.runId } : { status: result.status };
  } catch {
    // rebuildValuation has already recorded the failure; the trust strip shows it.
    valuation = { status: "FAILED" };
  }
  return { marketData, valuation };
}
