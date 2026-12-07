import type { LocalDate } from "@/lib/analytics/types";
import { isMarketPriced } from "@/lib/analytics/math/estimates";
import { addDays } from "@/lib/analytics/dates";
import { Decimal } from "@/lib/decimal";
import type { LedgerCash, LedgerHolding } from "@/lib/ledger/holdings";
import type { PortfolioDayRow, PositionDayRow, ValuationResult } from "@/lib/valuation/engine";
import { majorCurrency } from "@/lib/valuation/fx-resolver";

export type IdentityViolation = {
  accountId: string;
  date: LocalDate;
  check: string;
  expected: string;
  actual: string;
};

const ZERO = new Decimal(0);

/**
 * A position's market gain on a day: the change in its value that is not explained by trade
 * cash (net of embedded fees), in-kind transfers, or FX.
 * ΔV + tradeCash + fees − inKindFlow − fxEffect.
 */
export function positionMarketGain(row: PositionDayRow, previousValue: Decimal): Decimal {
  return row.value.minus(previousValue).plus(row.tradeCash).plus(row.fees).minus(row.inKindFlow).minus(row.fxEffect);
}

/**
 * The market residual of an account-day, the waterfall's "market gain":
 * (V − V₋₁) − externalFlow − dividends − interest + fees − fxEffect.
 */
export function marketResidual(day: PortfolioDayRow, previousTotal: Decimal): Decimal {
  return day.totalValue
    .minus(previousTotal)
    .minus(day.externalFlow)
    .minus(day.dividends)
    .minus(day.interest)
    .plus(day.fees)
    .minus(day.fxEffect);
}

/**
 * Checks, exactly in Decimal, the per-account, per-day identities the waterfall and the
 * analytics services rely on:
 *
 * - totalValue = holdingsValue + cashValue;
 * - holdingsValue, marketPricedValue, realisedGain, and costBasis equal the sums of the
 *   account's position rows; externalFlow = deposits − withdrawals + Σ inKindFlow;
 * - the market residual (V − V₋₁ − externalFlow − income + fees − fxEffect) equals the sum of
 *   the positions' market gains plus the account's `otherCash`. This ties every cash leg to
 *   exactly one line and every value change to a position or to cash.
 *
 * Returns every violation (empty when the result is consistent).
 */
export function checkDailyIdentity(result: Pick<ValuationResult, "portfolioDays" | "positionDays">): IdentityViolation[] {
  const violations: IdentityViolation[] = [];
  const positionsByAccountDay = new Map<string, PositionDayRow[]>();
  const positionValue = new Map<string, Decimal>(); // `${account}|${instrument}|${date}` → value
  for (const row of result.positionDays) {
    const key = `${row.accountId}|${row.date}`;
    const list = positionsByAccountDay.get(key) ?? [];
    list.push(row);
    positionsByAccountDay.set(key, list);
    positionValue.set(`${row.accountId}|${row.instrumentId}|${row.date}`, row.value);
  }

  const days = [...result.portfolioDays].sort((a, b) =>
    a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : a.date < b.date ? -1 : a.date > b.date ? 1 : 0
  );
  let previous: PortfolioDayRow | null = null;
  for (const day of days) {
    const previousTotal = previous && previous.accountId === day.accountId && previous.date === addDays(day.date, -1) ? previous.totalValue : ZERO;
    if (previous && previous.accountId === day.accountId && previous.date !== addDays(day.date, -1)) {
      violations.push({ accountId: day.accountId, date: day.date, check: "contiguous days", expected: addDays(previous.date, 1), actual: day.date });
    }
    const expect = (check: string, expected: Decimal, actual: Decimal) => {
      if (!expected.eq(actual)) {
        violations.push({ accountId: day.accountId, date: day.date, check, expected: expected.toFixed(), actual: actual.toFixed() });
      }
    };
    const positions = positionsByAccountDay.get(`${day.accountId}|${day.date}`) ?? [];
    let holdings = ZERO;
    let market = ZERO;
    let realised = ZERO;
    let costBasis = ZERO;
    let inKind = ZERO;
    let positionFees = ZERO;
    let positionGains = ZERO;
    const yesterday = addDays(day.date, -1);
    for (const row of positions) {
      holdings = holdings.plus(row.value);
      if (isMarketPriced(row.priceSource)) market = market.plus(row.value);
      realised = realised.plus(row.realisedGain);
      costBasis = costBasis.plus(row.costBasis);
      inKind = inKind.plus(row.inKindFlow);
      positionFees = positionFees.plus(row.fees);
      const previousValue = positionValue.get(`${row.accountId}|${row.instrumentId}|${yesterday}`) ?? ZERO;
      positionGains = positionGains.plus(positionMarketGain(row, previousValue));
    }
    // A position held yesterday always has a row today (it is still held, or today's trade
    // closed it), so no previous value is left unaccounted for.
    expect("totalValue = holdingsValue + cashValue", day.holdingsValue.plus(day.cashValue), day.totalValue);
    expect("holdingsValue = Σ position values", holdings, day.holdingsValue);
    expect("marketPricedValue = Σ market-priced position values", market, day.marketPricedValue);
    expect("realisedGain = Σ position realised gains", realised, day.realisedGain);
    expect("costBasis = Σ position cost pools", costBasis, day.costBasis);
    expect("externalFlow = deposits − withdrawals + Σ inKindFlow", day.deposits.minus(day.withdrawals).plus(inKind), day.externalFlow);
    expect("market residual = Σ position market gains + otherCash", positionGains.plus(day.otherCash), marketResidual(day, previousTotal));
    if (day.fees.lt(positionFees)) {
      violations.push({ accountId: day.accountId, date: day.date, check: "fees ≥ Σ position fees", expected: positionFees.toFixed(), actual: day.fees.toFixed() });
    }
    previous = day;
  }
  return violations;
}

/**
 * Compares the valuation's last day with `computeLedgerHoldings()` for the same ledger: every
 * open ledger holding has a position row on the valuation date with exactly the same quantity
 * and no other row there is open; the engine's closing cash equals the ledger's exactly; and
 * each account's cashValue equals its base-currency cash rounded to the money scale (checked
 * for accounts whose cash is all in the base currency). Returns human-readable problems.
 */
export function checkClosingAgainstLedger(
  result: ValuationResult,
  ledger: { holdings: LedgerHolding[]; cash: LedgerCash[] },
  baseCurrency: string
): string[] {
  const problems: string[] = [];
  const lastRows = result.positionDays.filter((row) => row.date === result.toDate && !row.quantity.isZero());
  const ledgerHoldings = new Map(ledger.holdings.map((h) => [`${h.accountId}:${h.instrumentId}`, h.quantity]));
  const seen = new Set<string>();
  for (const row of lastRows) {
    const key = `${row.accountId}:${row.instrumentId}`;
    seen.add(key);
    const expected = ledgerHoldings.get(key);
    if (!expected) problems.push(`${key}: valued at ${row.quantity.toFixed()} on ${result.toDate} but not held in the ledger`);
    else if (!expected.eq(row.quantity)) problems.push(`${key}: quantity ${row.quantity.toFixed()} on ${result.toDate}, ledger ${expected.toFixed()}`);
  }
  for (const [key, quantity] of ledgerHoldings) {
    if (!seen.has(key)) problems.push(`${key}: held in the ledger (${quantity.toFixed()}) but has no open row on ${result.toDate}`);
  }

  const closingCash = new Map(result.closing.cash.map((c) => [`${c.accountId}:${c.currency}`, c.balance]));
  const ledgerCash = new Map(ledger.cash.map((c) => [`${c.accountId}:${c.currency}`, c.balance]));
  for (const [key, balance] of ledgerCash) {
    const engine = closingCash.get(key);
    if (!engine || !engine.eq(balance)) problems.push(`${key}: engine cash ${engine?.toFixed() ?? "none"}, ledger ${balance.toFixed()}`);
  }
  for (const key of closingCash.keys()) if (!ledgerCash.has(key)) problems.push(`${key}: engine cash with no ledger balance`);

  const base = majorCurrency(baseCurrency);
  const lastDays = result.portfolioDays.filter((day) => day.date === result.toDate);
  for (const day of lastDays) {
    const balances = ledger.cash.filter((c) => c.accountId === day.accountId);
    if (balances.some((c) => majorCurrency(c.currency) !== base)) continue;
    const expected = balances.reduce((sum, c) => sum.plus(c.balance.toDecimalPlaces(12)), ZERO);
    if (!expected.eq(day.cashValue)) problems.push(`${day.accountId}: cashValue ${day.cashValue.toFixed()} on ${result.toDate}, ledger ${expected.toFixed()}`);
  }
  return problems;
}
