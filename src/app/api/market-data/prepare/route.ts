import { jsonError, noStoreJson } from "@/lib/api/response";
import { loadUserInstrumentFacts } from "@/lib/ledger/instrument-facts";
import { prepareMarketData } from "@/lib/market-data/jobs";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";
import { refuseMovedWrite } from "@/lib/security/move-lock";
import { rebuildValuation } from "@/lib/valuation/persist";

/**
 * Seconds the platform lets this function run (docs/DEPLOYMENT.md "Function durations"): the
 * last provider request of one 16 s prepare step starts within its budget less the reserve
 * (`PREPARE_BUDGET_MS`, `BUDGET_RESERVE_MS`); then that request, the FX request a check may make,
 * and the transactions that can follow them under a request's limits
 * (`REQUEST_TRANSACTION_OPTIONS`: the FX rates' store, the publication, its fallback); then the
 * valuation rebuild when nothing is left. A step normally ends within its budget.
 */
export const maxDuration = 245;

/**
 * One short, budgeted step of preparing market data for the session user's portfolio after
 * an import: symbol resolution against the user's own trades, then backfills of listings that
 * still need their history. Answers counts and statuses only:
 *
 *   { status: "WORKING" | "DONE" | "DISABLED", instrumentsPending, listingsPending, run,
 *     valuation: { status, runId? } | null }
 *
 * The client calls again while the status is WORKING, showing progress. Once nothing is left
 * (DONE or DISABLED) the route rebuilds the user's valuation if its inputs changed; until
 * then valuation keeps using trade-price estimates for instruments without closes.
 */
export async function POST() {
  try {
    const vault = await requireApiVault();
    refuseMovedWrite(vault);
    const facts = await loadUserInstrumentFacts(prisma, vault);
    const progress = await prepareMarketData({ prisma }, facts);
    let valuation: { status: string; runId?: string } | null = null;
    if (progress.status !== "WORKING") {
      const built = await rebuildValuation(prisma, vault);
      valuation = built.runId ? { status: built.status, runId: built.runId } : { status: built.status };
    }
    return noStoreJson({ ...progress, valuation });
  } catch (error) {
    return jsonError(error);
  }
}
