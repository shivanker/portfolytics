/**
 * FX storage (TECH_PLAN 2.6): ECB reference rates from Frankfurter, stored EUR based with no
 * cross-rate rounding. The valuation engine derives crosses at read time; this module also
 * has a small lookup for the resolution cross-check.
 */
import { MarketDataFetchOutcome, type PrismaClient } from "@prisma/client";
import { addDays, fromDbDate, todayIn, toDbDate } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import { D, type Decimal } from "@/lib/decimal";
import { majorCurrency } from "@/lib/market-data/currency";
import { earliestNeededFrom } from "@/lib/market-data/needs";
import type { FxProvider } from "@/lib/market-data/providers/types";
import { fetchOutcome, recordFetch, TRANSACTION_OPTIONS, type Db } from "@/lib/market-data/store";

export const FX_SOURCE = "frankfurter-ecb";
export const FX_BASE = "EUR";
/** Days re-fetched before the newest stored rate on an incremental run. */
export const FX_OVERLAP_DAYS = 5;
/** Days before the earliest need that a first fill starts. */
export const BACKFILL_LEAD_DAYS = 30;
/** A rate older than this is not used by the resolution cross-check. */
export const FX_MAX_CARRY_DAYS = 7;

export type FxRefreshReport = {
  currencies: string[];
  missing: string[];
  range: { from: LocalDate; to: LocalDate } | null;
  full: boolean;
  rowsWritten: number;
  changed: boolean;
  rateLimited: boolean;
  error: string | null;
};

/**
 * Major currencies the stored data needs, EUR excluded (it is the base): the listings' quote
 * currencies and the currencies import commits recorded (`FxCurrencyNeed`: transaction,
 * account, and base currencies). Shared data only; no user's rows are read.
 */
export async function neededFxCurrencies(db: Db): Promise<string[]> {
  const [listings, needs] = await Promise.all([
    db.marketSymbol.findMany({ where: { quoteCurrency: { not: null } }, select: { quoteCurrency: true }, distinct: ["quoteCurrency"] }),
    db.fxCurrencyNeed.findMany({ select: { currency: true } })
  ]);
  const codes = new Set<string>(["GBP"]);
  for (const value of [...listings.map((row) => row.quoteCurrency), ...needs.map((row) => row.currency)]) {
    if (!value || !value.trim()) continue;
    codes.add(majorCurrency(value.trim()));
  }
  codes.delete(FX_BASE);
  return [...codes].filter((code) => /^[A-Z]{3}$/.test(code)).sort();
}

/** Currencies the newest successful Frankfurter fetch said it does not publish. */
async function recentlyMissing(db: Db, now: Date): Promise<Set<string>> {
  const row = await db.marketDataFetch.findFirst({
    where: { provider: "frankfurter", outcome: MarketDataFetchOutcome.OK, startedAt: { gte: new Date(now.getTime() - 30 * 86_400_000) } },
    orderBy: { startedAt: "desc" },
    select: { report: true }
  });
  const missing = (row?.report as { missingQuotes?: unknown } | null)?.missingQuotes;
  return new Set(Array.isArray(missing) ? missing.filter((value): value is string => typeof value === "string") : []);
}

/**
 * For each currency, the earliest start of a successful full-range FX fetch that asked for it:
 * the provider was asked for everything from that day, so a currency whose stored rates begin
 * later has no earlier rates to give (it began publishing later). A full fetch's report names
 * its range and quotes; a report written before it named its quotes gives them through the
 * request key (`EUR-><quotes> <from>..<to>`). Fetch rows are kept (pruning clears only bodies).
 */
async function fullFetchCoverage(db: Db): Promise<Map<string, LocalDate>> {
  const rows = await db.marketDataFetch.findMany({
    where: { provider: "frankfurter", outcome: MarketDataFetchOutcome.OK, isFullHistory: true },
    select: { requestKey: true, report: true }
  });
  const covered = new Map<string, LocalDate>();
  for (const row of rows) {
    const report = row.report as { range?: { from?: unknown }; quotes?: unknown } | null;
    const from = typeof report?.range?.from === "string" ? report.range.from : null;
    if (!from || !/^\d{4}-\d{2}-\d{2}$/.test(from)) continue;
    const quotes = Array.isArray(report?.quotes)
      ? report.quotes.filter((value): value is string => typeof value === "string")
      : (/^EUR->([A-Z,]+) /.exec(row.requestKey)?.[1]?.split(",") ?? []);
    for (const quote of quotes) {
      const previous = covered.get(quote);
      if (!previous || from < previous) covered.set(quote, from);
    }
  }
  return covered;
}

/** Upserts EUR-based rows, inserting new ones and updating changed values. */
export async function writeFxRates(
  db: Db,
  rates: Array<{ date: LocalDate; quote: string; rate: string }>,
  fetchId: string,
  now: Date
): Promise<{ inserted: number; changed: number }> {
  if (rates.length === 0) return { inserted: 0, changed: 0 };
  const dates = rates.map((row) => row.date).sort();
  const existing = await db.fxRate.findMany({
    where: { source: FX_SOURCE, base: FX_BASE, quote: { in: [...new Set(rates.map((row) => row.quote))] }, date: { gte: toDbDate(dates[0]), lte: toDbDate(dates[dates.length - 1]) } },
    select: { quote: true, date: true, rate: true }
  });
  const stored = new Map(existing.map((row) => [`${row.quote}|${fromDbDate(row.date)}`, D(row.rate.toString())]));
  const toCreate = [];
  const toUpdate = [];
  for (const row of rates) {
    const previous = stored.get(`${row.quote}|${row.date}`);
    if (!previous) toCreate.push({ source: FX_SOURCE, base: FX_BASE, quote: row.quote, date: toDbDate(row.date), rate: row.rate, fetchId, fetchedAt: now });
    else if (!previous.eq(D(row.rate))) toUpdate.push(row);
  }
  const inserted = toCreate.length ? (await db.fxRate.createMany({ data: toCreate, skipDuplicates: true })).count : 0;
  for (const row of toUpdate) {
    await db.fxRate.update({
      where: { source_base_quote_date: { source: FX_SOURCE, base: FX_BASE, quote: row.quote, date: toDbDate(row.date) } },
      data: { rate: row.rate, fetchId, fetchedAt: now }
    });
  }
  return { inserted, changed: toUpdate.length };
}

/**
 * Fills FX gaps: the full range (earliest need − 30 days to today) when a needed currency has
 * no rows yet, or its stored rates begin more than `FX_MAX_CARRY_DAYS` after that range starts
 * (rates stored by resolution's narrower fetch, or a need an import lowered later), unless a
 * full fetch from that start already asked for it (`fullFetchCoverage`: the provider has nothing
 * earlier, so it is not asked again on every run). Otherwise from the newest stored date − 5
 * days. One request. The earliest need is the earliest `neededFrom` of any market link or
 * recorded currency. A full fetch's report records its range and quotes.
 */
export async function refreshFx(prisma: PrismaClient, fx: FxProvider, now: Date): Promise<FxRefreshReport> {
  const currencies = await neededFxCurrencies(prisma);
  const report: FxRefreshReport = { currencies, missing: [], range: null, full: false, rowsWritten: 0, changed: false, rateLimited: false, error: null };
  const earliest = await earliestNeededFrom(prisma);
  if (!earliest || currencies.length === 0) return report;

  const stored = await prisma.fxRate.groupBy({
    by: ["quote"],
    where: { source: FX_SOURCE, base: FX_BASE, quote: { in: currencies } },
    _min: { date: true },
    _max: { date: true }
  });
  const latestByQuote = new Map(stored.map((row) => [row.quote, row._max.date]));
  const earliestByQuote = new Map(stored.map((row) => [row.quote, row._min.date]));
  const unsupported = await recentlyMissing(prisma, now);
  const today = todayIn("UTC", now);
  const fullFrom = addDays(todayIn("UTC", earliest), -BACKFILL_LEAD_DAYS);
  const coverage = await fullFetchCoverage(prisma);
  const unfilled = currencies.filter((code) => {
    if (unsupported.has(code)) return false;
    const first = earliestByQuote.get(code);
    if (!first) return true;
    // Stored history begins after the needed range (allowing for weekends and holidays):
    // backfill, unless a full fetch from this start already asked for the currency.
    if (fromDbDate(first) <= addDays(fullFrom, FX_MAX_CARRY_DAYS)) return false;
    const covered = coverage.get(code);
    return !covered || covered > fullFrom;
  });
  let from: LocalDate;
  if (unfilled.length > 0 || latestByQuote.size === 0) {
    from = fullFrom;
    report.full = true;
  } else {
    const oldestLatest = [...latestByQuote.values()].filter((value): value is Date => !!value).map(fromDbDate).sort()[0];
    from = addDays(oldestLatest, -FX_OVERLAP_DAYS);
  }
  if (from > today) from = today;
  report.range = { from, to: today };

  const result = await fx.fetchRange({ from, to: today }, currencies);
  const key = `EUR->${currencies.join(",")} ${from}..${today}`;
  if (result.kind !== "ok") {
    report.rateLimited = result.rateLimited === true;
    report.error = result.message;
    await recordFetch(prisma, {
      provider: "frankfurter",
      requestKey: key,
      raw: result.raw,
      outcome: fetchOutcome({ kind: "error", rateLimited: result.rateLimited }, result.raw),
      errorMessage: result.message.slice(0, 500)
    });
    return report;
  }
  report.missing = result.missingQuotes ?? [];
  await prisma.$transaction(async (tx) => {
    const fetch = await recordFetch(tx, {
      provider: "frankfurter",
      requestKey: key,
      raw: result.raw,
      outcome: MarketDataFetchOutcome.OK,
      isFullHistory: report.full,
      report: { range: { from, to: today }, quotes: currencies, missingQuotes: report.missing, rates: result.rates.length }
    });
    const written = await writeFxRates(tx, result.rates, fetch.id, now);
    report.rowsWritten = written.inserted + written.changed;
    report.changed = report.rowsWritten > 0;
    await tx.marketDataFetch.update({ where: { id: fetch.id }, data: { rowsWritten: report.rowsWritten } });
  }, TRANSACTION_OPTIONS);
  return report;
}

/** Units of `to` per one unit of `from` (major currencies) on or before a date, from EUR rows. */
export type EcbLookup = (from: string, to: string, date: LocalDate) => Decimal | null;

export function createEcbLookup(rows: Array<{ date: LocalDate; quote: string; rate: Decimal }>): EcbLookup {
  const byQuote = new Map<string, Array<{ date: LocalDate; rate: Decimal }>>();
  for (const row of rows) {
    const list = byQuote.get(row.quote) ?? [];
    list.push({ date: row.date, rate: row.rate });
    byQuote.set(row.quote, list);
  }
  for (const list of byQuote.values()) list.sort((a, b) => a.date.localeCompare(b.date));
  const eurTo = (quote: string, date: LocalDate): Decimal | null => {
    if (quote === FX_BASE) return D(1);
    const list = byQuote.get(quote);
    if (!list) return null;
    let found: { date: LocalDate; rate: Decimal } | null = null;
    for (const entry of list) {
      if (entry.date > date) break;
      found = entry;
    }
    if (!found || found.date < addDays(date, -FX_MAX_CARRY_DAYS)) return null;
    return found.rate;
  };
  return (from, to, date) => {
    if (from === to) return D(1);
    const a = eurTo(from, date);
    const b = eurTo(to, date);
    if (!a || !b || a.isZero()) return null;
    return b.div(a);
  };
}

export async function loadEcbRows(db: Db, quotes: string[], from: LocalDate) {
  const rows = await db.fxRate.findMany({
    where: { source: FX_SOURCE, base: FX_BASE, quote: { in: quotes }, date: { gte: toDbDate(addDays(from, -FX_MAX_CARRY_DAYS)) } },
    select: { date: true, quote: true, rate: true }
  });
  return rows.map((row) => ({ date: fromDbDate(row.date), quote: row.quote, rate: D(row.rate.toString()) }));
}
