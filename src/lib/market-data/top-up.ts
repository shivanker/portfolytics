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
 *
 * Live prices (WP31): when a refresh trigger is given (`open` or `manual`, `live-gaps.ts`), the gap is
 * the trigger's (5 minutes or 1 minute) instead of `TOP_UP_MIN_GAP_MS`, and the same requests also
 * ask for the euro pair of every needed currency (`neededFxCurrencies`), claimed by
 * `LiveFxRate.fetchedAt` the same way (a pair with no row yet rides only with a request that goes
 * out anyway, so a pair the provider never answers is not asked on every call). Each answer's quotes (`storeQuotes`) and live rates
 * (`storeLiveFx`) are stored in the transaction that records it and appends its closes. A listing
 * the fast path cannot settle still falls back to its per-listing fetch at most once per
 * `TOP_UP_MIN_GAP_MS` (WP30's rate), and FX is asked at most that often too: only the multi-listing
 * request runs at the live pace.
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
import { liveGapMs, type RefreshTrigger } from "@/lib/market-data/live-gaps";
import { fxPairSymbol, LIVE_FX_DROPS, storeLiveFx, type LiveFxDrop, type LiveFxWrite } from "@/lib/market-data/live-fx";
import { neededFxCurrencies } from "@/lib/market-data/fx";
import { QUOTE_DROPS, storeQuotes, type QuoteDrop, type QuoteWrite } from "@/lib/market-data/quotes";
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
  /** Each answer's quotes by listing id, with the answer's fetch audit row and fetch time. */
  quotes: QuoteBatch[];
  /** Listings the fast path could not settle whose per-listing fetch waits: fetched in full within the pace (`TOP_UP_MIN_GAP_MS` with a trigger, else `gapMs`). */
  fallbacksDeferred: number;
  /** Live prices (WP31): quotes stored and how many moved a fingerprinted field, and those dropped by reason. */
  quotesStored: number;
  quotesChanged: number;
  quoteDrops: Record<QuoteDrop, number>;
  /** Euro pairs of needed currencies: in scope, claimed (asked for), stored, moved, and dropped by reason. */
  pairs: number;
  pairsClaimed: number;
  ratesStored: number;
  ratesChanged: number;
  rateDrops: Record<LiveFxDrop, number>;
};

/** One multi-listing answer's listing quotes (`ProviderQuote`) as it answered them; the run stores them as `MarketQuote` rows (WP31) in the answer's transaction. */
export type QuoteBatch = { fetchId: string; fetchedAt: Date; quotes: Map<string, ProviderQuote> };

/** A listing to top up, as read before its claim and request; `lastChangedAt` is its version (`ListingVersion`). */
type Candidate = {
  id: string;
  symbol: string;
  historyTo: Date;
  providerCurrencyRaw: string | null;
  exchangeTimezone: string | null;
  lastChangedAt: Date;
  lastFetchedAt: Date | null;
};

/** A currency pair to ask for (WP31): the major currency and its pair symbol. */
type Pair = { currency: string; symbol: string };

/** One request's symbols: listings and pairs, at most the provider's limit. */
type Slot = { kind: "listing"; listing: Candidate } | { kind: "pair"; pair: Pair };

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
  // A time more than a gap ahead is a clock that moved back, not a claim (`liveDue`'s rule).
  const ahead = new Date(now.getTime() + gapMs);
  const rows = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    UPDATE "MarketSymbol" SET "lastTopUpAt" = ${now}
    WHERE id IN (
      SELECT id FROM "MarketSymbol"
      WHERE id = ANY(${ids}::text[])
        AND ("lastTopUpAt" IS NULL OR "lastTopUpAt" <= ${cutoff} OR "lastTopUpAt" > ${ahead})
        AND ("lastFetchedAt" IS NULL OR "lastFetchedAt" <= ${cutoff} OR "lastFetchedAt" > ${ahead})
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id`);
  return new Set(rows.map((row) => row.id));
}

/**
 * Claims currency pairs (WP31) as listings are claimed: a pair whose `LiveFxRate` row was asked for
 * within the gap is not claimed, and one whose row another writer holds is skipped. A currency with
 * no row yet has nothing to claim and is returned as claimed; the caller sends it only beside a
 * listing or a pair with a row. Returns the claimed currencies with the
 * `fetchedAt` each row had, so an unused claim can be given back.
 */
async function claimPairs(prisma: PrismaClient, currencies: string[], now: Date, gapMs: number): Promise<{ claimed: Set<string>; previous: Map<string, Date> }> {
  if (currencies.length === 0) return { claimed: new Set(), previous: new Map() };
  const cutoff = new Date(now.getTime() - gapMs);
  const ahead = new Date(now.getTime() + gapMs);
  const existing = await prisma.liveFxRate.findMany({ where: { quote: { in: currencies } }, select: { quote: true } });
  const known = new Set(existing.map((row) => row.quote));
  const rows = known.size
    ? await prisma.$queryRaw<Array<{ quote: string; previous: Date }>>(Prisma.sql`
        WITH due AS (
          SELECT "quote", "fetchedAt" FROM "LiveFxRate"
          WHERE "quote" = ANY(${[...known]}::text[]) AND ("fetchedAt" <= ${cutoff} OR "fetchedAt" > ${ahead})
          FOR UPDATE SKIP LOCKED
        )
        UPDATE "LiveFxRate" AS r SET "fetchedAt" = ${now} FROM due WHERE r."quote" = due."quote"
        RETURNING r."quote", due."fetchedAt" AS previous`)
    : [];
  const claimed = new Set([...currencies.filter((currency) => !known.has(currency)), ...rows.map((row) => row.quote)]);
  return { claimed, previous: new Map(rows.map((row) => [row.quote, row.previous])) };
}

/**
 * Gives back pair claims whose request did not start: each row's `fetchedAt` goes back to what it
 * was, unless another writer moved it since. It never waits for a row lock (as `releaseClaims`): a
 * pair another writer holds keeps its claim for the gap.
 */
async function releasePairs(prisma: PrismaClient, previous: Map<string, Date>, now: Date): Promise<void> {
  if (previous.size === 0) return;
  const quotes = [...previous.keys()];
  await prisma.$executeRaw(Prisma.sql`
    UPDATE "LiveFxRate" AS r SET "fetchedAt" = (v.previous::timestamptz AT TIME ZONE 'UTC')
    FROM unnest(${quotes}::text[], ${quotes.map((quote) => previous.get(quote)!.toISOString())}::text[]) AS v(quote, previous)
    WHERE r."quote" = v.quote AND r."quote" IN (
      SELECT "quote" FROM "LiveFxRate" WHERE "quote" = ANY(${quotes}::text[]) AND "fetchedAt" = ${now} FOR UPDATE SKIP LOCKED
    )`);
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

/**
 * Lays out the multi-symbol requests (WP31). Each request is formed around slots that can be claimed
 * (`claimable`: pairs with a stored row first, then listings), in order, each request as full as it
 * can be while every later one keeps at least one (with no row-less pairs, plain chunks of `size`, as
 * WP30 sent them), and its spare places are then filled with pairs that have no row yet
 * (`unclaimed`): such a pair has nothing that records when it was asked, so it never makes a request
 * of its own and only rides beside one that goes out anyway. With more of them than spare places,
 * the requests grow in number, each still around at least one claimable slot (so at most one per
 * claimable slot); what still does not fit waits for a later refresh. No claimable slot, no request.
 * When they do not all fit, the spare places take them from position `offset` times the number of
 * spare places (wrapping round), so successive offsets give successive runs of them and none waits
 * for ever behind the same first ones; when they all fit, or there are none, `offset` changes nothing.
 * Pure; every group holds at most `size` slots.
 */
export function layoutRequests<T>(claimable: readonly T[], unclaimed: readonly T[], size: number, offset = 0): T[][] {
  if (claimable.length === 0) return [];
  const count = Math.min(claimable.length, Math.ceil((claimable.length + unclaimed.length) / size));
  const groups: T[][] = [];
  let next = 0;
  for (let i = 0; i < count; i++) {
    const take = Math.min(size, claimable.length - next - (count - 1 - i));
    groups.push(claimable.slice(next, next + take));
    next += take;
  }
  const places = count * size - claimable.length;
  const start = places < unclaimed.length ? (((offset * places) % unclaimed.length) + unclaimed.length) % unclaimed.length : 0;
  const rotated = start === 0 ? unclaimed : [...unclaimed.slice(start), ...unclaimed.slice(0, start)];
  let spare = 0;
  for (const group of groups) while (group.length < size && spare < rotated.length) group.push(rotated[spare++]);
  return groups;
}

/**
 * Tops up the given listings (see the module comment): claim, ask for each chunk's recent sessions,
 * append what `decideTopUp` accepts, fetch the rest one by one, then fill FX. Within `budget`: no
 * request starts once it is spent (it is checked after each claim and immediately before each
 * per-listing request), and a claimed listing whose request did not start is released.
 * A 429 stops the run: the listings of the refused request stay claimed for the gap (a back-off),
 * every other claim whose request did not start is released.
 *
 * With `trigger` (WP31), the listings' gap is the trigger's (`liveGapMs`), the euro pairs of every
 * needed currency ride in the same requests, and each answer's quotes and live rates are stored.
 * Without it the run is WP30's: the one-hour gap and no pairs (quotes are still stored).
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
  trigger?: RefreshTrigger;
}): Promise<TopUpReport> {
  const { prisma, providers, now } = p;
  const gapMs = p.gapMs ?? (p.trigger ? liveGapMs(p.trigger) : TOP_UP_MIN_GAP_MS);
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
    quotes: [],
    fallbacksDeferred: 0,
    quotesStored: 0,
    quotesChanged: 0,
    quoteDrops: Object.fromEntries(QUOTE_DROPS.map((kind) => [kind, 0])) as Record<QuoteDrop, number>,
    pairs: 0,
    pairsClaimed: 0,
    ratesStored: 0,
    ratesChanged: 0,
    rateDrops: Object.fromEntries(LIVE_FX_DROPS.map((kind) => [kind, 0])) as Record<LiveFxDrop, number>
  };
  const changed = new Set<string>();
  const cutoff = now.getTime() - gapMs;
  const ahead = now.getTime() + gapMs;
  const recentlyAsked = (at: Date | null) => at !== null && at.getTime() > cutoff && at.getTime() <= ahead;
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
    const recent = recentlyAsked(row.lastFetchedAt) || recentlyAsked(row.lastTopUpAt);
    // A listing without history is a backfill (the prepare step's), not a top-up.
    if (row.status === MarketSymbolStatus.DISABLED || backingOff || recent || row.historyTo === null || noSessionSince(row, now)) continue;
    candidates.push({
      id: row.id,
      symbol: row.symbol,
      historyTo: row.historyTo,
      providerCurrencyRaw: row.providerCurrencyRaw,
      exchangeTimezone: row.exchangeTimezone,
      lastChangedAt: row.lastChangedAt,
      lastFetchedAt: row.lastFetchedAt
    });
  }
  report.skipped = p.marketSymbolIds.length - candidates.length;

  // The euro pair of every needed currency, never only this user's (WP31).
  let pairs: Pair[] = [];
  const pairRows = new Set<string>();
  if (p.trigger && providers.prices.fetchRecentSessions) {
    const currencies = await neededFxCurrencies(prisma);
    report.pairs = currencies.length;
    const asked = new Map((await prisma.liveFxRate.findMany({ where: { quote: { in: currencies } }, select: { quote: true, fetchedAt: true } })).map((row) => [row.quote, row.fetchedAt]));
    for (const currency of asked.keys()) pairRows.add(currency);
    pairs = currencies.filter((currency) => !recentlyAsked(asked.get(currency) ?? null)).map((currency) => ({ currency, symbol: fxPairSymbol(currency) }));
  }

  // With a trigger, the per-listing fetch and FX keep WP30's pace (`TOP_UP_MIN_GAP_MS`) whatever the
  // live gap; without one, they follow `gapMs` as in WP30.
  const paceMs = p.trigger ? Math.max(gapMs, TOP_UP_MIN_GAP_MS) : gapMs;
  const fallbackIds: string[] = [];
  const fallback = (listing: Candidate, reason: FallbackReason) => {
    report.fallbacks.push({ symbol: listing.symbol, reason });
    if (listing.lastFetchedAt !== null && listing.lastFetchedAt.getTime() > now.getTime() - paceMs && listing.lastFetchedAt.getTime() <= now.getTime()) {
      report.fallbacksDeferred += 1;
      return;
    }
    fallbackIds.push(listing.id);
  };
  const batchable = providers.prices.fetchRecentSessions ? candidates.filter((listing) => isTickerSymbol(listing.symbol)) : [];
  const unbatchable = candidates.filter((listing) => !batchable.includes(listing));
  const size = Math.max(1, providers.prices.maxSymbolsPerRequest ?? 1);
  // Each request is formed around what can be claimed (pairs with a row, then listings); pairs with
  // no row fill its spare places, so they always ride beside a request that goes out anyway.
  const claimable: Slot[] = [
    ...pairs.filter((pair) => pairRows.has(pair.currency)).map((pair) => ({ kind: "pair" as const, pair })),
    ...batchable.map((listing) => ({ kind: "listing" as const, listing }))
  ];
  const rowless: Slot[] = pairs.filter((pair) => !pairRows.has(pair.currency)).map((pair) => ({ kind: "pair" as const, pair }));
  // Which row-less pairs get the spare places turns from one refresh to the next: the offset is the
  // refresh's start in units of the gap, so a pair past the first spare places is asked in time.
  const turn = gapMs > 0 ? Math.floor(now.getTime() / gapMs) : 0;
  for (const group of layoutRequests(claimable, rowless, size, turn)) {
    if (!hasTimeFor(p.budget)) {
      report.budgetExhausted = true;
      break;
    }
    const groupListings = group.flatMap((slot) => (slot.kind === "listing" ? [slot.listing] : []));
    const groupPairs = group.flatMap((slot) => (slot.kind === "pair" ? [slot.pair] : []));
    const claimed = await claimListings(prisma, groupListings.map((listing) => listing.id), now, gapMs);
    const pairClaims = await claimPairs(prisma, groupPairs.map((pair) => pair.currency), now, gapMs);
    report.skipped += groupListings.length - claimed.size;
    const listings = groupListings.filter((listing) => claimed.has(listing.id));
    // A pair with no stored rate (never answered: the provider may not know it) has nothing that
    // records when it was asked, so it rides only with a request that goes out anyway; alone it
    // would be asked on every call.
    const ridesAlong = listings.length > 0 || groupPairs.some((pair) => pairClaims.previous.has(pair.currency));
    const askedPairs = groupPairs.filter((pair) => pairClaims.claimed.has(pair.currency) && (ridesAlong || pairClaims.previous.has(pair.currency)));
    report.claimed += listings.length;
    report.pairsClaimed += askedPairs.length;
    if (listings.length === 0 && askedPairs.length === 0) continue;
    // Checked again after the claim: no request starts once the budget is spent, however long the
    // claim took (a pool wait); the claims are given back.
    if (!hasTimeFor(p.budget)) {
      report.budgetExhausted = true;
      report.pairsClaimed -= askedPairs.length;
      await releaseClaims(prisma, listings.map((listing) => listing.id), now);
      await releasePairs(prisma, pairClaims.previous, now);
      break;
    }
    const symbols = [...askedPairs.map((pair) => pair.symbol), ...listings.map((listing) => listing.symbol)];
    const result = await providers.prices.fetchRecentSessions!(symbols);
    report.requests += 1;
    const key = `spark ${symbols.join(",")}`;
    if (result.kind === "error") {
      const outcome = fetchOutcome(result, result.raw);
      await recordFetch(prisma, { provider: "yahoo", requestKey: key, raw: result.raw, outcome, errorMessage: result.message.slice(0, 500) });
      // The pairs keep their claims for the gap either way (a back-off); a rate limit stops the run.
      if (result.rateLimited) {
        report.rateLimited = true;
        break;
      }
      for (const listing of listings) fallback(listing, "batch_failed");
      continue;
    }
    await storeAnswer(prisma, { listings, pairs: askedPairs, entries: result.listings, raw: result.raw, key, now, transactions, report, changed, fallback });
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

  // Daily rates keep WP30's pace whatever the trigger: the reference series changes once a day.
  if (p.fx !== false && !report.rateLimited && (await fxDue(prisma, now, paceMs))) {
    if (!hasTimeFor(p.budget)) report.budgetExhausted = true;
    else {
      report.fx = await refreshFx(prisma, providers.fx, now, transactions, p.budget);
      if (report.fx.budgetExhausted) report.budgetExhausted = true;
    }
  }
  report.changedMarketSymbolIds = [...changed].sort();
  return report;
}

/** Records one answer and appends what each listing's decision accepts, with its quotes and live rates, in one transaction. */
async function storeAnswer(
  prisma: PrismaClient,
  p: {
    listings: Candidate[];
    pairs: Pair[];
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
  const earliest = listings.flatMap((listing) => entries.get(listing.symbol)?.bars.map((bar) => bar.date) ?? []).sort()[0];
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
  const fetchedAt = p.raw?.startedAt ?? now;
  await prisma.$transaction(async (tx) => {
    const fetch = await recordFetch(tx, { provider: "yahoo", requestKey: p.key, raw: p.raw, outcome: MarketDataFetchOutcome.OK });
    const quotes = new Map<string, ProviderQuote>();
    for (const listing of listings) {
      const quote = entries.get(listing.symbol)?.quote;
      if (quote) quotes.set(listing.id, quote);
    }
    report.quotes.push({ fetchId: fetch.id, fetchedAt, quotes });
    const appending = decisions.filter((entry) => entry.decision.kind === "append").map((entry) => entry.listing.id);
    // Writers of a listing's closes wait for this one. A listing whose version moved since it was
    // read (before the claim and the request) had closes published by another writer meanwhile:
    // this answer may be the older one, so it is left to that writer (`lockForPublication`'s rule).
    const locked = appending.length
      ? await tx.$queryRaw<Array<{ id: string; historyTo: Date | null; providerCurrencyRaw: string | null; exchangeTimezone: string | null; lastChangedAt: Date }>>(Prisma.sql`
          SELECT id, "historyTo", "providerCurrencyRaw", "exchangeTimezone", "lastChangedAt" FROM "MarketSymbol" WHERE id = ANY(${appending}::text[]) ORDER BY id FOR NO KEY UPDATE`)
      : [];
    const lockedById = new Map(locked.map((row) => [row.id, row]));
    // Quotes and live rates (WP31): shared rows apart from the closes, each kept only when newer,
    // written after the listings' lock (a quote's row references its listing, and an insert that
    // references a row is never followed by a stronger lock on it; `lockForPublication`). Stamped
    // with the run's clock, the one the claims and gaps compare with.
    const quoteWrites: QuoteWrite[] = [...quotes].map(([marketSymbolId, quote]) => ({ marketSymbolId, quote, fetchedAt: now, fetchId: fetch.id }));
    const quoteResult = await storeQuotes(tx, quoteWrites, new Map(listings.map((listing) => [listing.id, listing.exchangeTimezone])));
    const rateWrites: LiveFxWrite[] = p.pairs.flatMap((pair) => {
      const answer = entries.get(pair.symbol)?.quote;
      return answer ? [{ quote: pair.currency, answer, fetchedAt: now, fetchId: fetch.id }] : [];
    });
    const rateResult = await storeLiveFx(tx, rateWrites);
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
    // Counted only once the transaction holds them (a retry of the callback recounts from here).
    report.rowsWritten += rowsWritten;
    report.quotesStored += quoteResult.stored;
    report.quotesChanged += quoteResult.changed;
    for (const kind of QUOTE_DROPS) report.quoteDrops[kind] += quoteResult.dropped[kind];
    report.ratesStored += rateResult.stored;
    report.ratesChanged += rateResult.changed;
    for (const kind of LIVE_FX_DROPS) report.rateDrops[kind] += rateResult.dropped[kind];
    await tx.marketDataFetch.update({
      where: { id: fetch.id },
      data: {
        rowsWritten,
        report: {
          purpose: "recent-sessions",
          symbols: [...listings.map((listing) => listing.symbol), ...p.pairs.map((pair) => pair.symbol)],
          outcomes,
          quotes: { stored: quoteResult.stored, changed: quoteResult.changed, dropped: quoteResult.dropped },
          ...(p.pairs.length ? { rates: { stored: rateResult.stored, changed: rateResult.changed, dropped: rateResult.dropped } } : {}),
          checkedAt: now.toISOString()
        } as Prisma.InputJsonValue
      }
    });
  }, p.transactions);
  for (const { listing, decision } of decisions) if (decision.kind === "fallback") p.fallback(listing, decision.reason);
}

/**
 * The answer of `POST /api/market-data/refresh` (WP30, WP31): counts and flags only.
 *
 * - `UPDATED`: closes, quotes, or live rates changed; `NOTHING_NEW`: nothing changed, including a
 *   call that asked for nothing because every listing and pair was inside its gap;
 *   `RATE_LIMITED`: the provider answered 429; `FAILED`: every request it made failed and nothing
 *   changed; `DISABLED`: market data is off.
 * - `instrumentsPending` drives the page's prepare steps (WP30); `listingsUpdated` is
 *   `closesStored`'s former name, kept for the page-open flow.
 */
export type MarketRefreshAnswer = {
  status: "UPDATED" | "NOTHING_NEW" | "RATE_LIMITED" | "FAILED" | "DISABLED";
  /** Listings whose stored closes changed (appended by the top-up or written by a fallback fetch). */
  closesStored: number;
  /** Quotes whose fingerprinted fields moved. */
  quotesChanged: number;
  /** Live rates whose fingerprinted fields moved. */
  ratesChanged: number;
  /** Same as `closesStored` (WP30's name). */
  listingsUpdated: number;
  /** The user's instruments still without a usable listing (or with a retry due). */
  instrumentsPending: number;
  /** The user's stored valuation is not the current fingerprint after this refresh. */
  valuationStale: boolean;
};
/** WP30's name for the answer. */
export type OpenRefreshAnswer = MarketRefreshAnswer;

/** The answer's status from a run's report (null: market data is off). */
export function refreshStatus(report: TopUpReport | null): MarketRefreshAnswer["status"] {
  if (!report) return "DISABLED";
  if (report.rateLimited) return "RATE_LIMITED";
  if (report.changedMarketSymbolIds.length > 0 || report.quotesChanged > 0 || report.ratesChanged > 0 || (report.fx?.rowsWritten ?? 0) > 0) return "UPDATED";
  // One quote batch is pushed per multi-listing answer received; a fallback fetch that did not fail answered too.
  const fallbackAsked = report.fallbackRun?.listingsFetched ?? 0;
  const fallbackAnswered = fallbackAsked - (report.fallbackRun?.failures.length ?? 0);
  if (report.requests + fallbackAsked > 0 && report.quotes.length === 0 && fallbackAnswered <= 0) return "FAILED";
  return "NOTHING_NEW";
}
