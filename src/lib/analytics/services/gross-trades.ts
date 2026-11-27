/**
 * Gross trade legs for position-days with both buys and sells.
 *
 * `PositionDay.tradeCash` is the day's settled trade cash net of direction (sales − purchases).
 * On a day with buys and sells of the same position (a same-day round trip, or a top-up and a
 * trim) the net hides the actual outlay and proceeds. The ledger has every trade, so the
 * services split the persisted net back into its two legs:
 *
 * - trades settled in the base currency convert exactly as the engine did (each leg rounded to
 *   the money scale), so purchases and sales are exact;
 * - trades settled in another currency use the day's implied rate, net base ÷ net settled
 *   amount (the engine converts every leg of one currency on one day at the same rate), or the
 *   position's own FX rate when the legs cancel in the settlement currency.
 *
 * Sales are always `tradeCash + purchases`, so the persisted net, the contribution, and the
 * IRR flows are unchanged. A day whose trades settled in several currencies keeps its net.
 */
import { majorUnit } from "@/lib/analytics/services/fx";
import type { LocalDate } from "@/lib/analytics/types";
import { Decimal } from "@/lib/decimal";
import { settledCash } from "@/lib/ledger/settlement";

/** The persisted money scale (`Decimal(36, 12)`), as the engine rounds each flow. */
const MONEY_DECIMALS = 12;
const ZERO = new Decimal(0);

export type GrossTradeInput = {
  accountId: string;
  instrumentId: string | null;
  type: string;
  localDate: LocalDate;
  currency: string;
  amount: Decimal.Value;
  fxRate: Decimal.Value | null;
  account: { currency?: string | null; institution: { slug?: string | null } };
};

export type GrossActivityRow = {
  date: LocalDate;
  tradeCash: Decimal;
  fxRate: Decimal | null;
  priceCurrency: string | null;
  purchases?: Decimal;
  sales?: Decimal;
};

type DayLegs = { currencies: Set<string>; buys: Decimal[]; sells: Decimal[] };

/**
 * The settled legs of every position-day that had both a BUY and a SELL, keyed
 * `${accountId}:${instrumentId}|${date}`. Dates are clamped to the valuation date, as the
 * engine applies future-dated rows on it.
 */
export function mixedTradeDays(ledger: readonly GrossTradeInput[], valuationDate: LocalDate): Map<string, DayLegs> {
  const all = new Map<string, DayLegs>();
  for (const tx of ledger) {
    if ((tx.type !== "BUY" && tx.type !== "SELL") || !tx.instrumentId) continue;
    const date = tx.localDate > valuationDate ? valuationDate : tx.localDate;
    const key = `${tx.accountId}:${tx.instrumentId}|${date}`;
    const settled = settledCash({ currency: tx.currency, amount: tx.amount, fxRate: tx.fxRate }, { currency: tx.account.currency, institutionSlug: tx.account.institution.slug });
    const legs = all.get(key) ?? { currencies: new Set<string>(), buys: [], sells: [] };
    legs.currencies.add(majorUnit(settled.currency).major);
    // Sign follows the cash, as in the engine: a BUY normally pays out (negative).
    (settled.amount.lt(0) ? legs.buys : legs.sells).push(settled.amount);
    all.set(key, legs);
  }
  for (const [key, legs] of all) if (legs.buys.length === 0 || legs.sells.length === 0) all.delete(key);
  return all;
}

/** Splits one mixed day's persisted net into gross legs; null when it cannot be done exactly enough. */
export function splitTradeCash(row: GrossActivityRow, legs: DayLegs, baseCurrency: string): { purchases: Decimal; sales: Decimal } | null {
  if (legs.currencies.size !== 1) return null;
  const currency = [...legs.currencies][0];
  const base = majorUnit(baseCurrency).major;
  let rate: Decimal | null;
  if (currency === base) rate = new Decimal(1);
  else {
    const netSettled = [...legs.buys, ...legs.sells].reduce((s, a) => s.plus(a), ZERO);
    if (!netSettled.isZero()) rate = row.tradeCash.div(netSettled);
    else rate = row.fxRate && row.priceCurrency && majorUnit(row.priceCurrency).major === currency ? row.fxRate : null;
  }
  if (rate === null || !rate.isFinite() || rate.lte(0)) return null;
  const purchases = legs.buys.reduce((s, a) => s.plus(a.abs().times(rate).toDecimalPlaces(MONEY_DECIMALS)), ZERO);
  const sales = row.tradeCash.plus(purchases);
  if (sales.lt(0)) return null;
  return { purchases, sales };
}

/**
 * Sets `purchases` and `sales` on the activity rows of mixed days, in place. `tracks` maps a
 * position key (`${accountId}:${instrumentId}`) to its ascending activity rows.
 */
export function applyGrossTradeLegs(
  tracks: ReadonlyMap<string, { activity: GrossActivityRow[] }>,
  ledger: readonly GrossTradeInput[],
  opts: { baseCurrency: string; valuationDate: LocalDate }
): number {
  const mixed = mixedTradeDays(ledger, opts.valuationDate);
  let applied = 0;
  if (mixed.size === 0) return applied;
  for (const [positionKey, track] of tracks) {
    for (const row of track.activity) {
      const legs = mixed.get(`${positionKey}|${row.date}`);
      if (!legs) continue;
      const split = splitTradeCash(row, legs, opts.baseCurrency);
      if (!split) continue;
      row.purchases = split.purchases;
      row.sales = split.sales;
      applied += 1;
    }
  }
  return applied;
}
