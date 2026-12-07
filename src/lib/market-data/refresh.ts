/**
 * One market-data refresh (TECH_PLAN 2.5 and 2.7): resolve due links (only for the facts of a
 * signed-in user's request), fill FX gaps, then fetch each due listing. Incremental fetches
 * re-read the last 10 days; a revised overlap or a newly reported past split triggers a full
 * refetch in the same run.
 *
 * The plan comes from shared data only: each usable link's `neededFrom`, each listing's
 * `ListingNeed` (a listing some user's own choice needs, WP28: planned like a listing with a
 * usable link), the listings' staleness, and the benchmarks (which cover from the earliest need).
 * Nothing here reads a user's rows, so the cron route can run it without any user's key.
 *
 * A listing currency an earlier build inferred from one user's trades is cleared at the start of
 * every run (`clearTradeInferredCurrency`).
 *
 * Request-scoped callers pass a time budget (`budget.ts`): the run then stops before the next
 * instrument, FX pass, or listing once the budget is spent and reports what it deferred.
 * Listings are fetched benchmarks first, then stalest first, so repeated budgeted runs work
 * through the whole set instead of refetching its head.
 */
import { MarketDataFetchOutcome, MarketLinkStatus, MarketSymbolStatus, Prisma, type MarketSymbol, type PrismaClient } from "@prisma/client";
import { addDays, fromDbDate, todayIn } from "@/lib/analytics/dates";
import type { InstrumentFacts } from "@/lib/market-data/facts";
import { earlierNeed, earliestNeededFrom } from "@/lib/market-data/needs";
import type { LocalDate } from "@/lib/analytics/types";
import { hasTimeFor, type TimeBudget } from "@/lib/market-data/budget";
import { BACKFILL_LEAD_DAYS, refreshFx, type FxRefreshReport } from "@/lib/market-data/fx";
import { RateLimitedAbort } from "@/lib/market-data/http";
import type { MarketDataProviders } from "@/lib/market-data/providers/types";
import { resolveInstrumentLinks, type LinkResolutionReport } from "@/lib/market-data/resolution";
import {
  YAHOO,
  clearTradeInferredCurrency,
  fetchOutcome,
  incrementalFrom,
  lastFullFetchFrom,
  loadStoredCloses,
  lockForPublication,
  markListingFailure,
  overlapMismatches,
  processDailyBars,
  recordFetch,
  requestKey,
  TRANSACTION_OPTIONS,
  type TransactionLimits,
  readListingVersion,
  writeListingFetch
} from "@/lib/market-data/store";

export type MarketDataRefreshReport = {
  linksResolved: number;
  linksUnresolved: number;
  listingsFetched: number;
  rowsWritten: number;
  fullRefetches: string[];
  rateLimited: boolean;
  changedMarketSymbolIds: string[];
  /** Additions over TECH_PLAN section 9, for logs and the CLI. */
  resolution: Omit<LinkResolutionReport, "results"> | null;
  fx: FxRefreshReport | null;
  failures: Array<{ symbol: string; outcome: string; message: string }>;
  listingsSkipped: number;
  /** The time budget ran out before every due unit started; the rest stays due. */
  budgetExhausted: boolean;
  /** Due listings not fetched because the budget ran out (or a rate limit stopped the run). */
  listingsDeferred: number;
  /** Listings whose answer was discarded because another writer published since its request started (they stay due). */
  superseded: string[];
};

const USABLE_LINKS: MarketLinkStatus[] = [MarketLinkStatus.RESOLVED, MarketLinkStatus.RESOLVED_UNVERIFIED, MarketLinkStatus.MANUAL];

type ListingPlan = {
  listing: MarketSymbol;
  desiredFrom: LocalDate;
  full: boolean;
  important: boolean;
};

/** Listings due for a fetch, benchmarks first, then the stalest. */
async function planListings(
  prisma: PrismaClient,
  now: Date,
  options: { full: boolean; symbols: string[] | null; newOnly: boolean; skipFetchedWithinMs: number | null; ids?: string[] | null }
): Promise<{ plans: ListingPlan[]; skipped: number }> {
  const listings = await prisma.marketSymbol.findMany({
    where: { provider: YAHOO, ...(options.ids ? { id: { in: options.ids } } : {}) },
    include: {
      links: {
        where: { status: { in: USABLE_LINKS } },
        select: { instrumentId: true, neededFrom: true, instrument: { select: { marketNeed: { select: { neededFrom: true } } } } }
      },
      benchmarks: { select: { id: true } },
      listingNeed: { select: { neededFrom: true } }
    },
    orderBy: { symbol: "asc" }
  });
  const earliestNeed = await earliestNeededFrom(prisma);
  const wanted = options.symbols ? new Set(options.symbols.map((symbol) => symbol.toUpperCase())) : null;

  const plans: ListingPlan[] = [];
  let skipped = 0;
  for (const listing of listings) {
    const isBenchmark = listing.benchmarks.length > 0;
    // A listing some user chose (`ListingNeed`) is kept fresh like one with a usable link.
    if (!isBenchmark && listing.links.length === 0 && !listing.listingNeed) continue;
    if (wanted && !wanted.has(listing.symbol.toUpperCase())) continue;
    if (listing.status === MarketSymbolStatus.DISABLED) {
      skipped += 1;
      continue;
    }
    // Each linked instrument's need: the earlier of its link's and the one imports recorded for it.
    const starts = listing.links.map((link) => earlierNeed(link.neededFrom, link.instrument.marketNeed?.neededFrom)).filter((value): value is Date => !!value);
    if (listing.listingNeed) starts.push(listing.listingNeed.neededFrom);
    if (isBenchmark && earliestNeed) starts.push(earliestNeed);
    if (starts.length === 0) {
      skipped += 1;
      continue;
    }
    const earliest = new Date(Math.min(...starts.map((value) => value.getTime())));
    const desiredFrom = addDays(todayIn("UTC", earliest), -BACKFILL_LEAD_DAYS);
    const explicit = options.full || wanted !== null || !!options.ids;
    const backingOff =
      (listing.status === MarketSymbolStatus.NOT_FOUND || listing.status === MarketSymbolStatus.FAILING) &&
      listing.nextAttemptAt !== null &&
      listing.nextAttemptAt > now;
    if (!explicit && backingOff) {
      skipped += 1;
      continue;
    }
    const fullFrom = listing.historyTo === null ? null : await lastFullFetchFrom(prisma, listing.id);
    const backfilled = fullFrom !== null && fullFrom <= desiredFrom;
    // Resolution in this run already stored this listing's full history.
    if (backfilled && listing.lastSuccessAt !== null && listing.lastSuccessAt.getTime() >= now.getTime()) {
      skipped += 1;
      continue;
    }
    const full = options.full || !backfilled;
    if (options.newOnly && !full && !explicit) {
      skipped += 1;
      continue;
    }
    // A repeated scheduled run leaves listings it already brought up to date alone.
    if (
      !full &&
      !explicit &&
      options.skipFetchedWithinMs !== null &&
      listing.lastFetchedAt !== null &&
      listing.lastFetchedAt.getTime() > now.getTime() - options.skipFetchedWithinMs
    ) {
      skipped += 1;
      continue;
    }
    plans.push({ listing, desiredFrom, full, important: isBenchmark });
  }
  plans.sort(
    (a, b) =>
      Number(b.important) - Number(a.important) ||
      (a.listing.lastFetchedAt?.getTime() ?? 0) - (b.listing.lastFetchedAt?.getTime() ?? 0) ||
      a.listing.symbol.localeCompare(b.listing.symbol)
  );
  return { plans, skipped };
}

/** Listings whose stored history does not yet reach back to their need (what a backfill fetches). */
export async function countListingsNeedingHistory(prisma: PrismaClient, now: Date): Promise<number> {
  const { plans } = await planListings(prisma, now, { full: false, symbols: null, newOnly: true, skipFetchedWithinMs: null });
  return plans.length;
}

type RunState = {
  prisma: PrismaClient;
  providers: MarketDataProviders;
  now: Date;
  report: MarketDataRefreshReport;
  changed: Set<string>;
  transactions: TransactionLimits;
  /** Checked immediately before each chart request (`fetchListingsNow` only). */
  budget?: TimeBudget;
};

/** A budgeted per-listing fetch found its budget spent just before its request. */
class BudgetSpentBeforeRequest extends Error {}

async function fetchListing(state: RunState, plan: ListingPlan, fullReason: Prisma.InputJsonValue | null = null): Promise<void> {
  const { prisma, providers, now, report } = state;
  const listing = plan.listing;
  const to = todayIn("UTC", now);
  const full = plan.full || listing.historyTo === null;
  const range = { from: full ? plan.desiredFrom : incrementalFrom(listing.historyTo!), to: to };
  if (range.from > range.to) range.from = range.to;
  // Read before the request: the write publishes only over this version (`lockForPublication`).
  const version = await readListingVersion(prisma, { id: listing.id });
  // A budgeted caller's check sits immediately before the request, after every query (the full
  // refetch after a revised overlap is checked too, so at most one request follows a last check).
  if (state.budget && !hasTimeFor(state.budget)) throw new BudgetSpentBeforeRequest();
  const result = await providers.prices.fetchDaily(listing.symbol, range);
  report.listingsFetched += 1;
  const key = requestKey(listing.symbol, range);

  if (result.kind !== "ok") {
    const outcome = fetchOutcome(result, result.raw);
    const message = result.kind === "not_found" ? "Provider reports no data for this symbol" : result.message;
    report.failures.push({ symbol: listing.symbol, outcome, message: message.slice(0, 300) });
    if (result.kind === "error" && result.rateLimited) {
      await prisma.$transaction((tx) => recordFetch(tx, { provider: "yahoo", marketSymbolId: listing.id, requestKey: key, raw: result.raw, outcome, errorMessage: message }), state.transactions);
      throw new RateLimitedAbort("yahoo");
    }
    await prisma.$transaction(async (tx) => {
      await recordFetch(tx, { provider: "yahoo", marketSymbolId: listing.id, requestKey: key, raw: result.raw, outcome, isFullHistory: full, errorMessage: message.slice(0, 500) });
      await markListingFailure(tx, listing, result.kind === "not_found" ? { kind: "not_found" } : { kind: "error", message }, now);
    }, state.transactions);
    return;
  }

  const processed = processDailyBars(result);
  if (!full) {
    const historyTo = fromDbDate(listing.historyTo!);
    const stored = await loadStoredCloses(prisma, listing.id, range.from, historyTo);
    const mismatches = overlapMismatches(processed.closes.filter((row) => row.date <= historyTo), stored);
    const storedSplits = new Set((await prisma.marketSplit.findMany({ where: { marketSymbolId: listing.id }, select: { exDate: true } })).map((row) => fromDbDate(row.exDate)));
    const newPastSplits = processed.splits.filter((split) => split.exDate <= historyTo && !storedSplits.has(split.exDate));
    if (mismatches.length > 0 || newPastSplits.length > 0) {
      const reason = {
        overlapMismatches: mismatches.slice(0, 20),
        overlapMismatchCount: mismatches.length,
        newPastSplits,
        incrementalRange: range
      };
      // In a transaction under the caller's limits: the audit row references the listing, so its
      // insert waits while another writer holds the listing's row lock.
      await prisma.$transaction(
        (tx) =>
          recordFetch(tx, {
            provider: "yahoo",
            marketSymbolId: listing.id,
            requestKey: key,
            raw: result.raw,
            outcome: MarketDataFetchOutcome.OK,
            report: { range, action: "history revised; full refetch", ...reason } as Prisma.InputJsonValue
          }),
        state.transactions
      );
      report.fullRefetches.push(listing.symbol);
      await fetchListing(state, { ...plan, full: true }, reason as Prisma.InputJsonValue);
      return;
    }
  }

  await prisma.$transaction(async (tx) => {
    // The publication lock comes before the audit row, which references the listing (see `lockForPublication`).
    const publishable = await lockForPublication(tx, listing.id, version);
    const fetch = await recordFetch(tx, {
      provider: "yahoo",
      marketSymbolId: listing.id,
      requestKey: key,
      raw: result.raw,
      outcome: MarketDataFetchOutcome.OK,
      // A superseded answer is no coverage: `lastFullFetchFrom` and the planner must not count it.
      isFullHistory: full && publishable
    });
    const written = publishable ? await writeListingFetch(tx, { listing, result, processed, range, fetchId: fetch.id, now, isFullHistory: full, version }) : null;
    if (!written || written.superseded) {
      // Another writer published this listing's closes after this request started: this answer
      // may be the older one. Nothing is written and the listing stays due (its fetch time is not
      // set, and a full fetch is recorded as not full-history, so a backfill stays pending).
      report.superseded.push(listing.symbol);
      await tx.marketDataFetch.update({
        where: { id: fetch.id },
        data: { rowsWritten: 0, isFullHistory: false, report: { range, requestedFullHistory: full, superseded: true, action: "superseded: another writer published since this request started" } }
      });
      return;
    }
    const rows = written.inserted + written.changed + written.splitsInserted + written.splitsChanged;
    report.rowsWritten += rows;
    if (written.listingChanged) state.changed.add(listing.id);
    await tx.marketDataFetch.update({
      where: { id: fetch.id },
      data: {
        rowsWritten: rows,
        report: {
          range,
          bars: processed.closes.length,
          inserted: written.inserted,
          changed: written.changed,
          splits: processed.splits.length,
          splitsInserted: written.splitsInserted,
          splitsChanged: written.splitsChanged,
          splitsMissingFromProvider: written.splitsMissingFromProvider,
          droppedGlitches: processed.dropped,
          ...(processed.unstorable.length ? { unstorableCloses: processed.unstorable } : {}),
          skipped: result.skipped ?? null,
          currencyChange: written.currencyChange,
          fullRefetchReason: fullReason
        } as Prisma.InputJsonValue
      }
    });
  }, state.transactions);
}

/** What `fetchListingsNow` did: the per-listing fetches a page-open top-up fell back to (WP30). */
export type ListingFetchRun = {
  listingsFetched: number;
  rowsWritten: number;
  fullRefetches: string[];
  failures: MarketDataRefreshReport["failures"];
  changedMarketSymbolIds: string[];
  rateLimited: boolean;
  budgetExhausted: boolean;
  /** Listings planned but not fetched (the budget ran out or a rate limit stopped the run). */
  deferredIds: string[];
  /** Listings whose answer another writer's publication superseded (they stay due). */
  superseded: string[];
};

/**
 * Fetches the named listings one by one exactly as a refresh does (`fetchListing`: an incremental
 * fetch with its overlap and split checks, a full refetch when history was revised, the full
 * history when a listing is not backfilled yet), within `budget`. A listing that no usable link,
 * benchmark, or listing need names, or that is disabled, is not fetched. Nothing else runs: no
 * resolution, no FX, and no currency clearing.
 */
export async function fetchListingsNow(p: {
  prisma: PrismaClient;
  providers: MarketDataProviders;
  now: Date;
  ids: string[];
  budget?: TimeBudget;
  transactions?: TransactionLimits;
}): Promise<ListingFetchRun> {
  const report: MarketDataRefreshReport = {
    linksResolved: 0,
    linksUnresolved: 0,
    listingsFetched: 0,
    rowsWritten: 0,
    fullRefetches: [],
    rateLimited: false,
    changedMarketSymbolIds: [],
    resolution: null,
    fx: null,
    failures: [],
    listingsSkipped: 0,
    budgetExhausted: false,
    listingsDeferred: 0,
    superseded: []
  };
  const run: ListingFetchRun = { listingsFetched: 0, rowsWritten: 0, fullRefetches: [], failures: [], changedMarketSymbolIds: [], rateLimited: false, budgetExhausted: false, deferredIds: [], superseded: [] };
  if (p.ids.length === 0) return run;
  const state: RunState = { prisma: p.prisma, providers: p.providers, now: p.now, report, changed: new Set(), transactions: p.transactions ?? TRANSACTION_OPTIONS, budget: p.budget };
  const { plans } = await planListings(p.prisma, p.now, { full: false, symbols: null, newOnly: false, skipFetchedWithinMs: null, ids: p.ids });
  for (const [index, plan] of plans.entries()) {
    if (!hasTimeFor(p.budget)) {
      run.budgetExhausted = true;
      run.deferredIds = plans.slice(index).map((entry) => entry.listing.id);
      break;
    }
    try {
      await fetchListing(state, plan);
    } catch (error) {
      if (error instanceof RateLimitedAbort) {
        run.rateLimited = true;
        run.deferredIds = plans.slice(index + 1).map((entry) => entry.listing.id);
        break;
      }
      if (error instanceof BudgetSpentBeforeRequest) {
        // This listing's request did not start (or its full refetch did not): it stays due.
        run.budgetExhausted = true;
        run.deferredIds = plans.slice(index).map((entry) => entry.listing.id);
        break;
      }
      throw error;
    }
  }
  return {
    ...run,
    listingsFetched: report.listingsFetched,
    rowsWritten: report.rowsWritten,
    fullRefetches: report.fullRefetches,
    failures: report.failures,
    superseded: report.superseded,
    changedMarketSymbolIds: [...state.changed].sort()
  };
}

export async function refreshMarketData(p: {
  prisma: PrismaClient;
  providers: MarketDataProviders;
  now: Date;
  full?: boolean;
  symbols?: string[];
  /**
   * The signed-in user's instrument facts: resolve their due links first, cross-checked
   * against that user's trades. Without facts nothing is resolved (the cron path).
   */
  resolveFor?: Map<string, InstrumentFacts>;
  fx?: boolean;
  /** False: fetch no listing (prepare's FX-only step). */
  listings?: boolean;
  /** Only listings that still need a backfill (the post-import new-instruments refresh). */
  newOnly?: boolean;
  /** Stop starting new work once this budget is spent (request-scoped callers). */
  budget?: TimeBudget;
  /** Skip incremental fetches of listings fetched within this window (the repeatable cron). */
  skipFetchedWithinMs?: number;
  /**
   * The limits of every transaction the run makes: `REQUEST_TRANSACTION_OPTIONS` inside a user's
   * request; otherwise the command line's and the cron's (`TRANSACTION_OPTIONS`).
   */
  transactions?: TransactionLimits;
}): Promise<MarketDataRefreshReport> {
  const { prisma, providers, now } = p;
  const transactions = p.transactions ?? TRANSACTION_OPTIONS;
  const report: MarketDataRefreshReport = {
    linksResolved: 0,
    linksUnresolved: 0,
    listingsFetched: 0,
    rowsWritten: 0,
    fullRefetches: [],
    rateLimited: false,
    changedMarketSymbolIds: [],
    resolution: null,
    fx: null,
    failures: [],
    listingsSkipped: 0,
    budgetExhausted: false,
    listingsDeferred: 0,
    superseded: []
  };
  // A currency an earlier build inferred from one user's trades is no currency: every such listing
  // loses it before anything else runs, fetched in this run or not (`clearTradeInferredCurrency`;
  // its closes stay).
  const cleared: string[] = [];
  for (const { id } of await prisma.marketSymbol.findMany({ where: { currencyInferred: true }, select: { id: true } })) {
    if (await clearTradeInferredCurrency(prisma, now, id)) cleared.push(id);
  }
  let resolution: LinkResolutionReport | null = null;
  if (p.resolveFor) {
    resolution = await resolveInstrumentLinks({ prisma, providers, now, facts: p.resolveFor, budget: p.budget, transactions });
    const { results, ...summary } = resolution;
    report.resolution = summary;
    // Decisions published to links, not what a resolver found and then could not publish.
    const published = results.filter((result) => result.written);
    report.linksResolved = published.filter((result) => result.status === MarketLinkStatus.RESOLVED || result.status === MarketLinkStatus.RESOLVED_UNVERIFIED).length;
    report.linksUnresolved = published.length - report.linksResolved;
    report.rateLimited = resolution.rateLimited;
    report.budgetExhausted = resolution.budgetExhausted;
  }

  if (p.fx !== false) {
    if (hasTimeFor(p.budget)) report.fx = await refreshFx(prisma, providers.fx, now, transactions);
    else report.budgetExhausted = true;
  }

  const state: RunState = { prisma, providers, now, report, changed: new Set([...cleared, ...(resolution?.changedMarketSymbolIds ?? [])]), transactions };
  if (!report.rateLimited && p.listings !== false) {
    const { plans, skipped } = await planListings(prisma, now, {
      full: p.full === true,
      symbols: p.symbols?.length ? p.symbols : null,
      newOnly: p.newOnly === true,
      skipFetchedWithinMs: p.skipFetchedWithinMs ?? null
    });
    report.listingsSkipped = skipped;
    for (const [index, plan] of plans.entries()) {
      if (!hasTimeFor(p.budget)) {
        report.budgetExhausted = true;
        report.listingsDeferred = plans.length - index;
        break;
      }
      try {
        await fetchListing(state, plan);
      } catch (error) {
        if (error instanceof RateLimitedAbort) {
          report.rateLimited = true;
          report.listingsDeferred = plans.length - index - 1;
          break;
        }
        throw error;
      }
    }
  }

  report.changedMarketSymbolIds = [...state.changed].sort();
  return report;
}
