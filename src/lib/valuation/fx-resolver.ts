import type { LocalDate } from "@/lib/analytics/types";
import { daysBetween } from "@/lib/analytics/dates";
import { Decimal } from "@/lib/decimal";
import { minorUnit, settlesInAccountCurrency } from "@/lib/ledger/settlement";

/** A rate whose ECB date is more than this many days before the valuation day is stale. */
export const FX_STALE_AFTER_DAYS = 7;

export type FxRateResult = {
  rate: Decimal;
  rateDate: LocalDate;
  stale: boolean;
  /** "ECB" for reference rates; "LEDGER" for the fallback implied by the broker's own rates. */
  source?: "ECB" | "LEDGER";
};

/** A conversion rate the ledger itself records: units of `to` per 1 major unit of `from`. */
export type ImpliedFxObservation = { date: LocalDate; from: string; to: string; rate: Decimal };

export interface FxResolver {
  /** Units of `to` per 1 major unit of `from` on `date`, carried forward over non-ECB days. */
  rate(from: string, to: string, date: LocalDate): FxRateResult | null;
  /** Converts an amount in `currency` (minor units allowed, e.g. GBX) into `to`. */
  convert(amount: Decimal, currency: string, to: string, date: LocalDate): { value: Decimal; stale: boolean } | null;
}

type Unit = { major: string; divisor: Decimal };

const ONE = new Decimal(1);

/** "GBX" → GBP / 100 (Yahoo's "GBp" too); any other code is its own major unit. */
export function currencyUnit(currency: string): Unit {
  const minor = minorUnit(currency);
  if (minor) return { major: minor.major, divisor: new Decimal(minor.divisor) };
  return { major: (currency ?? "").trim().toUpperCase(), divisor: ONE };
}

/** The real cash currency behind a quote unit: "GBX" → "GBP". */
export function majorCurrency(currency: string): string {
  return currencyUnit(currency).major;
}

function lastIndexOnOrBefore(dates: LocalDate[], date: LocalDate): number {
  let lo = 0;
  let hi = dates.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (dates[mid] <= date) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

/**
 * Builds an FX resolver over ECB reference rows stored as units of `quote` per 1 EUR.
 *
 * - Cross rates come from the EUR rows: rate(A→B) = EURB / EURA, with EUREUR = 1. Rates are
 *   kept at full decimal precision; callers round the values they persist.
 * - Minor units are divided first: rate("GBX", "GBP") is 1 per pound, and
 *   convert(250, "GBX", "GBP") is 2.5.
 * - A rate is carried forward from the latest ECB day on or before `date`. It is stale when
 *   that day is more than 7 days back, or when `date` precedes the first stored rate (the
 *   first rate is then used).
 * - A currency with no stored rate at all falls back to `implied` observations for that exact
 *   pair (either direction), carried the same way and marked `source: "LEDGER"`; with none,
 *   the result is null.
 */
export function createFxResolver(
  rows: Array<{ date: LocalDate; quote: string; rate: Decimal }>,
  base: "EUR",
  implied: ImpliedFxObservation[] = []
): FxResolver {
  const series = new Map<string, { dates: LocalDate[]; rates: Decimal[] }>();
  const sorted = [...rows].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  for (const row of sorted) {
    const quote = majorCurrency(row.quote);
    if (quote === base) continue;
    const rate = new Decimal(row.rate);
    if (!rate.gt(0)) continue;
    let entry = series.get(quote);
    if (!entry) {
      entry = { dates: [], rates: [] };
      series.set(quote, entry);
    }
    const last = entry.dates.length - 1;
    if (last >= 0 && entry.dates[last] === row.date) {
      entry.rates[last] = rate; // a duplicate day: the later row wins
    } else {
      entry.dates.push(row.date);
      entry.rates.push(rate);
    }
  }

  // Ledger-implied pairs, both directions, one rate per day (the day's last observation).
  const impliedSeries = new Map<string, { dates: LocalDate[]; rates: Decimal[] }>();
  const addImplied = (key: string, date: LocalDate, value: Decimal) => {
    let entry = impliedSeries.get(key);
    if (!entry) {
      entry = { dates: [], rates: [] };
      impliedSeries.set(key, entry);
    }
    const last = entry.dates.length - 1;
    if (last >= 0 && entry.dates[last] === date) entry.rates[last] = value;
    else {
      entry.dates.push(date);
      entry.rates.push(value);
    }
  };
  for (const observation of [...implied].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))) {
    const from = majorCurrency(observation.from);
    const to = majorCurrency(observation.to);
    const value = new Decimal(observation.rate);
    if (from === to || !value.gt(0)) continue;
    addImplied(`${from}>${to}`, observation.date, value);
    addImplied(`${to}>${from}`, observation.date, ONE.div(value));
  }

  function impliedRate(from: string, to: string, date: LocalDate): FxRateResult | null {
    const entry = impliedSeries.get(`${from}>${to}`);
    if (!entry) return null;
    const index = lastIndexOnOrBefore(entry.dates, date);
    if (index < 0) return { rate: entry.rates[0], rateDate: entry.dates[0], stale: true, source: "LEDGER" };
    const rateDate = entry.dates[index];
    return { rate: entry.rates[index], rateDate, stale: daysBetween(rateDate, date) > FX_STALE_AFTER_DAYS, source: "LEDGER" };
  }

  /** Units of `currency` per 1 EUR on `date`. */
  function perEuro(currency: string, date: LocalDate): FxRateResult | null {
    if (currency === base) return { rate: ONE, rateDate: date, stale: false };
    const entry = series.get(currency);
    if (!entry) return null;
    const index = lastIndexOnOrBefore(entry.dates, date);
    if (index < 0) return { rate: entry.rates[0], rateDate: entry.dates[0], stale: true };
    const rateDate = entry.dates[index];
    return { rate: entry.rates[index], rateDate, stale: daysBetween(rateDate, date) > FX_STALE_AFTER_DAYS };
  }

  const cache = new Map<string, FxRateResult | null>();

  function rate(from: string, to: string, date: LocalDate): FxRateResult | null {
    const cacheKey = `${from}|${to}|${date}`;
    const cached = cache.get(cacheKey);
    if (cached !== undefined) return cached;

    const source = currencyUnit(from);
    const target = currencyUnit(to);
    let result: FxRateResult | null;
    if (source.major === target.major) {
      result = { rate: target.divisor, rateDate: date, stale: false };
    } else {
      const a = perEuro(source.major, date);
      const b = perEuro(target.major, date);
      if (!a || !b) {
        const fallback = impliedRate(source.major, target.major, date);
        result = fallback ? { ...fallback, rate: fallback.rate.times(target.divisor) } : null;
      } else {
        result = {
          rate: b.rate.div(a.rate).times(target.divisor),
          rateDate: a.rateDate < b.rateDate ? a.rateDate : b.rateDate,
          stale: a.stale || b.stale,
          source: "ECB"
        };
      }
    }
    cache.set(cacheKey, result);
    return result;
  }

  function convert(amount: Decimal, currency: string, to: string, date: LocalDate) {
    const found = rate(currency, to, date);
    if (!found) return null;
    const unit = currencyUnit(currency);
    return { value: new Decimal(amount).div(unit.divisor).times(found.rate), stale: found.stale };
  }

  return { rate, convert };
}

/**
 * Conversion rates recorded on ledger rows of brokers that settle in the account currency
 * (Trading 212): `fxRate` is units of the transaction currency per 1 unit of the account
 * currency, so each such row says 1 transaction-currency unit = 1 / fxRate account units on its
 * day. Minor-unit transactions and placeholder rates of exactly 1 are skipped, as in
 * `settledCash()`. Used only where ECB has no rate for the currency.
 */
export function impliedFxObservations(
  transactions: Array<{
    currency: string;
    fxRate: Decimal.Value | null;
    account: { currency: string | null; institution: { slug: string } };
  }>,
  dates: LocalDate[]
): ImpliedFxObservation[] {
  const observations: ImpliedFxObservation[] = [];
  transactions.forEach((tx, index) => {
    if (tx.fxRate === null || tx.fxRate === undefined || tx.fxRate === "") return;
    if (minorUnit(tx.currency)) return;
    const rate = new Decimal(tx.fxRate);
    const from = (tx.currency ?? "").trim().toUpperCase();
    const to = (tx.account.currency ?? "").trim().toUpperCase();
    if (!rate.gt(0) || rate.eq(1) || !to || from === to || !from) return;
    if (!settlesInAccountCurrency({ currency: tx.account.currency, institutionSlug: tx.account.institution.slug })) return;
    observations.push({ date: dates[index], from, to, rate: ONE.div(rate) });
  });
  return observations;
}
