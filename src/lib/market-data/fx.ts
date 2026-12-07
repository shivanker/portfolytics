/**
 * FX storage (TECH_PLAN 2.6): ECB reference rates from Frankfurter, stored EUR based with no
 * cross-rate rounding. The valuation engine derives crosses at read time; this module also
 * has a small lookup for the resolution cross-check.
 */
import { MarketDataFetchOutcome, type PrismaClient } from "@prisma/client";
import { addDays, fromDbDate, todayIn, toDbDate } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import { D, type Decimal } from "@/lib/decimal";
import { hasTimeFor, type TimeBudget } from "@/lib/market-data/budget";
import { majorCurrency } from "@/lib/market-data/currency";
import { earliestNeededFrom } from "@/lib/market-data/needs";
import type { FxProvider } from "@/lib/market-data/providers/types";
import { fetchOutcome, recordFetch, TRANSACTION_OPTIONS, type Db, type TransactionLimits } from "@/lib/market-data/store";

export const FX_SOURCE = "frankfurter-ecb";
export const FX_BASE = "EUR";
/** Days re-fetched before the newest stored rate on an incremental run. */
export const FX_OVERLAP_DAYS = 5;
/** Days before the earliest need that a first fill starts. */
export const BACKFILL_LEAD_DAYS = 30;
/** A rate older than this is not used by the resolution cross-check. */
export const FX_MAX_CARRY_DAYS = 7;
/** A currency the provider omitted from an answer is asked for the full range again only after this long (`planFx`). */
export const FX_OMITTED_RECHECK_DAYS = 7;

export type FxRefreshReport = {
  currencies: string[];
  missing: string[];
  range: { from: LocalDate; to: LocalDate } | null;
  full: boolean;
  rowsWritten: number;
  changed: boolean;
  rateLimited: boolean;
  error: string | null;
  /**
   * The answer had malformed entries (`FxResult.malformed`): it credits no coverage, and the
   * currencies they may belong to (`malformedQuotes`) store none of its rates (`wellFormedFxRates`).
   */
  incomplete: boolean;
  malformedQuotes: string[];
  /** A budgeted caller's budget was spent after planning: no request was sent (`refreshFx`'s `budget`). */
  budgetExhausted?: true;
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

/**
 * What earlier successful Frankfurter fetches say about each currency, from what each response
 * contained (never from what was only asked for):
 *
 * - `coverage`: the earliest start of a complete full-range fetch whose answer had rates for the
 *   currency. The provider gave everything it has from that day, so stored rates that begin later
 *   mean it began publishing later. A response with malformed entries is incomplete and credits
 *   nothing; a currency the response omitted is not credited either.
 * - `omittedAt`: when the latest complete full-range answer omitted the currency entirely, unless
 *   a later answer (of any range) had rates for it. Only a full answer is evidence that the
 *   provider has nothing for the range; an incremental one that omits a currency does not move
 *   its recheck, and an incomplete one may have dropped its entries as malformed.
 *
 * A fetch is timed by the run's clock it recorded (`checkedAt`), or its start for an older row. A
 * report names its quotes and the ones it had rates for (`covered`); one written before `covered`
 * existed gives its quotes less `missingQuotes`, and one written before it named its quotes gives
 * them through the request key (`EUR-><quotes> <from>..<to>`). Fetch rows are kept (pruning clears
 * only bodies).
 */
async function fxFetchHistory(db: Db): Promise<{ coverage: Map<string, LocalDate>; omittedAt: Map<string, Date> }> {
  const rows = await db.marketDataFetch.findMany({
    where: { provider: "frankfurter", outcome: MarketDataFetchOutcome.OK },
    select: { requestKey: true, report: true, isFullHistory: true, startedAt: true }
  });
  const coverage = new Map<string, LocalDate>();
  const omittedAt = new Map<string, Date>();
  const answeredAt = new Map<string, Date>();
  const strings = (value: unknown): string[] | null => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : null);
  for (const row of rows) {
    const report = row.report as { range?: { from?: unknown }; quotes?: unknown; covered?: unknown; missingQuotes?: unknown; malformed?: unknown; checkedAt?: unknown } | null;
    const recorded = typeof report?.checkedAt === "string" ? new Date(report.checkedAt) : null;
    const at = recorded && !Number.isNaN(recorded.getTime()) ? recorded : row.startedAt;
    const missing = strings(report?.missingQuotes) ?? [];
    const quotes = strings(report?.quotes) ?? (/^EUR->([A-Z,]+) /.exec(row.requestKey)?.[1]?.split(",") ?? []);
    const covered = strings(report?.covered) ?? quotes.filter((quote) => !missing.includes(quote));
    const latest = (map: Map<string, Date>, quote: string) => {
      const previous = map.get(quote);
      if (!previous || at > previous) map.set(quote, at);
    };
    for (const quote of covered) latest(answeredAt, quote);
    if (!row.isFullHistory) continue;
    if (typeof report?.malformed === "number" && report.malformed > 0) continue;
    for (const quote of missing) latest(omittedAt, quote);
    const from = typeof report?.range?.from === "string" ? report.range.from : null;
    if (!from || !/^\d{4}-\d{2}-\d{2}$/.test(from)) continue;
    for (const quote of covered) {
      const previous = coverage.get(quote);
      if (!previous || from < previous) coverage.set(quote, from);
    }
  }
  for (const [quote, at] of answeredAt) if ((omittedAt.get(quote) ?? at) <= at) omittedAt.delete(quote);
  return { coverage, omittedAt };
}

type FxPlan = { currencies: string[]; from: LocalDate; to: LocalDate; full: boolean } | { currencies: string[]; from: null };

/**
 * The next FX request, from shared data only. A needed currency is unfilled when it has no stored
 * rows, or its stored rates begin more than `FX_MAX_CARRY_DAYS` after the full range starts
 * (earliest need − 30 days) and no complete full fetch from that start had rates for it
 * (`fxFetchHistory`). A currency the provider omitted from an answer within
 * `FX_OMITTED_RECHECK_DAYS` is not unfilled: the provider publishes none for it, so it is not asked
 * for the full range on every run, only again once that answer is older (a bounded recheck); it
 * stays in every request, so an answer that starts to carry it shows up. Any unfilled currency
 * makes the request the full range; otherwise it starts `FX_OVERLAP_DAYS` before the oldest of the
 * newest stored rates (or before today when nothing is stored).
 */
async function planFx(db: Db, now: Date): Promise<FxPlan> {
  const currencies = await neededFxCurrencies(db);
  const earliest = await earliestNeededFrom(db);
  if (!earliest || currencies.length === 0) return { currencies, from: null };
  const stored = await db.fxRate.groupBy({
    by: ["quote"],
    where: { source: FX_SOURCE, base: FX_BASE, quote: { in: currencies } },
    _min: { date: true },
    _max: { date: true }
  });
  const latestByQuote = new Map(stored.map((row) => [row.quote, row._max.date]));
  const earliestByQuote = new Map(stored.map((row) => [row.quote, row._min.date]));
  const { coverage, omittedAt } = await fxFetchHistory(db);
  const today = todayIn("UTC", now);
  const fullFrom = addDays(todayIn("UTC", earliest), -BACKFILL_LEAD_DAYS);
  const recheckAfter = new Date(now.getTime() - FX_OMITTED_RECHECK_DAYS * 86_400_000);
  const unfilled = currencies.filter((code) => {
    const omitted = omittedAt.get(code);
    if (omitted && omitted > recheckAfter) return false;
    const first = earliestByQuote.get(code);
    if (!first) return true;
    // Stored history begins after the needed range (allowing for weekends and holidays):
    // backfill, unless a complete full fetch from this start already had rates for the currency.
    if (fromDbDate(first) <= addDays(fullFrom, FX_MAX_CARRY_DAYS)) return false;
    const covered = coverage.get(code);
    return !covered || covered > fullFrom;
  });
  let from: LocalDate;
  let full = false;
  if (unfilled.length > 0) {
    from = fullFrom;
    full = true;
  } else {
    const oldestLatest = [...latestByQuote.values()].filter((value): value is Date => !!value).map(fromDbDate).sort()[0];
    from = addDays(oldestLatest ?? today, -FX_OVERLAP_DAYS);
  }
  if (from > today) from = today;
  return { currencies, from, to: today, full };
}

/** Whether the FX rates still need a fill (a full-range request): what prepare waits for before answering DONE. */
export async function fxFillPending(db: Db, now: Date): Promise<boolean> {
  const plan = await planFx(db, now);
  return plan.from !== null && plan.full;
}

/**
 * The rates of an answer that may be stored, fail-closed: a currency with any malformed entry
 * (`malformedQuotes`; every requested currency when the answer has malformed entries and does not
 * say whose) keeps none of its rates from this answer, so its range stays unfilled and is asked
 * for again on the next run. Rates of the other currencies are kept.
 */
export function wellFormedFxRates(
  result: { rates: Array<{ date: LocalDate; quote: string; rate: string }>; malformed?: number; malformedQuotes?: string[] },
  requested: string[]
): { rates: Array<{ date: LocalDate; quote: string; rate: string }>; malformedQuotes: Set<string> } {
  const malformedQuotes = new Set<string>(
    (result.malformed ?? 0) > 0 || (result.malformedQuotes?.length ?? 0) > 0 ? (result.malformedQuotes ?? requested) : []
  );
  return { rates: result.rates.filter((row) => !malformedQuotes.has(row.quote)), malformedQuotes };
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
 * Fills FX gaps in one request, as `planFx` plans it: the full range when a needed currency is
 * unfilled, otherwise from the newest stored rates. The earliest need is the earliest of any
 * market link, recorded instrument need, or recorded currency. A fetch's report records its
 * range, the quotes asked for, the ones its answer had rates for (`covered`), the ones it omitted
 * (`missingQuotes`), how many malformed entries it had (`malformed`; such an answer is
 * incomplete and credits no coverage) and the currencies they may belong to (`malformedQuotes`,
 * which store none of the answer's rates and stay unfilled for the next run), and the run's clock
 * (`checkedAt`).
 */
export async function refreshFx(
  prisma: PrismaClient,
  fx: FxProvider,
  now: Date,
  transactions: TransactionLimits = TRANSACTION_OPTIONS,
  /** A budgeted caller's budget, checked again after planning, immediately before the request. */
  budget?: TimeBudget
): Promise<FxRefreshReport> {
  const plan = await planFx(prisma, now);
  const report: FxRefreshReport = { currencies: plan.currencies, missing: [], range: null, full: false, rowsWritten: 0, changed: false, rateLimited: false, error: null, incomplete: false, malformedQuotes: [] };
  if (plan.from === null) return report;
  if (budget && !hasTimeFor(budget)) return { ...report, budgetExhausted: true };
  const { currencies, from, to } = plan;
  report.full = plan.full;
  report.range = { from, to };

  const result = await fx.fetchRange({ from, to }, currencies);
  const key = `EUR->${currencies.join(",")} ${from}..${to}`;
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
  // A currency with a malformed entry stores nothing from this answer (`wellFormedFxRates`).
  const { rates, malformedQuotes } = wellFormedFxRates(result, currencies);
  const answered = new Set(rates.map((row) => row.quote));
  report.missing = currencies.filter((quote) => !answered.has(quote) && !malformedQuotes.has(quote));
  report.malformedQuotes = [...malformedQuotes].sort();
  report.incomplete = (result.malformed ?? 0) > 0 || malformedQuotes.size > 0;
  await prisma.$transaction(async (tx) => {
    const fetch = await recordFetch(tx, {
      provider: "frankfurter",
      requestKey: key,
      raw: result.raw,
      outcome: MarketDataFetchOutcome.OK,
      isFullHistory: report.full,
      report: {
        range: { from, to },
        quotes: currencies,
        covered: currencies.filter((quote) => answered.has(quote)),
        missingQuotes: report.missing,
        malformed: result.malformed ?? 0,
        malformedQuotes: report.malformedQuotes,
        rates: rates.length,
        checkedAt: now.toISOString()
      }
    });
    const written = await writeFxRates(tx, rates, fetch.id, now);
    report.rowsWritten = written.inserted + written.changed;
    report.changed = report.rowsWritten > 0;
    await tx.marketDataFetch.update({ where: { id: fetch.id }, data: { rowsWritten: report.rowsWritten } });
  }, transactions);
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
