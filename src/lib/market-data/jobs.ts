/**
 * Market-data jobs as plain functions (no queue). They replace the predecessor's background
 * worker: the cron route (`GET /api/cron/market-data`) runs `runScheduledMarketData`, an import
 * commit runs `backfillNewInstruments` in-request, and `scripts/market-data.ts` calls the
 * refresh directly.
 *
 * Request-scoped callers always run under a time budget and with the interactive HTTP policy
 * (no minute-long 429 back-off), so a slow provider cannot hold a request open: whatever does
 * not start in time stays due for the next call. Nothing here touches a user's valuation; a
 * refresh that changes closes or FX makes affected valuations stale, and the user's next
 * rebuild (Update now, an import, or `scripts/valuation.ts`) picks the change up.
 */
import type { PrismaClient } from "@prisma/client";
import { env } from "@/lib/env";
import { timeBudget } from "@/lib/market-data/budget";
import { INTERACTIVE_HTTP_POLICY } from "@/lib/market-data/http";
import { createDefaultMarketDataProviders } from "@/lib/market-data/providers";
import type { MarketDataProviders } from "@/lib/market-data/providers/types";
import { pruneMarketDataFetches } from "@/lib/market-data/prune";
import { refreshMarketData, type MarketDataRefreshReport } from "@/lib/market-data/refresh";

/** The cron route's budget: well inside a 60-second serverless limit. */
export const CRON_BUDGET_MS = 45_000;
/** The post-import backfill's budget: the import response should not wait long. */
export const POST_IMPORT_BUDGET_MS = 10_000;
/** No new unit of provider work starts with less than this left (see `budget.ts`). */
export const BUDGET_RESERVE_MS = 4_000;
/**
 * A scheduled run does not refetch a listing fetched this recently, so calling the cron
 * route again after a budget ran out continues with the listings still due.
 */
export const CRON_REFETCH_AFTER_MS = 6 * 60 * 60 * 1_000;

export type MarketDataJobDeps = {
  prisma: PrismaClient;
  /** Injected in tests; otherwise bound to the real providers when market data is enabled. */
  providers?: MarketDataProviders;
  /** The data clock (valuation and listing dates); defaults to the real clock. */
  now?: () => Date;
  /** The budget clock in epoch milliseconds; defaults to `Date.now`. */
  clock?: () => number;
};

export type MarketDataRunResult =
  | { status: "DISABLED" }
  | { status: "NOTHING_TO_DO" }
  /** COMPLETE: everything due was attempted. PARTIAL: a budget or a rate limit stopped it. */
  | { status: "COMPLETE" | "PARTIAL"; report: MarketDataRefreshReport };

/** Counts only: safe for a route response or a log line (no symbols, ids, or messages). */
export type MarketDataRunSummary = {
  status: MarketDataRunResult["status"];
  linksResolved: number;
  linksUnresolved: number;
  instrumentsDeferred: number;
  listingsFetched: number;
  listingsSkipped: number;
  listingsDeferred: number;
  rowsWritten: number;
  fxRowsWritten: number;
  failures: number;
  rateLimited: boolean;
  budgetExhausted: boolean;
};

export function summarizeRun(result: MarketDataRunResult): MarketDataRunSummary {
  const report = "report" in result ? result.report : null;
  return {
    status: result.status,
    linksResolved: report?.linksResolved ?? 0,
    linksUnresolved: report?.linksUnresolved ?? 0,
    instrumentsDeferred: report?.resolution?.deferred ?? 0,
    listingsFetched: report?.listingsFetched ?? 0,
    listingsSkipped: report?.listingsSkipped ?? 0,
    listingsDeferred: report?.listingsDeferred ?? 0,
    rowsWritten: report?.rowsWritten ?? 0,
    fxRowsWritten: report?.fx?.rowsWritten ?? 0,
    failures: report?.failures.length ?? 0,
    rateLimited: report?.rateLimited ?? false,
    budgetExhausted: report?.budgetExhausted ?? false
  };
}

/** One human-readable line for the operations CLI. */
export function summarizeRefresh(report: MarketDataRefreshReport): string {
  const parts = [
    `links resolved ${report.linksResolved}, unresolved ${report.linksUnresolved}`,
    `listings fetched ${report.listingsFetched} (skipped ${report.listingsSkipped})`,
    `rows written ${report.rowsWritten}`,
    `listings changed ${report.changedMarketSymbolIds.length}`,
    `fx rows ${report.fx?.rowsWritten ?? 0}${report.fx?.error ? ` (fx error: ${report.fx.error})` : ""}`
  ];
  if (report.fullRefetches.length) parts.push(`full refetches: ${report.fullRefetches.join(", ")}`);
  if (report.failures.length) parts.push(`failures: ${report.failures.map((failure) => `${failure.symbol} ${failure.outcome}`).join(", ")}`);
  if (report.rateLimited) parts.push("RATE LIMITED: remaining listings wait for the next run");
  if (report.budgetExhausted) parts.push(`TIME BUDGET SPENT: ${report.listingsDeferred} listings and ${report.resolution?.deferred ?? 0} instruments wait for the next run`);
  return parts.join("; ");
}

function interactiveProviders(deps: MarketDataJobDeps): MarketDataProviders | null {
  if (deps.providers) return deps.providers;
  if (!env.MARKET_DATA_ENABLED) return null;
  return createDefaultMarketDataProviders(env, { policy: INTERACTIVE_HTTP_POLICY });
}

function outcome(report: MarketDataRefreshReport): MarketDataRunResult {
  return { status: report.budgetExhausted || report.rateLimited ? "PARTIAL" : "COMPLETE", report };
}

/** Clears retained response bodies past the retention window. Idempotent; no network. */
export async function runMarketDataPrune(deps: Pick<MarketDataJobDeps, "prisma" | "now">): Promise<{ cleared: number }> {
  return pruneMarketDataFetches(deps.prisma, deps.now?.() ?? new Date());
}

/**
 * The scheduled refresh behind the cron route: prune, then resolve due links, fill FX, and
 * fetch due listings under `budgetMs`. Safe to call repeatedly: resolution only retries links
 * whose retry date has passed, FX fetches only missing days, and listings fetched within
 * `CRON_REFETCH_AFTER_MS` are skipped, so a second call continues where the first stopped.
 */
export async function runScheduledMarketData(
  deps: MarketDataJobDeps,
  options: { budgetMs?: number } = {}
): Promise<{ pruned: number; refresh: MarketDataRunResult }> {
  const now = deps.now?.() ?? new Date();
  const budget = timeBudget(options.budgetMs ?? CRON_BUDGET_MS, { reserveMs: BUDGET_RESERVE_MS, now: deps.clock });
  const { cleared } = await runMarketDataPrune({ prisma: deps.prisma, now: () => now });
  const providers = interactiveProviders(deps);
  if (!providers) return { pruned: cleared, refresh: { status: "DISABLED" } };
  const report = await refreshMarketData({
    prisma: deps.prisma,
    providers,
    now,
    budget,
    skipFetchedWithinMs: CRON_REFETCH_AFTER_MS
  });
  return { pruned: cleared, refresh: outcome(report) };
}

/**
 * The in-request backfill after an import commit: when the user's ledger references an
 * instrument with no market link yet, resolve links and backfill the new listings' history
 * within a small budget. The cron picks up whatever does not finish. Without such an
 * instrument it makes no request at all.
 */
export async function backfillNewInstruments(
  deps: MarketDataJobDeps,
  userId: string,
  options: { budgetMs?: number } = {}
): Promise<MarketDataRunResult> {
  const now = deps.now?.() ?? new Date();
  const budget = timeBudget(options.budgetMs ?? POST_IMPORT_BUDGET_MS, { reserveMs: BUDGET_RESERVE_MS, now: deps.clock });
  const providers = interactiveProviders(deps);
  if (!providers) return { status: "DISABLED" };
  const unlinked = await deps.prisma.transaction.findFirst({
    where: { userId, instrumentId: { not: null }, instrument: { marketLink: null } },
    select: { id: true }
  });
  if (!unlinked) return { status: "NOTHING_TO_DO" };
  const report = await refreshMarketData({ prisma: deps.prisma, providers, now, budget, newOnly: true });
  return outcome(report);
}
