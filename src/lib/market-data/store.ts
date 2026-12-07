/**
 * Persistence for market data (TECH_PLAN 1.4 and 2.5): the fetch audit with the gzipped
 * response, un-adjusted closes and splits diffed against what is stored, and the listing's
 * status. `lastChangedAt` moves only when a stored close, a split, or the listing's currency
 * changes (`markListingChanged`): to the time of the write, and always forward.
 *
 * Publication (WP30 review): a writer of a listing's closes reads the listing's version
 * (`readListingVersion`: its `lastChangedAt`, or null when no listing row exists) before its
 * provider request starts, and publishes only while the listing still has that version under the
 * listing's row lock (`lockForPublication`). Otherwise another writer published closes after this
 * one's request started, so this answer may be older than what is stored: it is discarded and the
 * listing stays due. Every writer of closes goes through this: the cron's full and incremental
 * fetches and the fallback (`writeListingFetch` from `refresh.ts`), the top-up (`top-up.ts`), and
 * the closes stored by resolution, a manual link, and a user's listing check or choice
 * (`storeAcceptedListing`).
 */
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { MarketDataFetchOutcome, MarketSymbolStatus, Prisma, type MarketSymbol, type PrismaClient } from "@prisma/client";
import { addDays, fromDbDate, toDbDate } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import { D, type Decimal } from "@/lib/decimal";
import { normalizeQuoteCurrency } from "@/lib/market-data/currency";
import { filterGlitches, type DroppedBar } from "@/lib/market-data/glitch";
import type { DailyBarsResult, ProviderSplit, RawExchange } from "@/lib/market-data/providers/types";
import { fitsMarketNumeric } from "@/lib/market-data/numeric";
import { unadjustCloses, unadjustRanges } from "@/lib/market-data/unadjust";

export type Db = PrismaClient | Prisma.TransactionClient;
export type OkBars = Extract<DailyBarsResult, { kind: "ok" }>;

export const YAHOO = "yahoo";
/** Overlapping closes that differ by more than this mean the provider revised history. */
export const OVERLAP_TOLERANCE = D("0.005");
/** Back-off for NOT_FOUND and FAILING listings: 1 day, 7 days, then 30 days. */
export const LISTING_BACKOFF_DAYS = [1, 7, 30];
/** Transport or parse failures in a row before a listing is marked FAILING. */
export const FAILING_AFTER = 3;
/**
 * A listing as a writer read it before its provider request started: its `lastChangedAt`, or
 * null when no listing row existed. See the module comment.
 */
export type ListingVersion = { lastChangedAt: Date } | null;

/** Reads a listing's version (`ListingVersion`), by id or by provider symbol. Read it before the provider request. */
export async function readListingVersion(db: Db, where: { id: string } | { symbol: string }): Promise<ListingVersion> {
  const row =
    "id" in where
      ? await db.marketSymbol.findUnique({ where: { id: where.id }, select: { lastChangedAt: true } })
      : await db.marketSymbol.findUnique({ where: { provider_symbol: { provider: YAHOO, symbol: where.symbol } }, select: { lastChangedAt: true } });
  return row ? { lastChangedAt: row.lastChangedAt } : null;
}

/**
 * Locks the listing's row for the rest of the transaction and says whether a writer that read
 * `version` before its request may publish: the listing's `lastChangedAt` is still the one it read,
 * or, when no listing existed then, the listing still holds no closes.
 *
 * Take it before anything in the transaction inserts a row that references the listing (a fetch
 * audit row, a close): such an insert holds the foreign key's `KEY SHARE` lock, and two writers
 * each holding it while asking for a stronger lock deadlock. The lock is `FOR NO KEY UPDATE` (no
 * writer changes the listing's key), which still excludes every other publisher and the top-up's
 * claim (`FOR UPDATE SKIP LOCKED`) but not another transaction's foreign-key check.
 */
export async function lockForPublication(tx: Db, marketSymbolId: string, version: ListingVersion): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ lastChangedAt: Date; historyTo: Date | null }>>(Prisma.sql`
    SELECT "lastChangedAt", "historyTo" FROM "MarketSymbol" WHERE id = ${marketSymbolId} FOR NO KEY UPDATE`);
  const row = rows[0];
  if (!row) return false;
  if (version === null) return row.historyTo === null;
  return row.lastChangedAt.getTime() === version.lastChangedAt.getTime();
}

/**
 * Records that a listing's closes, splits, or currency changed: `lastChangedAt` becomes the time
 * of the write (the database's transaction time), and at least a millisecond later than before,
 * so it never moves backwards and every change gives a new version.
 */
export async function markListingChanged(tx: Db, marketSymbolId: string): Promise<void> {
  await tx.$executeRaw(Prisma.sql`
    UPDATE "MarketSymbol" SET "lastChangedAt" = GREATEST("lastChangedAt" + interval '1 millisecond', now()) WHERE id = ${marketSymbolId}`);
}

/** A transaction's limits, as Prisma takes them. */
export type TransactionLimits = { readonly timeout: number; readonly maxWait: number };
/** The limits of a market-data transaction on the command line and in the daily cron. */
export const TRANSACTION_OPTIONS: TransactionLimits = { timeout: 120_000, maxWait: 30_000 };
/**
 * The limits of a market-data transaction inside a signed-in user's request (resolution, the
 * post-import backfill, the prepare step, and the listing routes). They are tighter than the
 * command line's so that the transactions which can follow a request's last provider request fit
 * the route's `maxDuration` (`platform-config.test.ts` adds them up). A transaction that runs past
 * them fails the request and writes nothing: its instrument or listing stays due, and the next
 * request or the command line does it. Closes and rates are inserted in one statement, so only a
 * history the provider revised row by row comes near the limit.
 */
export const REQUEST_TRANSACTION_OPTIONS: TransactionLimits = { timeout: 30_000, maxWait: 5_000 };

export function listingBackoff(now: Date, failures: number): Date {
  const days = LISTING_BACKOFF_DAYS[Math.min(Math.max(failures, 1), LISTING_BACKOFF_DAYS.length) - 1];
  return new Date(now.getTime() + days * 86_400_000);
}

/** The audit outcome for a provider result (`raw` decides between transport, HTTP, and parse). */
export function fetchOutcome(
  result: { kind: "ok" } | { kind: "not_found" } | { kind: "error"; rateLimited?: boolean },
  raw: RawExchange | null
): MarketDataFetchOutcome {
  if (result.kind === "ok") return MarketDataFetchOutcome.OK;
  if (result.kind === "not_found") return MarketDataFetchOutcome.NOT_FOUND;
  if (result.rateLimited || raw?.status === 429) return MarketDataFetchOutcome.RATE_LIMITED;
  if (!raw || raw.status === null) return MarketDataFetchOutcome.NETWORK_ERROR;
  if (raw.status >= 200 && raw.status < 300) return MarketDataFetchOutcome.PARSE_ERROR;
  return MarketDataFetchOutcome.HTTP_ERROR;
}

export type FetchRecordInput = {
  provider: "yahoo" | "frankfurter" | "openfigi";
  marketSymbolId?: string | null;
  requestKey: string;
  raw: RawExchange | null;
  outcome: MarketDataFetchOutcome;
  isFullHistory?: boolean;
  rowsWritten?: number;
  report?: Prisma.InputJsonValue;
  errorMessage?: string | null;
};

export function compressBody(body: string | null): { gzip: Uint8Array<ArrayBuffer> | null; sha256: string | null; bytes: number | null } {
  if (body === null) return { gzip: null, sha256: null, bytes: null };
  const buffer = Buffer.from(body, "utf8");
  return { gzip: new Uint8Array(gzipSync(buffer)), sha256: createHash("sha256").update(buffer).digest("hex"), bytes: buffer.byteLength };
}

export async function recordFetch(db: Db, input: FetchRecordInput) {
  const body = compressBody(input.raw?.body ?? null);
  return db.marketDataFetch.create({
    data: {
      provider: input.provider,
      marketSymbolId: input.marketSymbolId ?? null,
      requestKey: input.requestKey,
      url: input.raw?.url ?? "",
      isFullHistory: input.isFullHistory ?? false,
      httpStatus: input.raw?.status ?? null,
      outcome: input.outcome,
      startedAt: input.raw?.startedAt ?? new Date(),
      durationMs: Math.max(0, Math.round(input.raw?.durationMs ?? 0)),
      responseSha256: body.sha256,
      responseGzip: body.gzip,
      responseBytes: body.bytes,
      rowsWritten: input.rowsWritten ?? 0,
      report: input.report,
      errorMessage: input.errorMessage ?? null
    },
    select: { id: true }
  });
}

export type ProcessedBars = {
  closes: Array<{ date: LocalDate; close: Decimal }>;
  /** Un-adjusted session ranges for the kept bars, for the cross-check only (never stored). */
  ranges: Array<{ date: LocalDate; low: Decimal; high: Decimal }>;
  splits: ProviderSplit[];
  dropped: DroppedBar[];
  /** Sessions whose un-adjusted close its column (`numeric(24,10)`) cannot hold: not stored. */
  unstorable: LocalDate[];
};

/**
 * Glitch filter on the adjusted series, then un-adjustment with the same response's splits. A
 * close the un-adjustment takes out of its column's range (`fitsMarketNumeric`) is left out, as a
 * malformed bar is, so it never reaches the transaction that stores the others.
 */
export function processDailyBars(result: Pick<OkBars, "bars" | "splits">): ProcessedBars {
  const { kept, dropped } = filterGlitches(result.bars);
  const unadjusted = unadjustCloses(kept, result.splits);
  const unstorable = unadjusted.filter((row) => !fitsMarketNumeric(row.close)).map((row) => row.date);
  const left = new Set(unstorable);
  return {
    closes: unadjusted.filter((row) => !left.has(row.date)),
    ranges: unadjustRanges(kept, result.splits).filter((row) => !left.has(row.date)),
    splits: result.splits,
    dropped,
    unstorable
  };
}

export async function loadStoredCloses(db: Db, marketSymbolId: string, from: LocalDate, to: LocalDate): Promise<Map<LocalDate, Decimal>> {
  const rows = await db.marketPrice.findMany({
    where: { marketSymbolId, date: { gte: toDbDate(from), lte: toDbDate(to) } },
    select: { date: true, close: true }
  });
  return new Map(rows.map((row) => [fromDbDate(row.date), D(row.close.toString())]));
}

export type OverlapMismatch = { date: LocalDate; stored: string; fetched: string; deviation: string };

/** Fetched closes that differ from stored ones by more than the tolerance (relative). */
export function overlapMismatches(
  fetched: Array<{ date: LocalDate; close: Decimal }>,
  stored: Map<LocalDate, Decimal>,
  tolerance: Decimal = OVERLAP_TOLERANCE
): OverlapMismatch[] {
  const out: OverlapMismatch[] = [];
  for (const row of fetched) {
    const previous = stored.get(row.date);
    if (!previous || previous.isZero()) continue;
    const deviation = row.close.sub(previous).abs().div(previous);
    if (deviation.gt(tolerance)) {
      out.push({ date: row.date, stored: previous.toFixed(), fetched: row.close.toFixed(), deviation: deviation.toDecimalPlaces(6).toFixed() });
    }
  }
  return out;
}

export type ListingWriteResult = {
  inserted: number;
  changed: number;
  splitsInserted: number;
  splitsChanged: number;
  splitsMissingFromProvider: LocalDate[];
  currencyChange: { from: string | null; to: string | null } | null;
  listingChanged: boolean;
  /** Another writer published closes after this writer's request started: nothing was written. */
  superseded: boolean;
};

const SUPERSEDED: ListingWriteResult = { inserted: 0, changed: 0, splitsInserted: 0, splitsChanged: 0, splitsMissingFromProvider: [], currencyChange: null, listingChanged: false, superseded: true };

/**
 * Writes one successful fetch for a listing: closes and splits (diffed), the listing's
 * metadata, status, and history range. Run inside the transaction that recorded the fetch. Writes
 * nothing, and answers `superseded`, when the listing no longer has the version read before the
 * request (`lockForPublication`); the listing then stays due.
 */
export async function writeListingFetch(
  db: Db,
  params: {
    listing: Pick<MarketSymbol, "id" | "quoteCurrency" | "providerCurrencyRaw" | "currencyInferred">;
    result: OkBars;
    processed: ProcessedBars;
    range: { from: LocalDate; to: LocalDate };
    fetchId: string;
    now: Date;
    isFullHistory: boolean;
    /** The listing's version read before the provider request started (`readListingVersion`). */
    version: ListingVersion;
    /**
     * From a manual link, when the provider states no currency: the currency the admin stated.
     * Written only while the provider states none, as an admin's statement (`listingCurrencyOrigin`).
     * A currency inferred from a user's trades is never stored: the listing is shared, and one
     * user's trades must not set the unit every holder's closes are read in.
     */
    statedCurrency?: string | null;
  }
): Promise<ListingWriteResult> {
  const { listing, processed, fetchId, now } = params;
  const marketSymbolId = listing.id;
  if (!(await lockForPublication(db, marketSymbolId, params.version))) return SUPERSEDED;

  let inserted = 0;
  let changed = 0;
  if (processed.closes.length > 0) {
    const dates = processed.closes.map((row) => row.date);
    const stored = await loadStoredCloses(db, marketSymbolId, dates[0], dates[dates.length - 1]);
    const toCreate: Prisma.MarketPriceCreateManyInput[] = [];
    const toUpdate: Array<{ date: LocalDate; close: Decimal }> = [];
    for (const row of processed.closes) {
      const previous = stored.get(row.date);
      if (!previous) toCreate.push({ marketSymbolId, date: toDbDate(row.date), close: row.close.toFixed(), fetchId, fetchedAt: now });
      else if (!previous.eq(row.close)) toUpdate.push(row);
    }
    if (toCreate.length) inserted = (await db.marketPrice.createMany({ data: toCreate, skipDuplicates: true })).count;
    for (const row of toUpdate) {
      await db.marketPrice.update({
        where: { marketSymbolId_date: { marketSymbolId, date: toDbDate(row.date) } },
        data: { close: row.close.toFixed(), fetchId, fetchedAt: now }
      });
    }
    changed = toUpdate.length;
  }

  const storedSplits = await db.marketSplit.findMany({ where: { marketSymbolId } });
  const storedByDate = new Map(storedSplits.map((split) => [fromDbDate(split.exDate), split]));
  let splitsInserted = 0;
  let splitsChanged = 0;
  for (const split of processed.splits) {
    const previous = storedByDate.get(split.exDate);
    if (!previous) {
      await db.marketSplit.create({
        data: { marketSymbolId, exDate: toDbDate(split.exDate), numerator: split.numerator, denominator: split.denominator, firstSeenAt: now, fetchId }
      });
      splitsInserted += 1;
    } else if (!D(previous.numerator.toString()).eq(D(split.numerator)) || !D(previous.denominator.toString()).eq(D(split.denominator))) {
      await db.marketSplit.update({
        where: { marketSymbolId_exDate: { marketSymbolId, exDate: previous.exDate } },
        data: { numerator: split.numerator, denominator: split.denominator, fetchId }
      });
      splitsChanged += 1;
    }
  }
  const responseSplitDates = new Set(processed.splits.map((split) => split.exDate));
  const splitsMissingFromProvider = [...storedByDate.keys()]
    .filter((date) => date >= params.range.from && date <= params.range.to && !responseSplitDates.has(date))
    .sort();

  const meta = params.result.meta;
  const reported = normalizeQuoteCurrency(meta.currencyRaw);
  // A response that states no currency leaves every currency field as the row has it when this
  // write lands: the listing passed in may have been read before another request stored a
  // provider's answer, and writing its fields back would restore an older currency.
  let currency: { quoteCurrency: string; providerCurrencyRaw: string | null; currencyInferred: boolean } | null = null;
  if (reported) currency = { quoteCurrency: reported, providerCurrencyRaw: meta.currencyRaw, currencyInferred: false };
  else if (params.statedCurrency) currency = { quoteCurrency: params.statedCurrency, providerCurrencyRaw: null, currencyInferred: false };
  const currencyChange =
    currency !== null && listing.quoteCurrency !== null && currency.quoteCurrency !== listing.quoteCurrency ? { from: listing.quoteCurrency, to: currency.quoteCurrency } : null;

  const listingChanged = inserted + changed + splitsInserted + splitsChanged > 0 || currencyChange !== null || (currency !== null && listing.quoteCurrency === null);
  const range = await db.marketPrice.aggregate({ where: { marketSymbolId }, _min: { date: true }, _max: { date: true } });

  await db.marketSymbol.update({
    where: { id: marketSymbolId },
    data: {
      ...(currency ?? {}),
      exchangeName: meta.exchangeName ?? undefined,
      exchangeTimezone: meta.exchangeTimezone ?? undefined,
      instrumentType: meta.instrumentType ?? undefined,
      status: MarketSymbolStatus.ACTIVE,
      historyFrom: range._min.date,
      historyTo: range._max.date,
      lastFetchedAt: now,
      lastSuccessAt: now,
      lastFullFetchAt: params.isFullHistory ? now : undefined,
      consecutiveFailures: 0,
      nextAttemptAt: null,
      lastError: null
    }
  });
  if (listingChanged) await markListingChanged(db, marketSymbolId);

  return { inserted, changed, splitsInserted, splitsChanged, splitsMissingFromProvider, currencyChange, listingChanged, superseded: false };
}

/**
 * Where a listing's stored quote currency came from. A provider's answer keeps the provider's
 * text (`providerCurrencyRaw`); an admin's statement for a listing whose provider states none
 * has no provider text and `currencyInferred` false. `currencyInferred` true is written by no
 * current code: it marks a currency an earlier build inferred from one user's trades, which
 * counts as no currency (`clearTradeInferredCurrency`).
 */
export type ListingCurrencyOrigin = "provider" | "admin" | "trade_inferred" | null;

export function listingCurrencyOrigin(listing: Pick<MarketSymbol, "quoteCurrency" | "providerCurrencyRaw" | "currencyInferred">): ListingCurrencyOrigin {
  if (listing.quoteCurrency === null) return null;
  if (listing.currencyInferred) return "trade_inferred";
  return listing.providerCurrencyRaw !== null ? "provider" : "admin";
}

/** The currency fields a manual link's or a resolution's check compares before publishing over the listing. */
export type ListingCurrency = Pick<MarketSymbol, "quoteCurrency" | "providerCurrencyRaw" | "currencyInferred">;

/** A listing that does not exist yet records no currency. */
export const NO_LISTING_CURRENCY: ListingCurrency = { quoteCurrency: null, providerCurrencyRaw: null, currencyInferred: false };

export function sameListingCurrency(a: ListingCurrency, b: ListingCurrency): boolean {
  return a.quoteCurrency === b.quoteCurrency && a.providerCurrencyRaw === b.providerCurrencyRaw && a.currencyInferred === b.currencyInferred;
}

/**
 * Clears a currency an earlier build inferred from one user's trades (`currencyInferred` true),
 * keeping the listing's closes: until a provider or an admin states one, the listing has no
 * known currency. Moves `lastChangedAt`, so valuations built on the old unit are stale. Returns
 * whether it cleared one.
 */
export async function clearTradeInferredCurrency(db: Db, now: Date, marketSymbolId: string): Promise<boolean> {
  const cleared = await db.marketSymbol.updateMany({
    where: { id: marketSymbolId, currencyInferred: true },
    data: { quoteCurrency: null, providerCurrencyRaw: null, currencyInferred: false }
  });
  if (cleared.count > 0) await markListingChanged(db, marketSymbolId);
  return cleared.count > 0;
}

/** Records a failed fetch on the listing: NOT_FOUND at once, FAILING after repeated errors. */
export async function markListingFailure(
  db: Db,
  listing: Pick<MarketSymbol, "id" | "consecutiveFailures">,
  failure: { kind: "not_found" } | { kind: "error"; message: string },
  now: Date
) {
  const failures = listing.consecutiveFailures + 1;
  if (failure.kind === "not_found") {
    await db.marketSymbol.update({
      where: { id: listing.id },
      data: {
        status: MarketSymbolStatus.NOT_FOUND,
        consecutiveFailures: failures,
        lastFetchedAt: now,
        nextAttemptAt: listingBackoff(now, failures),
        lastError: "Provider reports no data for this symbol (delisted or renamed)"
      }
    });
    return;
  }
  const failing = failures >= FAILING_AFTER;
  await db.marketSymbol.update({
    where: { id: listing.id },
    data: {
      status: failing ? MarketSymbolStatus.FAILING : undefined,
      consecutiveFailures: failures,
      lastFetchedAt: now,
      nextAttemptAt: failing ? listingBackoff(now, failures - FAILING_AFTER + 1) : null,
      lastError: failure.message.slice(0, 500)
    }
  });
}

/**
 * The start of the latest successful full-history fetch for a listing, if recorded. A full fetch
 * whose answer another writer superseded is recorded as not full-history, so it never counts here.
 */
export async function lastFullFetchFrom(db: Db, marketSymbolId: string): Promise<LocalDate | null> {
  const row = await db.marketDataFetch.findFirst({
    where: { marketSymbolId, isFullHistory: true, outcome: MarketDataFetchOutcome.OK },
    orderBy: { startedAt: "desc" },
    select: { report: true }
  });
  const range = (row?.report as { range?: { from?: unknown } } | null)?.range;
  return typeof range?.from === "string" ? range.from : null;
}

export function requestKey(symbol: string, range: { from: LocalDate; to: LocalDate }): string {
  return `${symbol} ${range.from}..${range.to}`;
}

/** Days of overlap re-fetched on an incremental refresh. */
export const INCREMENTAL_OVERLAP_DAYS = 10;

export function incrementalFrom(historyTo: Date): LocalDate {
  return addDays(fromDbDate(historyTo), -INCREMENTAL_OVERLAP_DAYS);
}
