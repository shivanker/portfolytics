/**
 * One market-data refresh (TECH_PLAN 2.5 and 2.7): resolve due links, fill FX gaps, then fetch
 * each due listing. Incremental fetches re-read the last 10 days; a revised overlap or a newly
 * reported past split triggers a full refetch in the same run.
 *
 * Request-scoped callers pass a time budget (`budget.ts`): the run then stops before the next
 * instrument, FX pass, or listing once the budget is spent and reports what it deferred.
 * Listings are fetched most important first (benchmarks and held listings), then stalest
 * first, so repeated budgeted runs work through the whole set instead of refetching its head.
 */
import { MarketDataFetchOutcome, MarketLinkStatus, MarketSymbolStatus, Prisma, type MarketSymbol, type PrismaClient } from "@prisma/client";
import { addDays, fromDbDate, todayIn } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import { hasTimeFor, type TimeBudget } from "@/lib/market-data/budget";
import { BACKFILL_LEAD_DAYS, refreshFx, type FxRefreshReport } from "@/lib/market-data/fx";
import { RateLimitedAbort } from "@/lib/market-data/http";
import { heldInstrumentIds, usersOfInstruments } from "@/lib/market-data/ledger-facts";
import type { MarketDataProviders } from "@/lib/market-data/providers/types";
import { resolveInstrumentLinks, type LinkResolutionReport } from "@/lib/market-data/resolution";
import {
  YAHOO,
  fetchOutcome,
  incrementalFrom,
  lastFullFetchFrom,
  loadStoredCloses,
  markListingFailure,
  overlapMismatches,
  processDailyBars,
  recordFetch,
  requestKey,
  TRANSACTION_OPTIONS,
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
  affectedUserIds: string[];
  /** Additions over TECH_PLAN section 9, for logs and the CLI. */
  resolution: Omit<LinkResolutionReport, "results"> | null;
  fx: FxRefreshReport | null;
  failures: Array<{ symbol: string; outcome: string; message: string }>;
  listingsSkipped: number;
  /** The time budget ran out before every due unit started; the rest stays due. */
  budgetExhausted: boolean;
  /** Due listings not fetched because the budget ran out (or a rate limit stopped the run). */
  listingsDeferred: number;
};

const USABLE_LINKS: MarketLinkStatus[] = [MarketLinkStatus.RESOLVED, MarketLinkStatus.RESOLVED_UNVERIFIED, MarketLinkStatus.MANUAL];
/** A listing nobody holds is re-checked this often. */
export const UNHELD_RECHECK_DAYS = 30;

type ListingPlan = {
  listing: MarketSymbol;
  desiredFrom: LocalDate;
  full: boolean;
  important: boolean;
};

/** Listings due for a fetch, most important first (benchmarks and held listings). */
async function planListings(
  prisma: PrismaClient,
  held: Set<string>,
  now: Date,
  options: { full: boolean; symbols: string[] | null; newOnly: boolean; skipFetchedWithinMs: number | null }
): Promise<{ plans: ListingPlan[]; skipped: number }> {
  const listings = await prisma.marketSymbol.findMany({
    where: { provider: YAHOO },
    include: {
      links: { where: { status: { in: USABLE_LINKS } }, select: { instrumentId: true } },
      benchmarks: { select: { id: true } }
    },
    orderBy: { symbol: "asc" }
  });
  const linkedIds = [...new Set(listings.flatMap((listing) => listing.links.map((link) => link.instrumentId)))];
  const spans = linkedIds.length
    ? await prisma.transaction.groupBy({ by: ["instrumentId"], where: { instrumentId: { in: linkedIds } }, _min: { tradeDate: true } })
    : [];
  const firstByInstrument = new Map(spans.map((row) => [row.instrumentId, row._min.tradeDate]));
  const earliestAny = (await prisma.transaction.aggregate({ _min: { tradeDate: true } }))._min.tradeDate;
  const wanted = options.symbols ? new Set(options.symbols.map((symbol) => symbol.toUpperCase())) : null;

  const plans: ListingPlan[] = [];
  let skipped = 0;
  for (const listing of listings) {
    const isBenchmark = listing.benchmarks.length > 0;
    const linked = listing.links.map((link) => link.instrumentId);
    if (!isBenchmark && linked.length === 0) continue;
    if (wanted && !wanted.has(listing.symbol.toUpperCase())) continue;
    if (listing.status === MarketSymbolStatus.DISABLED) {
      skipped += 1;
      continue;
    }
    const starts = linked.map((id) => firstByInstrument.get(id)).filter((value): value is Date => !!value);
    if (isBenchmark && earliestAny) starts.push(earliestAny);
    if (starts.length === 0) {
      skipped += 1;
      continue;
    }
    const earliest = new Date(Math.min(...starts.map((value) => value.getTime())));
    const desiredFrom = addDays(todayIn("UTC", earliest), -BACKFILL_LEAD_DAYS);
    const explicit = options.full || wanted !== null;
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
    const heldNow = linked.some((id) => held.has(id));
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
    if (!full && !explicit && !isBenchmark && !heldNow) {
      const recent = listing.lastFetchedAt && listing.lastFetchedAt.getTime() > now.getTime() - UNHELD_RECHECK_DAYS * 86_400_000;
      if (recent) {
        skipped += 1;
        continue;
      }
    }
    plans.push({ listing, desiredFrom, full, important: isBenchmark || heldNow });
  }
  plans.sort(
    (a, b) =>
      Number(b.important) - Number(a.important) ||
      (a.listing.lastFetchedAt?.getTime() ?? 0) - (b.listing.lastFetchedAt?.getTime() ?? 0) ||
      a.listing.symbol.localeCompare(b.listing.symbol)
  );
  return { plans, skipped };
}

type RunState = {
  prisma: PrismaClient;
  providers: MarketDataProviders;
  now: Date;
  report: MarketDataRefreshReport;
  changed: Set<string>;
};

async function fetchListing(state: RunState, plan: ListingPlan, fullReason: Prisma.InputJsonValue | null = null): Promise<void> {
  const { prisma, providers, now, report } = state;
  const listing = plan.listing;
  const to = todayIn("UTC", now);
  const full = plan.full || listing.historyTo === null;
  const range = { from: full ? plan.desiredFrom : incrementalFrom(listing.historyTo!), to: to };
  if (range.from > range.to) range.from = range.to;
  const result = await providers.prices.fetchDaily(listing.symbol, range);
  report.listingsFetched += 1;
  const key = requestKey(listing.symbol, range);

  if (result.kind !== "ok") {
    const outcome = fetchOutcome(result, result.raw);
    const message = result.kind === "not_found" ? "Provider reports no data for this symbol" : result.message;
    report.failures.push({ symbol: listing.symbol, outcome, message: message.slice(0, 300) });
    if (result.kind === "error" && result.rateLimited) {
      await recordFetch(prisma, { provider: "yahoo", marketSymbolId: listing.id, requestKey: key, raw: result.raw, outcome, errorMessage: message });
      throw new RateLimitedAbort("yahoo");
    }
    await prisma.$transaction(async (tx) => {
      await recordFetch(tx, { provider: "yahoo", marketSymbolId: listing.id, requestKey: key, raw: result.raw, outcome, isFullHistory: full, errorMessage: message.slice(0, 500) });
      await markListingFailure(tx, listing, result.kind === "not_found" ? { kind: "not_found" } : { kind: "error", message }, now);
    }, TRANSACTION_OPTIONS);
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
      await recordFetch(prisma, {
        provider: "yahoo",
        marketSymbolId: listing.id,
        requestKey: key,
        raw: result.raw,
        outcome: MarketDataFetchOutcome.OK,
        report: { range, action: "history revised; full refetch", ...reason } as Prisma.InputJsonValue
      });
      report.fullRefetches.push(listing.symbol);
      await fetchListing(state, { ...plan, full: true }, reason as Prisma.InputJsonValue);
      return;
    }
  }

  await prisma.$transaction(async (tx) => {
    const fetch = await recordFetch(tx, {
      provider: "yahoo",
      marketSymbolId: listing.id,
      requestKey: key,
      raw: result.raw,
      outcome: MarketDataFetchOutcome.OK,
      isFullHistory: full
    });
    const written = await writeListingFetch(tx, { listing, result, processed, range, fetchId: fetch.id, now, isFullHistory: full });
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
          skipped: result.skipped ?? null,
          currencyChange: written.currencyChange,
          fullRefetchReason: fullReason
        } as Prisma.InputJsonValue
      }
    });
  }, TRANSACTION_OPTIONS);
}

export async function refreshMarketData(p: {
  prisma: PrismaClient;
  providers: MarketDataProviders;
  now: Date;
  full?: boolean;
  symbols?: string[];
  /** Defaults true. */
  resolve?: boolean;
  fx?: boolean;
  /** Only listings that still need a backfill (the post-import new-instruments refresh). */
  newOnly?: boolean;
  /** Stop starting new work once this budget is spent (request-scoped callers). */
  budget?: TimeBudget;
  /** Skip incremental fetches of listings fetched within this window (the repeatable cron). */
  skipFetchedWithinMs?: number;
}): Promise<MarketDataRefreshReport> {
  const { prisma, providers, now } = p;
  const report: MarketDataRefreshReport = {
    linksResolved: 0,
    linksUnresolved: 0,
    listingsFetched: 0,
    rowsWritten: 0,
    fullRefetches: [],
    rateLimited: false,
    changedMarketSymbolIds: [],
    affectedUserIds: [],
    resolution: null,
    fx: null,
    failures: [],
    listingsSkipped: 0,
    budgetExhausted: false,
    listingsDeferred: 0
  };
  const held = await heldInstrumentIds(prisma);

  let resolution: LinkResolutionReport | null = null;
  if (p.resolve !== false) {
    resolution = await resolveInstrumentLinks({ prisma, providers, now, held, budget: p.budget });
    const { results, ...summary } = resolution;
    void results;
    report.resolution = summary;
    report.linksResolved = resolution.resolved + resolution.unverified;
    report.linksUnresolved = resolution.unresolved + resolution.priceCheckFailed;
    report.rateLimited = resolution.rateLimited;
    report.budgetExhausted = resolution.budgetExhausted;
  }

  if (p.fx !== false) {
    if (hasTimeFor(p.budget)) report.fx = await refreshFx(prisma, providers.fx, now);
    else report.budgetExhausted = true;
  }

  const state: RunState = { prisma, providers, now, report, changed: new Set(resolution?.changedMarketSymbolIds ?? []) };
  if (!report.rateLimited) {
    const { plans, skipped } = await planListings(prisma, held, now, {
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
  const changedLinks = report.changedMarketSymbolIds.length
    ? await prisma.instrumentMarketLink.findMany({ where: { marketSymbolId: { in: report.changedMarketSymbolIds } }, select: { instrumentId: true } })
    : [];
  const instrumentIds = [...new Set([...changedLinks.map((link) => link.instrumentId), ...(resolution?.changedInstrumentIds ?? [])])];
  const benchmarkChanged = report.changedMarketSymbolIds.length
    ? (await prisma.benchmark.count({ where: { marketSymbolId: { in: report.changedMarketSymbolIds } } })) > 0
    : false;
  if (benchmarkChanged || report.fx?.changed) {
    report.affectedUserIds = (await prisma.user.findMany({ select: { id: true }, orderBy: { id: "asc" } })).map((user) => user.id);
  } else {
    report.affectedUserIds = await usersOfInstruments(prisma, instrumentIds);
  }
  return report;
}
