/**
 * The trade-price cross-check: one user's priced trades against a listing's un-adjusted closes.
 * Symbol resolution runs it on a candidate in the resolving user's request; the valuation runs it
 * again for every user valued from a shared link (`src/lib/valuation/inputs.ts`), so a link
 * another user resolved is a market price for this user only when this user's own trades agree
 * with it (review finding 4). Pure functions; nothing here reads or writes.
 */
import { daysBetween, toLocalDate } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import { D, type Decimal } from "@/lib/decimal";
import { majorCurrency, minorDivisor, normalizeQuoteCurrency } from "@/lib/market-data/currency";
import type { EcbLookup } from "@/lib/market-data/fx";
import type { PricedTrade } from "@/lib/market-data/facts";

/**
 * The cross-check's figures, from one user's trades: returned in the response of the request
 * that ran it and never stored. A shared link keeps only whether it passed
 * (`InstrumentMarketLink.priceCheckPassed`; docs/PRIVACY_MODEL.md "Three classes of data").
 */
export type PriceCheck = {
  anchors: number;
  withinBand: number;
  medianRatio: string | null;
  medianDeviation: string | null;
  /**
   * The median of |price / close − 1| over the anchors, ignoring session ranges: how close the
   * trades are to the closes a valuation would use. Ranks listings that both pass.
   */
  medianCloseDeviation: string | null;
  maxDeviation: string | null;
  currencyPath: string;
  passed: boolean | null;
  skipped: { noClose: number; noFx: number };
};

export const CROSS_CHECK_MAX_MEDIAN_DEVIATION = D("0.05");
export const CROSS_CHECK_BAND = D("0.15");
export const CROSS_CHECK_MIN_IN_BAND = 0.7;
/** A trade on a day with no session close is compared with the previous close at most this old. */
export const CROSS_CHECK_CLOSE_CARRY_DAYS = 4;

function median(values: Decimal[]): Decimal {
  const sorted = [...values].sort((a, b) => a.comparedTo(b));
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : sorted[mid - 1].add(sorted[mid]).div(2);
}

/** A trade price in the listing's quote units, or null when the FX it needs is missing. */
export function convertTradePrice(
  price: Decimal,
  tradeCurrency: string,
  quoteCurrency: string,
  date: LocalDate,
  fx: EcbLookup | null | undefined
): { value: Decimal; path: string } | null {
  const from = normalizeQuoteCurrency(tradeCurrency) ?? tradeCurrency;
  const to = normalizeQuoteCurrency(quoteCurrency) ?? quoteCurrency;
  const fromMajor = majorCurrency(from);
  const toMajor = majorCurrency(to);
  const fromDivisor = minorDivisor(from);
  const toDivisor = minorDivisor(to);
  if (fromMajor === toMajor) {
    const value = price.div(fromDivisor).mul(toDivisor);
    const factor = toDivisor / fromDivisor;
    const path = from === to ? `${from}→${to}` : `${from}→${to} ${factor >= 1 ? `×${factor}` : `÷${1 / factor}`}`;
    return { value, path };
  }
  const rate = fx?.(fromMajor, toMajor, date) ?? null;
  if (!rate) return null;
  return { value: price.div(fromDivisor).mul(rate).mul(toDivisor), path: `${from}→${to} via ECB` };
}

function closeOnOrBefore(dates: LocalDate[], closes: Map<LocalDate, Decimal>, date: LocalDate): Decimal | null {
  const exact = closes.get(date);
  if (exact) return exact;
  let lo = 0;
  let hi = dates.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (dates[mid] <= date) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (found < 0 || daysBetween(dates[found], date) > CROSS_CHECK_CLOSE_CARRY_DAYS) return null;
  return closes.get(dates[found]) ?? null;
}

/**
 * Trade-price cross-check: each priced BUY/SELL against the un-adjusted session for its
 * exchange-local date. An anchor's deviation is its distance outside that session's low–high
 * range when the provider reports one (the exact form of the plan's intraday allowance), and
 * |price / close − 1| otherwise. Passes when the median deviation is ≤ 5% and at least 70% of
 * anchors deviate by ≤ 15%. `passed` is null with no anchors (RESOLVED_UNVERIFIED).
 */
export function crossCheckTrades(params: {
  trades: PricedTrade[];
  closes: Array<{ date: LocalDate; close: Decimal }>;
  /** Un-adjusted session lows and highs; optional. */
  ranges?: Array<{ date: LocalDate; low: Decimal; high: Decimal }>;
  quoteCurrency: string;
  timeZone: string;
  fx?: EcbLookup | null;
  /**
   * Receives each conversion skipped for want of a rate: the two major currencies and the trade's
   * exchange-local date. For the caller to tell why the rate was missing; never stored.
   */
  missingFx?: Array<{ from: string; to: string; date: LocalDate }>;
}): PriceCheck {
  const closeByDate = new Map(params.closes.map((row) => [row.date, row.close]));
  const rangeByDate = new Map((params.ranges ?? []).map((row) => [row.date, row]));
  const dates = [...closeByDate.keys()].sort();
  const ratios: Decimal[] = [];
  const deviations: Decimal[] = [];
  const closeDeviations: Decimal[] = [];
  const paths = new Set<string>();
  const skipped = { noClose: 0, noFx: 0 };
  for (const trade of params.trades) {
    const date = toLocalDate(trade.tradeDate, params.timeZone);
    const close = closeOnOrBefore(dates, closeByDate, date);
    if (!close || close.lte(0)) {
      skipped.noClose += 1;
      continue;
    }
    const converted = convertTradePrice(D(trade.price), trade.currency, params.quoteCurrency, date, params.fx);
    if (!converted) {
      skipped.noFx += 1;
      params.missingFx?.push({ from: majorCurrency(normalizeQuoteCurrency(trade.currency) ?? trade.currency), to: majorCurrency(normalizeQuoteCurrency(params.quoteCurrency) ?? params.quoteCurrency), date });
      continue;
    }
    paths.add(converted.path);
    const ratio = converted.value.div(close);
    ratios.push(ratio);
    closeDeviations.push(ratio.sub(1).abs());
    const range = closeByDate.has(date) ? rangeByDate.get(date) : undefined;
    if (range && range.low.gt(0) && range.high.gte(range.low)) {
      const price = converted.value;
      deviations.push(price.lt(range.low) ? range.low.sub(price).div(range.low) : price.gt(range.high) ? price.sub(range.high).div(range.high) : D(0));
    } else {
      deviations.push(ratio.sub(1).abs());
    }
  }
  const currencyPath = [...paths].sort().join(", ") || `→${params.quoteCurrency}`;
  if (ratios.length === 0) {
    return { anchors: 0, withinBand: 0, medianRatio: null, medianDeviation: null, medianCloseDeviation: null, maxDeviation: null, currencyPath, passed: null, skipped };
  }
  const medianDeviation = median(deviations);
  const withinBand = deviations.filter((deviation) => deviation.lte(CROSS_CHECK_BAND)).length;
  const maxDeviation = deviations.reduce((max, value) => (value.gt(max) ? value : max), D(0));
  return {
    anchors: ratios.length,
    withinBand,
    medianRatio: median(ratios).toDecimalPlaces(6).toFixed(),
    medianDeviation: medianDeviation.toDecimalPlaces(6).toFixed(),
    medianCloseDeviation: median(closeDeviations).toDecimalPlaces(6).toFixed(),
    maxDeviation: maxDeviation.toDecimalPlaces(6).toFixed(),
    currencyPath,
    passed: medianDeviation.lte(CROSS_CHECK_MAX_MEDIAN_DEVIATION) && withinBand / ratios.length >= CROSS_CHECK_MIN_IN_BAND,
    skipped
  };
}

/**
 * Whether `candidate` agrees better with the trades than `best` (both passed): a smaller median
 * deviation, then a smaller median distance from the close. Equal on both: false, so the
 * listing tried first stays.
 */
export function agreesBetter(candidate: PriceCheck, best: PriceCheck): boolean {
  for (const key of ["medianDeviation", "medianCloseDeviation"] as const) {
    const a = candidate[key];
    const b = best[key];
    if (a === null || b === null) continue;
    const order = D(a).comparedTo(D(b));
    if (order !== 0) return order < 0;
  }
  return false;
}

/**
 * How far apart two passing listings may be, on both of `agreesBetter`'s measures, and still be
 * the same security on two venues as far as the trades can tell: half a percentage point. Two
 * venues' closes differ by less (currency conversion, closing times, a thin market's stale
 * close); another security or share class differs by far more.
 */
export const NEAR_TIE_MARGIN = "0.005";

/** Whether two passing checks are within `NEAR_TIE_MARGIN` of each other on every measure both have. */
export function nearlyAgree(a: PriceCheck, b: PriceCheck): boolean {
  for (const key of ["medianDeviation", "medianCloseDeviation"] as const) {
    const x = a[key];
    const y = b[key];
    if (x === null || y === null) continue;
    if (D(x).minus(D(y)).abs().gt(NEAR_TIE_MARGIN)) return false;
  }
  return true;
}

export function describePriceCheck(check: PriceCheck): string {
  if (check.anchors === 0) {
    return `no trade anchors (${check.skipped.noClose} without a close, ${check.skipped.noFx} without FX)`;
  }
  return `${check.withinBand}/${check.anchors} anchors within 15%, median deviation ${check.medianDeviation}, max deviation ${check.maxDeviation}, median ratio to close ${check.medianRatio} (${check.currencyPath})`;
}
