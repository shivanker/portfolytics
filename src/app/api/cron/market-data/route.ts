import { isAuthorizedCronRequest } from "@/lib/api/cron-auth";
import { noStoreJson } from "@/lib/api/response";
import { env } from "@/lib/env";
import { log, safeError } from "@/lib/log";
import { runScheduledMarketData, summarizeRun } from "@/lib/market-data/jobs";
import { prisma } from "@/lib/prisma";
import { sweepExpiredSessions } from "@/lib/security/session-store";

export const dynamic = "force-dynamic";
/**
 * Seconds the platform lets this function run (docs/DEPLOYMENT.md "Function durations"): the
 * Hobby plan's maximum. The refresh's own 210 s budget (`CRON_BUDGET_MS`) stops starting new
 * work first; a provider request that started can overrun it by its timeout and one retry.
 */
export const maxDuration = 300;

/**
 * The scheduled market-data refresh, for a platform cron: `GET` with
 * `Authorization: Bearer $CRON_SECRET`. Prunes retained fetch bodies, then resolves due links,
 * fills FX gaps, and fetches due listings (stalest first) until its time budget is spent.
 * Safe to call repeatedly; a call after a PARTIAL one continues with what is still due.
 *
 * Touches shared reference data only and rebuilds no one's valuation. It also deletes expired
 * session rows (`sweepExpiredSessions`): a delete by expiry time alone, which needs no key and
 * reads no row. Answers and logs counts and statuses, never symbols, user ids, or provider
 * messages.
 */
export async function GET(request: Request) {
  if (!env.CRON_SECRET) {
    log.warn("market_data.cron_refused", { reason: "not_configured" });
    return noStoreJson({ error: "Cron is not configured" }, { status: 503 });
  }
  if (!isAuthorizedCronRequest(request, env.CRON_SECRET)) {
    log.warn("market_data.cron_refused", { reason: "unauthorized" });
    return noStoreJson({ error: "Unauthorized" }, { status: 401 });
  }
  const started = Date.now();
  let sessionsSwept: number | null = null;
  try {
    sessionsSwept = await sweepExpiredSessions(prisma);
  } catch (error) {
    log.error("auth.session_sweep_failed", { error: safeError(error) });
  }
  try {
    const { pruned, refresh } = await runScheduledMarketData({ prisma });
    const summary = summarizeRun(refresh);
    const durationMs = Date.now() - started;
    log.event("market_data.cron_run", {
      status: summary.status,
      prunedCount: pruned,
      linksResolvedCount: summary.linksResolved,
      linksUnresolvedCount: summary.linksUnresolved,
      instrumentsDeferredCount: summary.instrumentsDeferred,
      listingsFetchedCount: summary.listingsFetched,
      listingsSkippedCount: summary.listingsSkipped,
      listingsDeferredCount: summary.listingsDeferred,
      rowsWrittenCount: summary.rowsWritten,
      fxRowsWrittenCount: summary.fxRowsWritten,
      failureCount: summary.failures,
      rateLimited: summary.rateLimited,
      budgetExhausted: summary.budgetExhausted,
      sessionsSweptCount: sessionsSwept,
      durationMs
    });
    return noStoreJson({ pruned, refresh: summary, sessionsSwept, durationMs });
  } catch (error) {
    log.error("market_data.cron_failed", { error: safeError(error), durationMs: Date.now() - started });
    return noStoreJson({ error: "Market-data refresh failed" }, { status: 500 });
  }
}
