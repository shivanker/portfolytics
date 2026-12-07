/**
 * Live quotes (WP31; docs/PLAN.md "WP31", docs/ARCHITECTURE.md "Live Quotes and Rates"): the newest
 * regular-session trade the price provider reports for a listing, kept in `MarketQuote`, one row per
 * listing, overwritten by a newer trade. A quote is never a close: it is never written to
 * `MarketPrice`, and nothing that judges a listing (the cross-check, resolution, the listing review)
 * reads it. The valuation uses it only on its valuation date (`src/lib/valuation/live-quote.ts`).
 *
 * Quotes come from the page-open top-up's multi-listing answer (`top-up.ts`), never from the cron.
 * Everything here is shared reference data: a listing id, a price, and times.
 */
import { Prisma, type PrismaClient } from "@prisma/client";
import { fromDbDate, toLocalDate } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import { D, type Decimal } from "@/lib/decimal";
import { cleanClose, isProviderInstant, MAX_SESSION_MS, providerInstant, SESSION_SETTLE_MS } from "@/lib/market-data/providers/yahoo";
import type { ProviderQuote } from "@/lib/market-data/providers/types";

/** A quote fetched while its session is open and at least this long after its trade is "delayed". */
export const QUOTE_DELAYED_AFTER_MS = 10 * 60_000;
/** A trade time more than this after its fetch is refused (clock error). */
export const QUOTE_CLOCK_SKEW_MS = 5 * 60_000;
/** Decimal places a stored price may have (`Decimal(24, 10)`). */
const STORED_PLACES = 10;
/** A stored price stays below this (`Decimal(24, 10)` has 14 integer digits). */
const STORED_LIMIT = D("1e14");

export type QuoteWrite = { marketSymbolId: string; quote: ProviderQuote; fetchedAt: Date; fetchId: string | null };
export type MarketQuoteRow = {
  marketSymbolId: string;
  price: Decimal;
  currencyRaw: string | null;
  quotedAt: Date;
  sessionDate: LocalDate;
  sessionEnd: Date | null;
  delayed: boolean;
  fetchedAt: Date;
  fetchId: string | null;
};
export const QUOTE_DROPS = ["BAD_PRICE", "BAD_TIME", "NO_TIME_ZONE", "NO_SESSION", "OTHER_SESSION", "FUTURE_TIME"] as const;
export type QuoteDrop = (typeof QUOTE_DROPS)[number];

/**
 * A provider price as it is stored: positive and finite, cleaned as closes are (`cleanClose` with
 * `max(priceHint + 4, 6)` places, at most the column's 10), and inside the column's range; null
 * otherwise. Shared by quotes and live rates.
 */
export function storedProviderPrice(text: string, priceHint: number | null): Decimal | null {
  let price: Decimal;
  try {
    price = D(text);
  } catch {
    return null;
  }
  if (!price.isFinite() || price.lte(0)) return null;
  const places = Math.min(Math.max((priceHint ?? 2) + 4, 6), STORED_PLACES);
  const cleaned = D(cleanClose(price, places));
  if (cleaned.lte(0) || cleaned.gte(STORED_LIMIT)) return null;
  return cleaned;
}

function validZone(zone: string | null): string | null {
  if (!zone) return null;
  try {
    toLocalDate(new Date(0), zone);
    return zone;
  } catch {
    return null;
  }
}

/**
 * Pure: the row a provider quote becomes, or why it is dropped. `storedTimeZone` is the listing's
 * `exchangeTimezone`. The rules, in order:
 *
 * - price: positive, finite, cleaned as closes are (`BAD_PRICE`);
 * - time: the trade time is a usable instant (`BAD_TIME`, `providerInstant`: an invalid Date passes
 *   every comparison below and throws when stored, which would roll back the whole answer);
 * - time zone: the answer's, else the listing's stored zone (`NO_TIME_ZONE`);
 * - session: the answer names its session's end as a usable instant (`NO_SESSION`; a start that is
 *   not one counts as none), and the trade is that session's:
 *   at or after the period's start (`ProviderQuote.sessionStart`, the instant from which the chart
 *   parser holds the session's bar back) and less than `MAX_SESSION_MS` plus `SESSION_SETTLE_MS`
 *   after it (`OTHER_SESSION`). The session is named by its start's exchange-local date, as the
 *   parser names the session it holds back, so a session that ends on the next local date keeps
 *   its own date and its stored close later wins over its quote (the valuation's `NOT_NEWER`). This
 *   keeps a late report (a London trade reported after the close, a fund's evening price) on its
 *   session, and drops an answer whose period is today's session while its price is the previous
 *   session's, whose close is stored;
 * - time: the trade is no more than `QUOTE_CLOCK_SKEW_MS` after the fetch (`FUTURE_TIME`).
 *
 * It is `delayed` when fetched before its session's end and `QUOTE_DELAYED_AFTER_MS` or more after
 * its trade (a delayed feed, or no trade since).
 */
export function quoteRow(write: QuoteWrite, storedTimeZone: string | null): { row: MarketQuoteRow } | { dropped: QuoteDrop } {
  const { quote, fetchedAt } = write;
  const price = storedProviderPrice(quote.price, quote.priceHint);
  if (!price) return { dropped: "BAD_PRICE" };
  if (!isProviderInstant(quote.quotedAt)) return { dropped: "BAD_TIME" };
  const zone = validZone(quote.exchangeTimezone) ?? validZone(storedTimeZone);
  if (!zone) return { dropped: "NO_TIME_ZONE" };
  if (!isProviderInstant(quote.sessionEnd)) return { dropped: "NO_SESSION" };
  const start = providerInstant(isProviderInstant(quote.sessionStart) ? quote.sessionStart.getTime() : quote.sessionEnd.getTime() - MAX_SESSION_MS)?.getTime();
  if (start === undefined) return { dropped: "NO_SESSION" };
  const traded = quote.quotedAt.getTime();
  if (traded < start || traded >= start + MAX_SESSION_MS + SESSION_SETTLE_MS) return { dropped: "OTHER_SESSION" };
  const sessionDate = toLocalDate(new Date(start), zone);
  if (quote.quotedAt.getTime() - fetchedAt.getTime() > QUOTE_CLOCK_SKEW_MS) return { dropped: "FUTURE_TIME" };
  const delayed = fetchedAt.getTime() < quote.sessionEnd.getTime() && fetchedAt.getTime() - quote.quotedAt.getTime() >= QUOTE_DELAYED_AFTER_MS;
  return {
    row: {
      marketSymbolId: write.marketSymbolId,
      price,
      currencyRaw: quote.currencyRaw,
      quotedAt: quote.quotedAt,
      sessionDate,
      sessionEnd: quote.sessionEnd,
      delayed,
      fetchedAt,
      fetchId: write.fetchId
    }
  };
}

function noDrops<K extends string>(kinds: readonly K[]): Record<K, number> {
  return Object.fromEntries(kinds.map((kind) => [kind, 0])) as Record<K, number>;
}

/** The newest trade per key: a newer trade replaces an older one, and of two equal trades the later write wins. */
export function newestPerKey<T extends { quotedAt: Date }>(rows: readonly T[], key: (row: T) => string): T[] {
  const byKey = new Map<string, T>();
  for (const row of rows) {
    const existing = byKey.get(key(row));
    if (!existing || row.quotedAt.getTime() >= existing.quotedAt.getTime()) byKey.set(key(row), row);
  }
  return [...byKey.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, row]) => row);
}

type StoredQuote = { marketSymbolId: string; price: Prisma.Decimal; currencyRaw: string | null; quotedAt: Date; sessionDate: Date; sessionEnd: Date | null; delayed: boolean };

/** Whether a kept row differs from the stored one in a field the fingerprint reads (never the fetch time or audit id). */
function quoteChanged(row: MarketQuoteRow, stored: StoredQuote | undefined): boolean {
  if (!stored) return true;
  return (
    !row.price.eq(D(stored.price.toString())) ||
    row.currencyRaw !== stored.currencyRaw ||
    row.quotedAt.getTime() !== stored.quotedAt.getTime() ||
    row.sessionDate !== fromDbDate(stored.sessionDate) ||
    (row.sessionEnd?.getTime() ?? null) !== (stored.sessionEnd?.getTime() ?? null) ||
    row.delayed !== stored.delayed
  );
}

/**
 * Upserts each kept row in one statement; a row never replaces a newer trade
 * (`ON CONFLICT … DO UPDATE … WHERE excluded."quotedAt" >= "MarketQuote"."quotedAt"`), and an
 * answer repeating the stored trade only moves `fetchedAt` and `fetchId`. `changed` counts rows
 * whose fingerprinted fields differ from what was stored. Run it inside the transaction that
 * records the answer: the stored rows are locked first, in id order.
 */
export async function storeQuotes(
  db: Prisma.TransactionClient | PrismaClient,
  writes: readonly QuoteWrite[],
  storedTimeZones: ReadonlyMap<string, string | null> = new Map()
): Promise<{ stored: number; changed: number; dropped: Record<QuoteDrop, number> }> {
  const dropped = noDrops(QUOTE_DROPS);
  const kept: MarketQuoteRow[] = [];
  for (const write of writes) {
    const result = quoteRow(write, storedTimeZones.get(write.marketSymbolId) ?? null);
    if ("dropped" in result) dropped[result.dropped] += 1;
    else kept.push(result.row);
  }
  const rows = newestPerKey(kept, (row) => row.marketSymbolId);
  if (rows.length === 0) return { stored: 0, changed: 0, dropped };
  const ids = rows.map((row) => row.marketSymbolId);
  const existing = await db.$queryRaw<StoredQuote[]>(Prisma.sql`
    SELECT "marketSymbolId", "price", "currencyRaw", "quotedAt", "sessionDate", "sessionEnd", "delayed"
    FROM "MarketQuote" WHERE "marketSymbolId" = ANY(${ids}::text[]) ORDER BY "marketSymbolId" FOR UPDATE`);
  const storedById = new Map(existing.map((row) => [row.marketSymbolId, row]));
  const applied = rows.filter((row) => {
    const stored = storedById.get(row.marketSymbolId);
    return !stored || row.quotedAt.getTime() >= stored.quotedAt.getTime();
  });
  const changed = applied.filter((row) => quoteChanged(row, storedById.get(row.marketSymbolId))).length;
  const stored = await db.$executeRaw(Prisma.sql`
    INSERT INTO "MarketQuote" ("marketSymbolId", "price", "currencyRaw", "quotedAt", "sessionDate", "sessionEnd", "delayed", "fetchedAt", "fetchId")
    SELECT v.id, v.price::numeric, NULLIF(v.currency, ''), (v.quoted::timestamptz AT TIME ZONE 'UTC'), v.session::date,
           (NULLIF(v.session_end, '')::timestamptz AT TIME ZONE 'UTC'), v.delayed, (v.fetched::timestamptz AT TIME ZONE 'UTC'), NULLIF(v.fetch_id, '')
    FROM unnest(
      ${ids}::text[],
      ${rows.map((row) => row.price.toFixed())}::text[],
      ${rows.map((row) => row.currencyRaw ?? "")}::text[],
      ${rows.map((row) => row.quotedAt.toISOString())}::text[],
      ${rows.map((row) => row.sessionDate)}::text[],
      ${rows.map((row) => row.sessionEnd?.toISOString() ?? "")}::text[],
      ${rows.map((row) => row.delayed)}::boolean[],
      ${rows.map((row) => row.fetchedAt.toISOString())}::text[],
      ${rows.map((row) => row.fetchId ?? "")}::text[]
    ) AS v(id, price, currency, quoted, session, session_end, delayed, fetched, fetch_id)
    ON CONFLICT ("marketSymbolId") DO UPDATE SET
      "price" = EXCLUDED."price", "currencyRaw" = EXCLUDED."currencyRaw", "quotedAt" = EXCLUDED."quotedAt",
      "sessionDate" = EXCLUDED."sessionDate", "sessionEnd" = EXCLUDED."sessionEnd", "delayed" = EXCLUDED."delayed",
      "fetchedAt" = EXCLUDED."fetchedAt", "fetchId" = EXCLUDED."fetchId"
    WHERE EXCLUDED."quotedAt" >= "MarketQuote"."quotedAt"`);
  return { stored, changed, dropped };
}
