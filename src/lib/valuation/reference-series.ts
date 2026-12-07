import type { PrismaClient } from "@prisma/client";
import type { LocalDate } from "@/lib/analytics/types";
import { daysBetween, eachDay, fromDbDate, toDbDate } from "@/lib/analytics/dates";
import { D, Decimal } from "@/lib/decimal";
import { normalizeQuoteUnit, PRICE_DECIMALS, SplitFactors } from "@/lib/valuation/fallback";
import { createFxResolver, majorCurrency, type FxResolver } from "@/lib/valuation/fx-resolver";
import { listingCurrencyOrigin } from "@/lib/market-data/store";
import { decideQuote, type ValuationQuote } from "@/lib/valuation/live-quote";
import type { ValuationLiveRate } from "@/lib/valuation/live-fx";
import type { LiveFxUse } from "@/lib/valuation/snapshot";
import { MARKET_FRESH_DAYS } from "@/lib/valuation/market-fresh";

/**
 * The live inputs a valuation-date point used (WP31): the listing's quote it was priced from (null
 * when the carried close was used), and each live euro leg its conversion used (EUR never appears;
 * empty when it converted at daily rates; in currency order, as a build's `liveFx`), with the
 * listing currency the point was converted from (`currency`, as the conversion read it: "GBX" for
 * pence). Set only on a point that used at least one. A mark of the point is built from this alone,
 * never from a second read of the listing, whose shared currency a full fetch may change meanwhile.
 */
export type BaseCurrencyLiveUse = {
  quote: { quotedAt: Date; sessionEnd: Date | null; delayed: boolean } | null;
  rates: LiveFxUse[];
  currency: string;
};

export type BaseCurrencyPoint = { date: LocalDate; close: Decimal; stale: boolean; live?: BaseCurrencyLiveUse };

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
 * - With `live` (WP31), on its valuation date the listing's live quote replaces the carried close
 *   under the holdings' rule (`decideQuote`, with the listing's stored splits), so a benchmark is
 *   compared at the same time as the portfolio; `fx` then carries the build's live rates
 *   (`createFxResolver` with sealed live options), applied as the build applied them. That point
 *   reports what it used (`live`: its quote, and each leg of `live.rates` its conversion used).
 */
export function buildBaseCurrencySeries(params: {
  closes: Array<{ date: LocalDate; close: Decimal }>;
  splits: Array<{ exDate: LocalDate; ratio: Decimal }>;
  quoteCurrency: string;
  base: string;
  fx: FxResolver;
  from: LocalDate;
  to: LocalDate;
  live?: { valuationDate: LocalDate; quote: ValuationQuote | null; providerCurrency: boolean; rates?: readonly LiveFxUse[] };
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
    const live = params.live && date === params.live.valuationDate
      ? decideQuote({
          date,
          valuationDate: params.live.valuationDate,
          quote: params.live.quote,
          lastClose: { date: closeDate, close },
          listingCurrency: quote,
          providerCurrency: params.live.providerCurrency,
          splitFactor: (a, b) => factors.after(a).div(factors.after(b))
        })
      : null;
    // A live price is in `date`'s units; the series is in `to`'s, which are `date`'s on the valuation date.
    const adjusted = live?.use ? live.price.div(factors.after(date)) : close.div(factors.after(closeDate));
    const converted = params.fx.convert(adjusted, quote, params.base, date);
    if (!converted) continue;
    const point: BaseCurrencyPoint = {
      date,
      close: converted.value.toDecimalPlaces(PRICE_DECIMALS),
      stale: converted.stale || daysBetween(live?.use ? live.sessionDate : closeDate, date) > MARKET_FRESH_DAYS
    };
    if (params.live && date === params.live.valuationDate) {
      const used = liveUse(params, quote, date, live?.use ? params.live.quote : null);
      if (used) point.live = used;
    }
    points.push(point);
  }
  return points;
}

/** What a valuation-date point used live: the quote it was priced from, and the legs of a live conversion. */
function liveUse(
  params: { base: string; fx: FxResolver; live?: { rates?: readonly LiveFxUse[] } },
  quoteCurrency: string,
  date: LocalDate,
  quote: ValuationQuote | null
): BaseCurrencyLiveUse | null {
  const legs = [...new Set([majorCurrency(quoteCurrency), majorCurrency(params.base)])].filter((currency) => currency !== "EUR").sort();
  const convertedLive = legs.length > 0 && params.fx.rate(quoteCurrency, params.base, date)?.source === "LIVE";
  const byCurrency = new Map((params.live?.rates ?? []).map((use) => [use.currency, use]));
  const rates = convertedLive ? legs.flatMap((currency) => (byCurrency.has(currency) ? [byCurrency.get(currency)!] : [])) : [];
  if (!quote && rates.length === 0) return null;
  return { quote: quote ? { quotedAt: quote.quotedAt, sessionEnd: quote.sessionEnd, delayed: quote.delayed } : null, rates, currency: quoteCurrency };
}

/**
 * What a benchmark's valuation-date point may use (WP31): the stored build's valuation date and
 * zone, the live euro rates the build converted at (its summary's `liveFx`), and when the build was
 * stored. The point converts at those rates only, never at a newer `LiveFxRate` row, so it and the
 * portfolio's figures convert at the same rates. The build already decided them, so they are not
 * decided again against a daily rate stored after the build (`createFxResolver` with `sealed`): a
 * cross is live when every leg that is not EUR is among them, as `SimpleFx`'s overlay decides for
 * the services' cash. It takes the listing's stored quote only when that quote traded no later than
 * `builtAt`, so it is never a later price than the build could have seen. Otherwise the point is
 * the last close, as on any other day.
 */
export type BaseCurrencySeriesLive = { valuationDate: LocalDate; timeZone: string; rates: readonly LiveFxUse[]; builtAt: Date };

/**
 * Daily, calendar-filled close of a listing converted to `base`; used for benchmarks by WP3. With
 * `live` and `to` its valuation date (WP31), the last day takes the listing's live quote and the
 * build's live rates by the holdings' rules (`BaseCurrencySeriesLive`), and reports which of them it
 * used (`BaseCurrencyPoint.live`).
 */
export async function loadBaseCurrencySeries(
  prisma: PrismaClient,
  marketSymbolId: string,
  base: string,
  from: LocalDate,
  to: LocalDate,
  opts: { live?: BaseCurrencySeriesLive } = {}
): Promise<BaseCurrencyPoint[]> {
  if (from > to) return [];
  const listing = await prisma.marketSymbol.findUnique({ where: { id: marketSymbolId }, select: { quoteCurrency: true, providerCurrencyRaw: true, currencyInferred: true } });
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
  const fxRowList = fxRows.map((row) => ({ date: fromDbDate(row.date), quote: row.quote, rate: D(row.rate) }));
  const live = opts.live && opts.live.valuationDate === to ? opts.live : null;
  let quote: ValuationQuote | null = null;
  const liveRates = new Map<string, ValuationLiveRate>();
  if (live) {
    const quoteRow = await prisma.marketQuote.findUnique({ where: { marketSymbolId } });
    if (quoteRow && quoteRow.quotedAt.getTime() <= live.builtAt.getTime()) {
      quote = {
        marketSymbolId,
        price: D(quoteRow.price),
        currencyRaw: quoteRow.currencyRaw,
        quotedAt: quoteRow.quotedAt,
        sessionDate: fromDbDate(quoteRow.sessionDate),
        sessionEnd: quoteRow.sessionEnd,
        delayed: quoteRow.delayed
      };
    }
    for (const use of live.rates) liveRates.set(use.currency, { quote: use.currency, rate: D(use.perEuro), quotedAt: new Date(use.quotedAt), sessionEnd: new Date(use.sessionEnd) });
  }
  return buildBaseCurrencySeries({
    closes,
    splits: splits
      .filter((s) => !D(s.denominator).isZero())
      .map((s) => ({ exDate: fromDbDate(s.exDate), ratio: D(s.numerator).div(D(s.denominator)) })),
    quoteCurrency: listing.quoteCurrency,
    base,
    fx: createFxResolver(fxRowList, "EUR", [], live ? { rates: liveRates, valuationDate: live.valuationDate, timeZone: live.timeZone, sealed: true } : undefined),
    from,
    to,
    ...(live ? { live: { valuationDate: live.valuationDate, quote, providerCurrency: listingCurrencyOrigin(listing) === "provider", rates: live.rates } } : {})
  });
}
