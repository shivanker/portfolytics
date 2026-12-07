/**
 * Live exchange rates (WP31; docs/PLAN.md "WP31" design decision 8): the newest rate the price
 * provider reports for each needed currency against the euro, from its pair `EUR<CCY>=X`, kept in
 * `LiveFxRate`, one row per currency, as units of the currency per euro (as `FxRate` stores the
 * European Central Bank's daily rates). A live rate is never a daily rate: it is never written to
 * `FxRate`, and the valuation uses it only on its valuation date (`src/lib/valuation/live-fx.ts`).
 *
 * Every refresh asks for every needed currency's pair (`neededFxCurrencies`), never only the user's
 * own currencies, so the request says nothing about the user. Pence are never asked as a pair.
 */
import { Prisma, type PrismaClient } from "@prisma/client";
import { toLocalDate } from "@/lib/analytics/dates";
import type { Decimal } from "@/lib/decimal";
import { D } from "@/lib/decimal";
import { newestPerKey, QUOTE_CLOCK_SKEW_MS, storedProviderPrice } from "@/lib/market-data/quotes";
import type { ProviderQuote } from "@/lib/market-data/providers/types";
import { FX_PAIR_SHAPE, isProviderInstant } from "@/lib/market-data/providers/yahoo";

/** A pair's trading day, as the provider describes it (every pair probed answered with the London day). */
export const LIVE_FX_DAY_ZONE = "Europe/London";
/** The shape of a pair symbol `fxPairSymbol` builds; the provider adapter sends nothing else that is not a ticker. */
export const FX_PAIR_SYMBOL = FX_PAIR_SHAPE;
/** Minor units that are never asked as a pair (their major currency is asked instead). */
const NEVER_PAIRED = new Set(["EUR", "GBX"]);

/** The provider's pair symbol for one major currency against the euro: "USD" → "EURUSD=X". Throws for EUR, GBX, or anything not three upper-case letters. */
export function fxPairSymbol(currency: string): string {
  if (!/^[A-Z]{3}$/.test(currency) || NEVER_PAIRED.has(currency)) throw new Error("Not a currency that has a live pair against the euro");
  return `EUR${currency}=X`;
}

/** The currency of a pair symbol, or null when it is not one. */
export function pairCurrency(symbol: string): string | null {
  if (!FX_PAIR_SYMBOL.test(symbol)) return null;
  const currency = symbol.slice(3, 6);
  return NEVER_PAIRED.has(currency) ? null : currency;
}

export type LiveFxWrite = { quote: string; answer: ProviderQuote; fetchedAt: Date; fetchId: string | null };
export type LiveFxRow = { quote: string; rate: Decimal; quotedAt: Date; sessionEnd: Date; fetchedAt: Date; fetchId: string | null };
export const LIVE_FX_DROPS = ["BAD_PRICE", "BAD_TIME", "WRONG_CURRENCY", "NO_SESSION", "OTHER_SESSION", "FUTURE_TIME"] as const;
export type LiveFxDrop = (typeof LIVE_FX_DROPS)[number];

/**
 * Pure: the row a pair's answer becomes, or why it is dropped. In order: the answer states the
 * pair's own currency (`WRONG_CURRENCY`); its price is positive, finite, and cleaned as closes are
 * (`BAD_PRICE`); its trade time is a usable instant (`BAD_TIME`, `providerInstant`); it names its
 * trading day's end (a usable instant) and the trade falls on that London day
 * (`NO_SESSION`, `OTHER_SESSION`: a stray weekend tick with Friday's day is dropped); the trade is no
 * more than `QUOTE_CLOCK_SKEW_MS` after the fetch (`FUTURE_TIME`). No delayed flag: pair times were
 * seconds old in every probe.
 */
export function liveFxRow(write: LiveFxWrite): { row: LiveFxRow } | { dropped: LiveFxDrop } {
  const { answer, fetchedAt } = write;
  if (answer.currencyRaw !== write.quote) return { dropped: "WRONG_CURRENCY" };
  const rate = storedProviderPrice(answer.price, answer.priceHint);
  if (!rate) return { dropped: "BAD_PRICE" };
  if (!isProviderInstant(answer.quotedAt)) return { dropped: "BAD_TIME" };
  if (!isProviderInstant(answer.sessionEnd)) return { dropped: "NO_SESSION" };
  if (toLocalDate(answer.quotedAt, LIVE_FX_DAY_ZONE) !== toLocalDate(answer.sessionEnd, LIVE_FX_DAY_ZONE)) return { dropped: "OTHER_SESSION" };
  if (answer.quotedAt.getTime() - fetchedAt.getTime() > QUOTE_CLOCK_SKEW_MS) return { dropped: "FUTURE_TIME" };
  return { row: { quote: write.quote, rate, quotedAt: answer.quotedAt, sessionEnd: answer.sessionEnd, fetchedAt, fetchId: write.fetchId } };
}

type StoredRate = { quote: string; rate: Prisma.Decimal; quotedAt: Date; sessionEnd: Date };

/** Whether a kept row differs from the stored one in a field the fingerprint reads (never the fetch time). */
function rateChanged(row: LiveFxRow, stored: StoredRate | undefined): boolean {
  if (!stored) return true;
  return !row.rate.eq(D(stored.rate.toString())) || row.quotedAt.getTime() !== stored.quotedAt.getTime() || row.sessionEnd.getTime() !== stored.sessionEnd.getTime();
}

/**
 * As `storeQuotes`: one upsert of the kept rows that never replaces a newer trade, with `changed`
 * counting rows whose fingerprinted fields moved. A dropped answer updates only `fetchedAt` (and
 * `fetchId`) of an existing row, so the pair is not asked again within its gap.
 */
export async function storeLiveFx(
  db: Prisma.TransactionClient | PrismaClient,
  writes: readonly LiveFxWrite[]
): Promise<{ stored: number; changed: number; dropped: Record<LiveFxDrop, number> }> {
  const dropped = Object.fromEntries(LIVE_FX_DROPS.map((kind) => [kind, 0])) as Record<LiveFxDrop, number>;
  const kept: LiveFxRow[] = [];
  const touched: LiveFxWrite[] = [];
  for (const write of writes) {
    const result = liveFxRow(write);
    if ("dropped" in result) {
      dropped[result.dropped] += 1;
      touched.push(write);
    } else kept.push(result.row);
  }
  const rows = newestPerKey(kept, (row) => row.quote);
  const keptQuotes = new Set(rows.map((row) => row.quote));
  const onlyTouched = [...new Map(touched.filter((write) => !keptQuotes.has(write.quote)).map((write) => [write.quote, write])).values()].sort((a, b) =>
    a.quote < b.quote ? -1 : a.quote > b.quote ? 1 : 0
  );
  let stored = 0;
  let changed = 0;
  if (rows.length > 0) {
    const quotes = rows.map((row) => row.quote);
    const existing = await db.$queryRaw<StoredRate[]>(Prisma.sql`
      SELECT "quote", "rate", "quotedAt", "sessionEnd" FROM "LiveFxRate" WHERE "quote" = ANY(${quotes}::text[]) ORDER BY "quote" FOR UPDATE`);
    const storedByQuote = new Map(existing.map((row) => [row.quote, row]));
    changed = rows.filter((row) => {
      const previous = storedByQuote.get(row.quote);
      return (!previous || row.quotedAt.getTime() >= previous.quotedAt.getTime()) && rateChanged(row, previous);
    }).length;
    stored = await db.$executeRaw(Prisma.sql`
      INSERT INTO "LiveFxRate" ("quote", "rate", "quotedAt", "sessionEnd", "fetchedAt", "fetchId")
      SELECT v.quote, v.rate::numeric, (v.quoted::timestamptz AT TIME ZONE 'UTC'), (v.session_end::timestamptz AT TIME ZONE 'UTC'),
             (v.fetched::timestamptz AT TIME ZONE 'UTC'), NULLIF(v.fetch_id, '')
      FROM unnest(
        ${quotes}::text[],
        ${rows.map((row) => row.rate.toFixed())}::text[],
        ${rows.map((row) => row.quotedAt.toISOString())}::text[],
        ${rows.map((row) => row.sessionEnd.toISOString())}::text[],
        ${rows.map((row) => row.fetchedAt.toISOString())}::text[],
        ${rows.map((row) => row.fetchId ?? "")}::text[]
      ) AS v(quote, rate, quoted, session_end, fetched, fetch_id)
      ON CONFLICT ("quote") DO UPDATE SET
        "rate" = EXCLUDED."rate", "quotedAt" = EXCLUDED."quotedAt", "sessionEnd" = EXCLUDED."sessionEnd",
        "fetchedAt" = EXCLUDED."fetchedAt", "fetchId" = EXCLUDED."fetchId"
      WHERE EXCLUDED."quotedAt" >= "LiveFxRate"."quotedAt"`);
  }
  if (onlyTouched.length > 0) {
    await db.$executeRaw(Prisma.sql`
      UPDATE "LiveFxRate" AS r SET "fetchedAt" = (v.fetched::timestamptz AT TIME ZONE 'UTC'), "fetchId" = NULLIF(v.fetch_id, '')
      FROM unnest(
        ${onlyTouched.map((write) => write.quote)}::text[],
        ${onlyTouched.map((write) => write.fetchedAt.toISOString())}::text[],
        ${onlyTouched.map((write) => write.fetchId ?? "")}::text[]
      ) AS v(quote, fetched, fetch_id)
      WHERE r."quote" = v.quote AND r."fetchedAt" < (v.fetched::timestamptz AT TIME ZONE 'UTC')`);
  }
  return { stored, changed, dropped };
}
