/**
 * Market-data jobs as plain functions (no queue). They replace the predecessor's background
 * worker: the cron route (`GET /api/cron/market-data`) runs `runScheduledMarketData`, which
 * refreshes shared data only and resolves nothing; an import commit and the prepare route run
 * `backfillNewInstruments` in the signed-in user's request with that user's instrument facts;
 * the page-open refresh route runs `refreshOnOpen` with the listings the user's valuation prices
 * from (WP30); and `scripts/market-data.ts` calls the refresh directly. Nothing here reads a
 * user's rows.
 *
 * Request-scoped callers always run under a time budget and with the interactive HTTP policy
 * (no minute-long 429 back-off), so a slow provider cannot hold a request open: whatever does
 * not start in time stays due for the next call. Nothing here touches a user's valuation; a
 * refresh that changes closes or FX makes affected valuations stale, and the user's next
 * rebuild (the page's automatic update after its price refresh, Update now, an import, or
 * `scripts/valuation.ts`) picks the change up.
 */
import type { PrismaClient } from "@prisma/client";
import { env } from "@/lib/env";
import { timeBudget } from "@/lib/market-data/budget";
import { INTERACTIVE_HTTP_POLICY } from "@/lib/market-data/http";
import { createDefaultMarketDataProviders } from "@/lib/market-data/providers";
import type { MarketDataProviders } from "@/lib/market-data/providers/types";
import type { InstrumentFacts } from "@/lib/market-data/facts";
import { topUpListings, type TopUpReport } from "@/lib/market-data/top-up";
import type { RefreshTrigger } from "@/lib/market-data/live-gaps";
import { pruneMarketDataFetches } from "@/lib/market-data/prune";
import { countListingsNeedingHistory, refreshMarketData, type MarketDataRefreshReport } from "@/lib/market-data/refresh";
import { fxFillPending } from "@/lib/market-data/fx";
import { dueForResolution, linkIsDue } from "@/lib/market-data/resolution";
import { REQUEST_TRANSACTION_OPTIONS } from "@/lib/market-data/store";

/**
 * The cron route's budget. The platform runs the cron once a day (Vercel Hobby) and lets it run
 * 300 s, so one run must refresh every listing: requests to a provider go one at a time, at least
 * `MARKET_DATA_MIN_INTERVAL_MS` (250 ms by default) apart, and a listing also costs its request's
 * own time and its transaction, so a run reaches several hundred listings. It stays far enough
 * inside the route's `maxDuration` for the one provider request that may still be running when it
 * ends (docs/DEPLOYMENT.md "The daily cron").
 */
export const CRON_BUDGET_MS = 210_000;
/** The post-import backfill's budget: the import response should not wait long. */
export const POST_IMPORT_BUDGET_MS = 10_000;
/**
 * One prepare call's budget: short calls the client repeats while it shows progress. Resolution
 * starts no candidate fetch once the budget is spent. An instrument whose candidates were not all
 * fetched is not compared in full: a call's first is recorded with what was tried and tried again
 * the next day, and a later one is left due for the next call. So one call should have time for
 * one instrument's whole identifier pass at the providers' pace (the search and `MAX_CANDIDATES`
 * fetches, each allowed 1.5 s for the 250 ms pacing and its own time, with the OpenFIGI request
 * and the FX request): about 10.5 s of the 12 s left before the reserve (`platform-config.test.ts`).
 */
export const PREPARE_BUDGET_MS = 16_000;
/** No new unit of provider work starts with less than this left (see `budget.ts`). */
export const BUDGET_RESERVE_MS = 4_000;
/**
 * One listing check, choice, or lookup on the review page (WP28): the request holds until its
 * fetch ends (nothing "pending" is stored), so the user waits at most about this long. A check or
 * choice makes at most one chart request and one FX request; a lookup evaluates up to three.
 */
export const LISTING_REQUEST_BUDGET_MS = 30_000;
/** One suggest request (WP29): the identifier providers, the model call, and its candidates' fetches. */
export const LISTING_SUGGEST_BUDGET_MS = 45_000;
/**
 * The suggest request's reserve: no provider request starts with less than this left, so the last
 * one starts by 25 s and the route's duration covers it, the FX request it may make, and the
 * transactions that follow under a request's limits (`platform-config.test.ts`). The model call has its own floor
 * (`SUGGESTION_MIN_REMAINING_MS`, 25 s), so a model answered in under 5 s leaves time to fetch its
 * suggestions.
 */
export const LISTING_SUGGEST_RESERVE_MS = 20_000;
/**
 * The page-open refresh's budget (WP30): the multi-listing requests, the per-listing fetches its
 * fallbacks need, and the FX request start only while more than `BUDGET_RESERVE_MS` is left. Twenty
 * listings make one request, so a portfolio's top-up normally takes a second or two; the budget
 * bounds a day when many listings fall back to the per-listing fetch (the rest stay due).
 */
export const OPEN_REFRESH_BUDGET_MS = 20_000;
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

/** A signed-in user's request bounds its market-data transactions (`REQUEST_TRANSACTION_OPTIONS`); the cron does not. */
const IN_REQUEST = { transactions: REQUEST_TRANSACTION_OPTIONS } as const;

function outcome(report: MarketDataRefreshReport): MarketDataRunResult {
  return { status: report.budgetExhausted || report.rateLimited ? "PARTIAL" : "COMPLETE", report };
}

/** Clears retained response bodies past the retention window. Idempotent; no network. */
export async function runMarketDataPrune(deps: Pick<MarketDataJobDeps, "prisma" | "now">): Promise<{ cleared: number }> {
  return pruneMarketDataFetches(deps.prisma, deps.now?.() ?? new Date());
}

/**
 * The scheduled refresh behind the cron route: prune, then fill FX and fetch due listings
 * under `budgetMs`. It touches shared reference data only: it resolves no symbols (that needs
 * a user's trades and runs in that user's request) and reads no user's rows. Safe to call
 * repeatedly: FX fetches only missing days, and listings fetched within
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
 * The in-request backfill for one signed-in user, after an import commit and from the prepare
 * route: when the user's ledger (`facts`, loaded through the ledger loader) references an
 * instrument with no market link, or one whose weekly retry is due, resolve those links
 * against the user's trades and backfill listings that still need their history, within a
 * small budget. A later call continues; the cron keeps resolved listings fresh. Without such
 * an instrument it makes no request at all.
 */
export async function backfillNewInstruments(
  deps: MarketDataJobDeps,
  facts: Map<string, InstrumentFacts>,
  options: { budgetMs?: number } = {}
): Promise<MarketDataRunResult> {
  const now = deps.now?.() ?? new Date();
  const budget = timeBudget(options.budgetMs ?? POST_IMPORT_BUDGET_MS, { reserveMs: BUDGET_RESERVE_MS, now: deps.clock });
  const providers = interactiveProviders(deps);
  if (!providers) return { status: "DISABLED" };
  if ((await pendingInstruments(deps.prisma, facts, now)) === 0) return { status: "NOTHING_TO_DO" };
  const report = await refreshMarketData({ prisma: deps.prisma, providers, now, budget, newOnly: true, resolveFor: facts, ...IN_REQUEST });
  return outcome(report);
}

export type OpenRefreshResult =
  | { status: "DISABLED" }
  /** COMPLETE: every listing in scope was looked at. PARTIAL: a budget or a rate limit stopped it. */
  | { status: "COMPLETE" | "PARTIAL"; report: TopUpReport };

/**
 * The page-open price refresh for one signed-in user (WP30), and the refresh control's (WP31): tops
 * up the shared listings the user's valuation prices from (`marketSymbolIds`, from `openRefreshScope`
 * in the user's request), stores their quotes and the live rates of every needed currency, and fills
 * FX, within `budgetMs` and a request's transaction limits (`top-up.ts`). `trigger` picks the gap
 * (`live-gaps.ts`: 5 minutes on open, 1 minute on a press of refresh). Only tickers, currency pairs, a
 * fixed range, and FX date ranges leave the host. Rebuilding the valuation is the caller's next step.
 */
export async function refreshOnOpen(
  deps: MarketDataJobDeps,
  marketSymbolIds: readonly string[],
  options: { budgetMs?: number; trigger?: RefreshTrigger } = {}
): Promise<OpenRefreshResult> {
  const now = deps.now?.() ?? new Date();
  const providers = interactiveProviders(deps);
  if (!providers) return { status: "DISABLED" };
  const budget = timeBudget(options.budgetMs ?? OPEN_REFRESH_BUDGET_MS, { reserveMs: BUDGET_RESERVE_MS, now: deps.clock });
  const report = await topUpListings({ prisma: deps.prisma, providers, now, marketSymbolIds, budget, trigger: options.trigger ?? "open", ...IN_REQUEST });
  return { status: report.rateLimited || report.budgetExhausted ? "PARTIAL" : "COMPLETE", report };
}

/**
 * Whether some of these instruments have no link or a link that is due (`linkIsDue`), from the
 * instrument ids alone: a cheap first look before `pendingInstruments`, which needs the user's
 * instrument facts (the whole ledger decrypted). It leaves out only the one alias re-check
 * `dueForResolution` adds, which the next import or prepare step makes.
 */
export async function mayHavePendingInstruments(prisma: PrismaClient, instrumentIds: readonly string[], now: Date): Promise<boolean> {
  if (instrumentIds.length === 0) return false;
  const links = await prisma.instrumentMarketLink.findMany({ where: { instrumentId: { in: [...instrumentIds] } }, select: { instrumentId: true, status: true, nextAttemptAt: true } });
  if (links.length < new Set(instrumentIds).size) return true;
  return links.some((link) => linkIsDue(link, now));
}

/** How many of the user's instruments have no link, or a link that is due (`dueForResolution`, the resolver's own rule). */
export async function pendingInstruments(prisma: PrismaClient, facts: Map<string, InstrumentFacts>, now: Date): Promise<number> {
  const ids = [...facts.keys()];
  if (ids.length === 0) return 0;
  const links = await prisma.instrumentMarketLink.findMany({
    where: { instrumentId: { in: ids } },
    select: { instrumentId: true, status: true, nextAttemptAt: true, revision: true }
  });
  const byId = new Map(links.map((link) => [link.instrumentId, link]));
  return ids.filter((id) => dueForResolution(byId.get(id), facts.get(id)!, now)).length;
}

export type PrepareProgress = {
  /** WORKING: call again. DONE: nothing left to fetch now. DISABLED: market data is off. */
  status: "WORKING" | "DONE" | "DISABLED";
  /** The user's instruments still without a link (or with a retry due). */
  instrumentsPending: number;
  /** Listings whose history does not yet reach back far enough. */
  listingsPending: number;
  /** FX rates still need a fill (`fxFillPending`). */
  fxPending: boolean;
  run: MarketDataRunSummary | null;
};

/**
 * One short step of preparing market data for a signed-in user's newly imported portfolio,
 * for `POST /api/market-data/prepare`: resolve the user's pending instruments against the
 * user's trades (with the FX fill), else backfill listings that still need their history (with
 * FX only when rates still need a fill, so repeated calls make no needless request), else fill
 * FX alone, within `budgetMs`. Returns what is left; the client calls again until DONE. A listing
 * that keeps failing backs off and stops counting, and an FX request that fails or is rate
 * limited ends the loop (the scheduled run fills it later), so the loop ends.
 */
export async function prepareMarketData(
  deps: MarketDataJobDeps,
  facts: Map<string, InstrumentFacts>,
  options: { budgetMs?: number } = {}
): Promise<PrepareProgress> {
  const now = deps.now?.() ?? new Date();
  const providers = interactiveProviders(deps);
  if (!providers) return { status: "DISABLED", instrumentsPending: 0, listingsPending: 0, fxPending: false, run: null };
  const budget = timeBudget(options.budgetMs ?? PREPARE_BUDGET_MS, { reserveMs: BUDGET_RESERVE_MS, now: deps.clock });
  let run: MarketDataRunResult | null = null;
  if ((await pendingInstruments(deps.prisma, facts, now)) > 0) {
    run = outcome(await refreshMarketData({ prisma: deps.prisma, providers, now, budget, newOnly: true, resolveFor: facts, ...IN_REQUEST }));
  } else if ((await countListingsNeedingHistory(deps.prisma, now)) > 0) {
    run = outcome(await refreshMarketData({ prisma: deps.prisma, providers, now, budget, newOnly: true, fx: await fxFillPending(deps.prisma, now), ...IN_REQUEST }));
  } else if (await fxFillPending(deps.prisma, now)) {
    run = outcome(await refreshMarketData({ prisma: deps.prisma, providers, now, budget, listings: false, ...IN_REQUEST }));
  }
  const after = deps.now?.() ?? new Date();
  const instrumentsPending = await pendingInstruments(deps.prisma, facts, after);
  const listingsPending = await countListingsNeedingHistory(deps.prisma, after);
  const fxPending = await fxFillPending(deps.prisma, after);
  const report = run && "report" in run ? run.report : null;
  // A rate limit, or an FX fill this call made that failed or came back incomplete, ends the loop.
  const fxStalled = fxPending && report?.fx != null && (report.fx.error !== null || report.fx.incomplete);
  const stalled = (run?.status === "PARTIAL" && report?.rateLimited === true) || fxStalled;
  return {
    status: (instrumentsPending > 0 || listingsPending > 0 || fxPending) && !stalled ? "WORKING" : "DONE",
    instrumentsPending,
    listingsPending,
    fxPending,
    run: run ? summarizeRun(run) : null
  };
}
