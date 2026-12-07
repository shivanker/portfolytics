/**
 * The page-open price top-up (WP30; docs/PLAN.md "WP30", docs/ARCHITECTURE.md "Price Top-Up on
 * Open"). When a signed-in user opens an analytics page, the listings that user's valuation prices
 * from get the closes of sessions that finished since their stored history, in a few multi-listing
 * requests (`fetchRecentSessions`), and the FX rates are filled. Everything read and written here is
 * shared reference data: the caller passes the listing ids, derived from the user's ledger in the
 * user's request (`openRefreshScope`), and only tickers and a fixed range leave the host.
 *
 * Stored closes come first. The fast path only appends closes for sessions after a listing's
 * newest stored close (`historyTo`); it never rewrites one. Each listing's answer is checked by
 * `decideTopUp`, and anything it cannot establish sends that listing to the full per-listing fetch
 * the cron makes (`fetchListingsNow`: splits, revised history, and currency are its business):
 *
 * - the answer does not carry the listing, or the listing's symbol is not ticker-shaped;
 * - the answer names no regular session end, so it cannot say whether a session has settled;
 * - its currency or exchange time zone differs from the stored ones;
 * - it has no bar on the stored `historyTo`, or an overlapping day that is not stored, or any
 *   overlapping close that is not exactly the stored close (a split after that day, a revision,
 *   or a different precision all show up here);
 * - a session after `historyTo` has no close, other than the one still open;
 * - a bar is dated after the session the answer's trading period names;
 * - one close is `SUSPECT_MOVE_RATIO` or more times the one before it, or that much less (a split
 *   the answer has not adjusted for yet, or the pence and pounds slip the glitch filter catches).
 *
 * A session that has not ended and settled (`SESSION_SETTLE_MS`) never has a bar: the chart's rule,
 * applied by the same parser.
 *
 * The minimum gap is kept on the shared listing row (`lastTopUpAt`): a listing is claimed with one
 * conditional update just before its request, and one fetched by anyone (a top-up, the cron, a
 * prepare step) within `TOP_UP_MIN_GAP_MS` is not claimed, so a second tab or another user holding
 * it starts no request. A listing whose exchange cannot have finished a session since its newest
 * close (it already has today's, or the last weekday's at a weekend) is not claimed at all.
 */
import { MarketDataFetchOutcome, MarketLinkStatus, MarketSymbolStatus, Prisma, type PrismaClient } from "@prisma/client";
import { fromDbDate, toDbDate, todayIn, toLocalDate } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import { D, type Decimal } from "@/lib/decimal";
import { isTickerSymbol } from "@/lib/ledger/identifiers";
import { hasTimeFor, type TimeBudget } from "@/lib/market-data/budget";
import { refreshFx, type FxRefreshReport } from "@/lib/market-data/fx";
import type { MarketDataProviders, ProviderQuote, RecentSessions } from "@/lib/market-data/providers/types";
import { fetchListingsNow, type ListingFetchRun } from "@/lib/market-data/refresh";
import { fetchOutcome, markListingChanged, recordFetch, REQUEST_TRANSACTION_OPTIONS, YAHOO, type TransactionLimits } from "@/lib/market-data/store";
import { unadjustCloses } from "@/lib/market-data/unadjust";

/** A listing is topped up at most once in this long, by anyone (a top-up, the cron, or a prepare step). */
export const TOP_UP_MIN_GAP_MS = 60 * 60 * 1_000;
/** A close this many times the one before it, or that much less, is a possible split: the full fetch decides. */
export const SUSPECT_MOVE_RATIO = D("1.2");

const USABLE_LINKS: MarketLinkStatus[] = [MarketLinkStatus.RESOLVED, MarketLinkStatus.RESOLVED_UNVERIFIED, MarketLinkStatus.MANUAL];

export type FallbackReason =
  | "not_ticker_shaped"
  | "batch_failed"
  | "not_in_answer"
  | "session_unknown"
  | "currency_differs"
  | "timezone_differs"
  | "no_overlap"
  | "overlap_gap"
  | "overlap_mismatch"
  | "missing_close"
  | "unexpected_date"
  | "suspect_move";

export type TopUpDecision =
  | { kind: "append"; closes: Array<{ date: LocalDate; close: Decimal }> }
  | { kind: "current" }
  | { kind: "fallback"; reason: FallbackReason };

/** What `decideTopUp` needs of a stored listing. */
export type TopUpListing = { historyTo: LocalDate; providerCurrencyRaw: string | null; exchangeTimezone: string | null };

/**
 * Whether one listing's recent sessions may be appended to its stored history, and which closes;
 * see the module comment for each rule. `stored` holds the listing's stored closes on the answer's
 * days up to `historyTo` (they are un-adjusted; with no split since, they equal the answer's).
 * Pure.
 */
export function decideTopUp(listing: TopUpListing, stored: ReadonlyMap<LocalDate, Decimal>, entry: RecentSessions | undefined): TopUpDecision {
  if (!entry) return { kind: "fallback", reason: "not_in_answer" };
  const { meta } = entry;
  if (!meta.regularSessionEnd) return { kind: "fallback", reason: "session_unknown" };
  if (meta.currencyRaw !== listing.providerCurrencyRaw) return { kind: "fallback", reason: "currency_differs" };
  if (meta.exchangeTimezone !== listing.exchangeTimezone) return { kind: "fallback", reason: "timezone_differs" };
  const historyTo = listing.historyTo;
  const overlap = entry.bars.filter((bar) => bar.date <= historyTo);
  if (!overlap.some((bar) => bar.date === historyTo)) return { kind: "fallback", reason: "no_overlap" };
  for (const bar of overlap) {
    const close = stored.get(bar.date);
    if (!close) return { kind: "fallback", reason: "overlap_gap" };
    if (!D(bar.adjustedClose).eq(close)) return { kind: "fallback", reason: "overlap_mismatch" };
  }
  if (entry.nullCloseDates.some((date) => date > historyTo && date !== entry.openSession)) return { kind: "fallback", reason: "missing_close" };
  const sessionDate = toLocalDate(meta.regularSessionEnd, meta.exchangeTimezone ?? "UTC");
  const added = entry.bars.filter((bar) => bar.date > historyTo);
  if (added.some((bar) => bar.date > sessionDate || bar.date === entry.openSession)) return { kind: "fallback", reason: "unexpected_date" };
  let previous = stored.get(historyTo)!;
  for (const bar of added) {
    const close = D(bar.adjustedClose);
    const ratio = close.div(previous);
    if (ratio.gte(SUSPECT_MOVE_RATIO) || ratio.lte(D(1).div(SUSPECT_MOVE_RATIO))) return { kind: "fallback", reason: "suspect_move" };
    previous = close;
  }
  if (added.length === 0) return { kind: "current" };
  // No split falls after these sessions (one would have shown on the overlap), so the closes are as traded.
  return { kind: "append", closes: unadjustCloses(added, []) };
}

/** The most recent weekday on or before `date`. */
function lastWeekday(date: LocalDate): LocalDate {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  const back = day === 0 ? 2 : day === 6 ? 1 : 0;
  return toLocalDate(new Date(Date.parse(`${date}T00:00:00Z`) - back * 86_400_000), "UTC");
}

/** Provider instrument types that trade every day of the week (Yahoo's `instrumentType`). */
const SEVEN_DAY_TYPES = new Set(["CRYPTOCURRENCY"]);

/**
 * Whether no session of the listing's exchange can have finished since its newest stored close: it
 * already holds today's close (in the exchange's time zone), or, at a weekend, the last weekday's
 * (not for a listing of a type that trades every day). Holidays are not known, so a holiday only
 * makes a request that finds nothing new.
 */
export function noSessionSince(listing: { historyTo: Date | null; exchangeTimezone: string | null; instrumentType?: string | null }, now: Date): boolean {
  if (!listing.historyTo || !listing.exchangeTimezone) return false;
  let today: LocalDate;
  try {
    today = todayIn(listing.exchangeTimezone, now);
  } catch {
    return false;
  }
  const lastSession = listing.instrumentType && SEVEN_DAY_TYPES.has(listing.instrumentType) ? today : lastWeekday(today);
  return fromDbDate(listing.historyTo) >= lastSession;
}

/**
 * The listings a user's valuation prices from, as shared listing ids: the usable shared links of the
 * instruments in the user's ledger, the stored listings of the user's own listing choices, and every
 * benchmark. The instrument ids and choices are read through the ledger loader in the user's request;
 * this reads shared tables only.
 */
export async function openRefreshScope(
  prisma: PrismaClient,
  instrumentIds: readonly string[],
  choices: ReadonlyArray<{ instrumentId: string; choice: { kind: string; provider?: string; symbol?: string } }>
): Promise<string[]> {
  const ids = new Set<string>();
  if (instrumentIds.length > 0) {
    const links = await prisma.instrumentMarketLink.findMany({
      where: { instrumentId: { in: [...instrumentIds] }, status: { in: USABLE_LINKS }, marketSymbolId: { not: null } },
      select: { marketSymbolId: true }
    });
    for (const link of links) if (link.marketSymbolId) ids.add(link.marketSymbolId);
  }
  const held = new Set(instrumentIds);
  const chosen = choices
    .filter((entry) => held.has(entry.instrumentId) && entry.choice.kind === "LISTING" && entry.choice.provider && entry.choice.symbol)
    .map((entry) => ({ provider: entry.choice.provider!, symbol: entry.choice.symbol! }));
  if (chosen.length > 0) {
    const listings = await prisma.marketSymbol.findMany({ where: { OR: chosen }, select: { id: true } });
    for (const listing of listings) ids.add(listing.id);
  }
  for (const benchmark of await prisma.benchmark.findMany({ select: { marketSymbolId: true } })) ids.add(benchmark.marketSymbolId);
  return [...ids].sort();
}

/** Counts and symbols only (shared data): safe for the fetch audit, a log line, and the CLI. */
export type TopUpReport = {
  /** Listings in scope. */
  listings: number;
  /** Not claimed: fetched within the gap, disabled, backing off, without history, or no session can have finished. */
  skipped: number;
  claimed: number;
  /** Multi-listing requests made. */
  requests: number;
  /** Listings that got at least one new close from the fast path. */
  appended: number;
  rowsWritten: number;
  /** Listings the fast path found up to date. */
  current: number;
  fallbacks: Array<{ symbol: string; reason: FallbackReason }>;
  /** The per-listing fetches the fallbacks made; null when there were none. */
  fallbackRun: ListingFetchRun | null;
  fx: FxRefreshReport | null;
  rateLimited: boolean;
  budgetExhausted: boolean;
  changedMarketSymbolIds: string[];
  /**
   * Each answer's quotes by listing id, with the answer's fetch audit row and fetch time: returned,
   * never stored here (live prices, WP31, build on them).
   */
  quotes: QuoteBatch[];
};

/** One multi-listing answer's quotes (`ProviderQuote`), never stored here. */
export type QuoteBatch = { fetchId: string; fetchedAt: Date; quotes: Map<string, ProviderQuote> };

/** A listing to top up, as read before its claim and request; `lastChangedAt` is its version (`ListingVersion`). */
type Candidate = { id: string; symbol: string; historyTo: Date; providerCurrencyRaw: string | null; exchangeTimezone: string | null; lastChangedAt: Date };

/**
 * Claims the listings for a top-up: sets `lastTopUpAt` on each that neither a top-up nor a fetch
 * touched within the gap, in one statement, and returns the ids it claimed. Two requests at the same
 * moment claim disjoint sets.
 *
 * The claim never waits for a row lock (`SKIP LOCKED`): a listing whose row another writer holds is
 * being written at this moment (a fetch's or another top-up's transaction, which may run for the
 * cron's 120 s limit), so it needs no request from this run, and waiting would let the request start
 * after the budget is spent. Skipping costs nothing a lock timeout would buy: the listing is left as
 * the other writer leaves it, as if fetched within the gap.
 */
async function claimListings(prisma: PrismaClient, ids: string[], now: Date, gapMs: number): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const cutoff = new Date(now.getTime() - gapMs);
  const rows = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    UPDATE "MarketSymbol" SET "lastTopUpAt" = ${now}
    WHERE id IN (
      SELECT id FROM "MarketSymbol"
      WHERE id = ANY(${ids}::text[])
        AND ("lastTopUpAt" IS NULL OR "lastTopUpAt" <= ${cutoff})
        AND ("lastFetchedAt" IS NULL OR "lastFetchedAt" <= ${cutoff})
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id`);
  return new Set(rows.map((row) => row.id));
}

/**
 * Gives back claims this run made but did not use (no request started for them). It never waits for
 * a row lock either: a listing another writer holds keeps its claim for the gap.
 */
async function releaseClaims(prisma: PrismaClient, ids: string[], now: Date): Promise<void> {
  if (ids.length === 0) return;
  await prisma.$executeRaw(Prisma.sql`
    UPDATE "MarketSymbol" SET "lastTopUpAt" = NULL
    WHERE id IN (SELECT id FROM "MarketSymbol" WHERE id = ANY(${ids}::text[]) AND "lastTopUpAt" = ${now} FOR UPDATE SKIP LOCKED)`);
}

/** Whether an FX request is due: no successful one was checked within the gap (any caller's). */
async function fxDue(prisma: PrismaClient, now: Date, gapMs: number): Promise<boolean> {
  const latest = await prisma.marketDataFetch.findFirst({
    where: { provider: "frankfurter", outcome: MarketDataFetchOutcome.OK },
    orderBy: { startedAt: "desc" },
    select: { report: true }
  });
  const checkedAt = (latest?.report as { checkedAt?: unknown } | null)?.checkedAt;
  if (typeof checkedAt !== "string") return true;
  const at = Date.parse(checkedAt);
  return !Number.isFinite(at) || at <= now.getTime() - gapMs || at > now.getTime();
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Tops up the given listings (see the module comment): claim, ask for each chunk's recent sessions,
 * append what `decideTopUp` accepts, fetch the rest one by one, then fill FX. Within `budget`: no
 * request starts once it is spent (it is checked after each claim and immediately before each
 * per-listing request), and a claimed listing whose request did not start is released.
 * A 429 stops the run: the listings of the refused request stay claimed for the gap (a back-off),
 * every other claim whose request did not start is released.
 */
export async function topUpListings(p: {
  prisma: PrismaClient;
  providers: MarketDataProviders;
  now: Date;
  marketSymbolIds: readonly string[];
  budget?: TimeBudget;
  transactions?: TransactionLimits;
  gapMs?: number;
  fx?: boolean;
}): Promise<TopUpReport> {
  const { prisma, providers, now } = p;
  const gapMs = p.gapMs ?? TOP_UP_MIN_GAP_MS;
  const transactions = p.transactions ?? REQUEST_TRANSACTION_OPTIONS;
  const report: TopUpReport = {
    listings: p.marketSymbolIds.length,
    skipped: 0,
    claimed: 0,
    requests: 0,
    appended: 0,
    rowsWritten: 0,
    current: 0,
    fallbacks: [],
    fallbackRun: null,
    fx: null,
    rateLimited: false,
    budgetExhausted: false,
    changedMarketSymbolIds: [],
    quotes: []
  };
  const changed = new Set<string>();
  const cutoff = now.getTime() - gapMs;
  const rows = p.marketSymbolIds.length
    ? await prisma.marketSymbol.findMany({
        where: { id: { in: [...p.marketSymbolIds] }, provider: YAHOO },
        select: { id: true, symbol: true, status: true, nextAttemptAt: true, historyTo: true, providerCurrencyRaw: true, exchangeTimezone: true, instrumentType: true, lastFetchedAt: true, lastTopUpAt: true, lastChangedAt: true },
        orderBy: { symbol: "asc" }
      })
    : [];
  const candidates: Candidate[] = [];
  for (const row of rows) {
    const backingOff = (row.status === MarketSymbolStatus.NOT_FOUND || row.status === MarketSymbolStatus.FAILING) && row.nextAttemptAt !== null && row.nextAttemptAt > now;
    const recent = (row.lastFetchedAt?.getTime() ?? 0) > cutoff || (row.lastTopUpAt?.getTime() ?? 0) > cutoff;
    // A listing without history is a backfill (the prepare step's), not a top-up.
    if (row.status === MarketSymbolStatus.DISABLED || backingOff || recent || row.historyTo === null || noSessionSince(row, now)) continue;
    candidates.push({ id: row.id, symbol: row.symbol, historyTo: row.historyTo, providerCurrencyRaw: row.providerCurrencyRaw, exchangeTimezone: row.exchangeTimezone, lastChangedAt: row.lastChangedAt });
  }
  report.skipped = p.marketSymbolIds.length - candidates.length;

  const fallbackIds: string[] = [];
  const fallback = (listing: Candidate, reason: FallbackReason) => {
    fallbackIds.push(listing.id);
    report.fallbacks.push({ symbol: listing.symbol, reason });
  };
  const batchable = providers.prices.fetchRecentSessions ? candidates.filter((listing) => isTickerSymbol(listing.symbol)) : [];
  const unbatchable = candidates.filter((listing) => !batchable.includes(listing));
  const size = Math.max(1, providers.prices.maxSymbolsPerRequest ?? 1);
  const chunks = chunk(batchable, size);
  for (const group of chunks) {
    if (!hasTimeFor(p.budget)) {
      report.budgetExhausted = true;
      break;
    }
    const claimed = await claimListings(prisma, group.map((listing) => listing.id), now, gapMs);
    report.skipped += group.length - claimed.size;
    const listings = group.filter((listing) => claimed.has(listing.id));
    report.claimed += listings.length;
    if (listings.length === 0) continue;
    // Checked again after the claim: no request starts once the budget is spent, however long the
    // claim took (a pool wait); the claims are given back.
    if (!hasTimeFor(p.budget)) {
      report.budgetExhausted = true;
      await releaseClaims(prisma, listings.map((listing) => listing.id), now);
      break;
    }
    const symbols = listings.map((listing) => listing.symbol);
    const result = await providers.prices.fetchRecentSessions!(symbols);
    report.requests += 1;
    const key = `spark ${symbols.join(",")}`;
    if (result.kind === "error") {
      const outcome = fetchOutcome(result, result.raw);
      await recordFetch(prisma, { provider: "yahoo", requestKey: key, raw: result.raw, outcome, errorMessage: result.message.slice(0, 500) });
      if (result.rateLimited) {
        report.rateLimited = true;
        break;
      }
      for (const listing of listings) fallback(listing, "batch_failed");
      continue;
    }
    await storeAnswer(prisma, { listings, entries: result.listings, raw: result.raw, key, now, transactions, report, changed, fallback });
  }

  if (!report.rateLimited && !report.budgetExhausted && unbatchable.length > 0) {
    const claimed = await claimListings(prisma, unbatchable.map((listing) => listing.id), now, gapMs);
    report.skipped += unbatchable.length - claimed.size;
    report.claimed += claimed.size;
    for (const listing of unbatchable) if (claimed.has(listing.id)) fallback(listing, "not_ticker_shaped");
  }

  if (fallbackIds.length > 0) {
    if (report.rateLimited) {
      await releaseClaims(prisma, fallbackIds, now);
    } else {
      const run = await fetchListingsNow({ prisma, providers, now, ids: fallbackIds, budget: p.budget, transactions });
      report.fallbackRun = run;
      run.changedMarketSymbolIds.forEach((id) => changed.add(id));
      report.rateLimited = run.rateLimited;
      if (run.budgetExhausted) report.budgetExhausted = true;
      await releaseClaims(prisma, run.deferredIds, now);
    }
  }

  if (p.fx !== false && !report.rateLimited && (await fxDue(prisma, now, gapMs))) {
    if (!hasTimeFor(p.budget)) report.budgetExhausted = true;
    else {
      report.fx = await refreshFx(prisma, providers.fx, now, transactions, p.budget);
      if (report.fx.budgetExhausted) report.budgetExhausted = true;
    }
  }
  report.changedMarketSymbolIds = [...changed].sort();
  return report;
}

/** Records one answer and appends what each listing's decision accepts, in one transaction. */
async function storeAnswer(
  prisma: PrismaClient,
  p: {
    listings: Candidate[];
    entries: Map<string, RecentSessions>;
    raw: Parameters<typeof recordFetch>[1]["raw"];
    key: string;
    now: Date;
    transactions: TransactionLimits;
    report: TopUpReport;
    changed: Set<string>;
    fallback: (listing: Candidate, reason: FallbackReason) => void;
  }
): Promise<void> {
  const { listings, entries, now, report } = p;
  // The stored closes on the answer's days, one query for the chunk.
  const earliest = [...entries.values()].flatMap((entry) => entry.bars.map((bar) => bar.date)).sort()[0];
  const storedRows = earliest
    ? await prisma.marketPrice.findMany({
        where: { marketSymbolId: { in: listings.map((listing) => listing.id) }, date: { gte: toDbDate(earliest) } },
        select: { marketSymbolId: true, date: true, close: true }
      })
    : [];
  const stored = new Map<string, Map<LocalDate, Decimal>>();
  for (const row of storedRows) {
    const byDate = stored.get(row.marketSymbolId) ?? new Map<LocalDate, Decimal>();
    byDate.set(fromDbDate(row.date), D(row.close.toString()));
    stored.set(row.marketSymbolId, byDate);
  }
  const decisions = listings.map((listing) => {
    const entry = entries.get(listing.symbol);
    const historyTo = fromDbDate(listing.historyTo);
    const own = new Map([...(stored.get(listing.id) ?? new Map<LocalDate, Decimal>())].filter(([date]) => date <= historyTo));
    return { listing, decision: decideTopUp({ historyTo, providerCurrencyRaw: listing.providerCurrencyRaw, exchangeTimezone: listing.exchangeTimezone }, own, entry) };
  });
  const outcomes: Record<string, string> = {};
  await prisma.$transaction(async (tx) => {
    const fetch = await recordFetch(tx, { provider: "yahoo", requestKey: p.key, raw: p.raw, outcome: MarketDataFetchOutcome.OK });
    const quotes = new Map<string, ProviderQuote>();
    for (const listing of listings) {
      const quote = entries.get(listing.symbol)?.quote;
      if (quote) quotes.set(listing.id, quote);
    }
    report.quotes.push({ fetchId: fetch.id, fetchedAt: p.raw?.startedAt ?? now, quotes });
    const appending = decisions.filter((entry) => entry.decision.kind === "append").map((entry) => entry.listing.id);
    // Writers of a listing's closes wait for this one. A listing whose version moved since it was
    // read (before the claim and the request) had closes published by another writer meanwhile:
    // this answer may be the older one, so it is left to that writer (`lockForPublication`'s rule).
    const locked = appending.length
      ? await tx.$queryRaw<Array<{ id: string; historyTo: Date | null; providerCurrencyRaw: string | null; exchangeTimezone: string | null; lastChangedAt: Date }>>(Prisma.sql`
          SELECT id, "historyTo", "providerCurrencyRaw", "exchangeTimezone", "lastChangedAt" FROM "MarketSymbol" WHERE id = ANY(${appending}::text[]) ORDER BY id FOR NO KEY UPDATE`)
      : [];
    const lockedById = new Map(locked.map((row) => [row.id, row]));
    let rowsWritten = 0;
    for (const { listing, decision } of decisions) {
      if (decision.kind === "fallback") {
        outcomes[listing.symbol] = `fallback:${decision.reason}`;
        continue;
      }
      if (decision.kind === "current") {
        outcomes[listing.symbol] = "current";
        report.current += 1;
        continue;
      }
      const row = lockedById.get(listing.id);
      const unchanged =
        row !== undefined &&
        row.historyTo !== null &&
        row.historyTo.getTime() === listing.historyTo.getTime() &&
        row.lastChangedAt.getTime() === listing.lastChangedAt.getTime() &&
        row.providerCurrencyRaw === listing.providerCurrencyRaw &&
        row.exchangeTimezone === listing.exchangeTimezone;
      if (!unchanged) {
        outcomes[listing.symbol] = "superseded";
        report.current += 1;
        continue;
      }
      const inserted = (
        await tx.marketPrice.createMany({
          data: decision.closes.map((close) => ({ marketSymbolId: listing.id, date: toDbDate(close.date), close: close.close.toFixed(), fetchId: fetch.id, fetchedAt: now })),
          skipDuplicates: true
        })
      ).count;
      const newest = decision.closes[decision.closes.length - 1].date;
      await tx.marketSymbol.update({ where: { id: listing.id }, data: { historyTo: toDbDate(newest) } });
      if (inserted > 0) await markListingChanged(tx, listing.id);
      outcomes[listing.symbol] = `append:${inserted}`;
      rowsWritten += inserted;
      if (inserted > 0) {
        report.appended += 1;
        p.changed.add(listing.id);
      } else {
        report.current += 1;
      }
    }
    report.rowsWritten += rowsWritten;
    await tx.marketDataFetch.update({
      where: { id: fetch.id },
      data: { rowsWritten, report: { purpose: "recent-sessions", symbols: listings.map((listing) => listing.symbol), outcomes, checkedAt: now.toISOString() } as Prisma.InputJsonValue }
    });
  }, p.transactions);
  for (const { listing, decision } of decisions) if (decision.kind === "fallback") p.fallback(listing, decision.reason);
}

/** The answer of `POST /api/market-data/refresh`: counts and flags only. */
export type OpenRefreshAnswer = {
  status: "DISABLED" | "COMPLETE" | "PARTIAL";
  /** Listings whose stored closes changed (appended by the top-up or written by a fallback fetch). */
  listingsUpdated: number;
  /** The user's instruments still without a usable listing (or with a retry due). */
  instrumentsPending: number;
  /** The user's stored valuation no longer matches its inputs. */
  valuationStale: boolean;
};
