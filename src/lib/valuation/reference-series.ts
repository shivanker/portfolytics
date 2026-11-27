import type { PrismaClient } from "@prisma/client";
import type { LocalDate } from "@/lib/analytics/types";
import { daysBetween, eachDay, fromDbDate, toDbDate } from "@/lib/analytics/dates";
import { D, Decimal } from "@/lib/decimal";
import { normalizeQuoteUnit, PRICE_DECIMALS, SplitFactors } from "@/lib/valuation/fallback";
import { createFxResolver, majorCurrency, type FxResolver } from "@/lib/valuation/fx-resolver";
import { MARKET_FRESH_DAYS } from "@/lib/valuation/price-resolver";

export type BaseCurrencyPoint = { date: LocalDate; close: Decimal; stale: boolean };

/**
 * A listing's close on every calendar day from `from` to `to`, converted to `base` at that
 * day's ECB rate. Pure.
 *
 * - The latest close on or before each day is carried over weekends and holidays. Days before
 *   the first close, and days with no FX at all, are omitted.
 * - Closes are the stored raw tape, divided by the ratio of every provider split after the
 *   close up to `to`, so the whole series is in `to`'s units and a split inside the window does
 *   not read as a crash. With no split in the window this is the raw close.
 * - `stale` when the close is more than 5 days old or the FX rate is stale.
 */
export function buildBaseCurrencySeries(params: {
  closes: Array<{ date: LocalDate; close: Decimal }>;
  splits: Array<{ exDate: LocalDate; ratio: Decimal }>;
  quoteCurrency: string;
  base: string;
  fx: FxResolver;
  from: LocalDate;
  to: LocalDate;
}): BaseCurrencyPoint[] {
  const closes = [...params.closes].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const factors = new SplitFactors(params.splits.filter((s) => s.exDate <= params.to).map((s) => ({ date: s.exDate, ratio: s.ratio })));
  const quote = normalizeQuoteUnit(params.quoteCurrency);
  const points: BaseCurrencyPoint[] = [];
  let index = -1;
  for (const date of eachDay(params.from, params.to)) {
    while (index + 1 < closes.length && closes[index + 1].date <= date) index += 1;
    if (index < 0) continue;
    const { date: closeDate, close } = closes[index];
    const adjusted = close.div(factors.after(closeDate));
    const converted = params.fx.convert(adjusted, quote, params.base, date);
    if (!converted) continue;
    points.push({
      date,
      close: converted.value.toDecimalPlaces(PRICE_DECIMALS),
      stale: converted.stale || daysBetween(closeDate, date) > MARKET_FRESH_DAYS
    });
  }
  return points;
}

/** Daily, calendar-filled close of a listing converted to `base`; used for benchmarks by WP3. */
export async function loadBaseCurrencySeries(
  prisma: PrismaClient,
  marketSymbolId: string,
  base: string,
  from: LocalDate,
  to: LocalDate
): Promise<BaseCurrencyPoint[]> {
  if (from > to) return [];
  const listing = await prisma.marketSymbol.findUnique({ where: { id: marketSymbolId }, select: { quoteCurrency: true } });
  if (!listing?.quoteCurrency) return [];
  const fromDb = toDbDate(from);
  const toDb = toDbDate(to);
  const currencies = [...new Set([majorCurrency(listing.quoteCurrency), majorCurrency(base)])].filter((c) => c !== "EUR");

  const [opening, window, splits, fxRows] = await Promise.all([
    prisma.marketPrice.findFirst({
      where: { marketSymbolId, date: { lte: fromDb } },
      orderBy: { date: "desc" },
      select: { date: true, close: true }
    }),
    prisma.marketPrice.findMany({
      where: { marketSymbolId, date: { gt: fromDb, lte: toDb } },
      orderBy: { date: "asc" },
      select: { date: true, close: true }
    }),
    prisma.marketSplit.findMany({ where: { marketSymbolId, exDate: { lte: toDb } }, select: { exDate: true, numerator: true, denominator: true } }),
    currencies.length
      ? prisma.fxRate.findMany({
          where: { base: "EUR", quote: { in: currencies }, date: { lte: toDb } },
          select: { date: true, quote: true, rate: true }
        })
      : Promise.resolve([])
  ]);

  const closes = [...(opening ? [opening] : []), ...window].map((row) => ({ date: fromDbDate(row.date), close: D(row.close) }));
  return buildBaseCurrencySeries({
    closes,
    splits: splits
      .filter((s) => !D(s.denominator).isZero())
      .map((s) => ({ exDate: fromDbDate(s.exDate), ratio: D(s.numerator).div(D(s.denominator)) })),
    quoteCurrency: listing.quoteCurrency,
    base,
    fx: createFxResolver(fxRows.map((row) => ({ date: fromDbDate(row.date), quote: row.quote, rate: D(row.rate) })), "EUR"),
    from,
    to
  });
}
