import { jsonError, noStoreJson } from "@/lib/api/response";
import { loadUserInstrumentFacts } from "@/lib/ledger/instrument-facts";
import { prepareMarketData } from "@/lib/market-data/jobs";
import { prisma } from "@/lib/prisma";
import { requireApiUser } from "@/lib/security/auth";
import { rebuildValuation } from "@/lib/valuation/persist";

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
    const user = await requireApiUser();
    const facts = await loadUserInstrumentFacts(prisma, user.id);
    const progress = await prepareMarketData({ prisma }, facts);
    let valuation: { status: string; runId?: string } | null = null;
    if (progress.status !== "WORKING") {
      const built = await rebuildValuation(prisma, user.id);
      valuation = built.runId ? { status: built.status, runId: built.runId } : { status: built.status };
    }
    return noStoreJson({ ...progress, valuation });
  } catch (error) {
    return jsonError(error);
  }
}
