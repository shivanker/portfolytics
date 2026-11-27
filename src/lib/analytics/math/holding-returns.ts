/**
 * Holding-level returns from persisted PositionDay rows (TECH_PLAN 5.8, BUILD_NOTES rulings
 * 5 and 16, DESIGN_SPEC "Contributions" and "IRR").
 *
 * A "holding" is one or more account × instrument positions summed together: one position for
 * the Holdings register, an instrument merged across the scope's accounts for movers and
 * "where returns came from", or every position in an allocation bucket for its pooled return.
 *
 * Period-scoped flows for XIRR (investor view, money paid in negative):
 * - the opening marked value on start − 1, when the holding was open then;
 * - purchases (negative `tradeCash`) and sales (positive), net per position-day;
 * - dividends (`income`) as positive;
 * - in-kind receipts as negative market value, in-kind transfers out as positive;
 * - the closing value on `end` while the holding is open.
 *
 * Contribution = V_end − V_open + Σ tradeCash + Σ income − Σ inKindFlow. It equals realised +
 * change in unrealised + income because the average-cost pool is kept in base currency.
 */
import { addDays, daysBetween } from "@/lib/analytics/dates";
import { toStatFloat } from "@/lib/analytics/math/boundary";
import { unavailableReturn, windowMwr } from "@/lib/analytics/math/returns";
import type { CashFlow } from "@/lib/analytics/math/xirr";
import type { LocalDate, ReturnFigure } from "@/lib/analytics/types";
import { Decimal } from "@/lib/decimal";

/** A PositionDay row with activity: a trade, a dividend, an in-kind transfer, or a disposal. */
export type PositionActivityRow = {
  date: LocalDate;
  quantity: Decimal;
  value: Decimal;
  costBasis: Decimal;
  tradeCash: Decimal; // sells − buys, settled, base
  income: Decimal;
  fees: Decimal;
  realisedGain: Decimal;
  inKindFlow: Decimal; // + receipts, − transfers out, at market value
  /**
   * Gross purchase outlay and sale proceeds of the day's trades (base, magnitudes), when the
   * day had both buys and sells. `tradeCash` nets them (sales − purchases), so a position
   * bought and sold on one day would otherwise show its outlay netted against its proceeds.
   * Absent on ordinary days, where `tradeCash` alone is exact.
   */
  purchases?: Decimal;
  sales?: Decimal;
};

/** The marked state of a position at the close of a day; absent when it had no row. */
export type PositionSnapshot = { quantity: Decimal; value: Decimal; costBasis: Decimal };

export type PositionHistory = {
  /** Activity rows of this position, any date, ascending. */
  activity: PositionActivityRow[];
  opening?: PositionSnapshot; // at period.openingDate
  closing?: PositionSnapshot; // at period.end
};

export type IrrFlowKind = "OPENING" | "BUY" | "SELL" | "DIVIDEND" | "IN_KIND_IN" | "IN_KIND_OUT" | "TERMINAL";
export type HoldingIrrFlow = { date: LocalDate; amount: Decimal; kind: IrrFlowKind };

export type HoldingPeriodSummary = {
  hasExposure: boolean; // open at the opening date or any activity in the window
  isOpen: boolean; // quantity at the period end is non-zero
  firstDate: LocalDate | null; // the spell inside the period
  lastDate: LocalDate | null;
  holdingDays: number;
  openingValue: Decimal;
  purchaseOutlay: Decimal;
  capitalDeployed: Decimal;
  proceeds: Decimal;
  realised: Decimal;
  unrealisedStart: Decimal;
  unrealised: Decimal;
  unrealisedChange: Decimal;
  income: Decimal;
  fees: Decimal;
  total: Decimal; // realised + unrealisedChange + income
  contribution: Decimal; // cash view; equals total
  endQuantity: Decimal;
  endValue: Decimal;
  endCostBasis: Decimal;
  irrFlows: HoldingIrrFlow[];
  irr: ReturnFigure;
};

const ZERO = new Decimal(0);

/** The day's gross purchase outlay and sale proceeds (magnitudes, base). */
export function tradeLegs(row: Pick<PositionActivityRow, "tradeCash" | "purchases" | "sales">): { purchases: Decimal; sales: Decimal } {
  if (row.purchases !== undefined && row.sales !== undefined) return { purchases: row.purchases, sales: row.sales };
  return row.tradeCash.lt(0) ? { purchases: row.tradeCash.neg(), sales: ZERO } : { purchases: ZERO, sales: row.tradeCash };
}

function isAcquisition(row: PositionActivityRow): boolean {
  return tradeLegs(row).purchases.gt(0) || row.inKindFlow.gt(0);
}

function isDisposal(row: PositionActivityRow): boolean {
  return tradeLegs(row).sales.gt(0) || row.inKindFlow.lt(0);
}

/** The first acquisition of a position (or its first row when none is recognisable). */
export function firstAcquisitionDate(activity: PositionActivityRow[]): LocalDate | null {
  return activity.find(isAcquisition)?.date ?? activity[0]?.date ?? null;
}

/** The day the position last went to zero on or before `end`; null while it is open. */
export function lastDisposalDate(activity: PositionActivityRow[], end: LocalDate): LocalDate | null {
  const upTo = activity.filter((r) => r.date <= end);
  const last = upTo[upTo.length - 1];
  if (!last) return null;
  let closedOn: LocalDate | null = null;
  for (const row of upTo) {
    if (row.quantity.isZero() && isDisposal(row)) closedOn = row.date;
    else if (!row.quantity.isZero()) closedOn = null;
  }
  return closedOn;
}

function addFlow(map: Map<string, HoldingIrrFlow>, date: LocalDate, kind: IrrFlowKind, amount: Decimal) {
  if (amount.isZero()) return;
  const key = `${date}|${kind}`;
  const existing = map.get(key);
  if (existing) existing.amount = existing.amount.plus(amount);
  else map.set(key, { date, kind, amount });
}

const KIND_ORDER: Record<IrrFlowKind, number> = { OPENING: 0, BUY: 1, IN_KIND_IN: 2, SELL: 3, IN_KIND_OUT: 4, DIVIDEND: 5, TERMINAL: 6 };

/**
 * Summarises one holding (one or more positions pooled) over [start, end]. `estimated` marks
 * the return when any marked value in the window used an estimated or missing price.
 */
export function summarizeHoldingPeriod(
  positions: PositionHistory[],
  period: { start: LocalDate; end: LocalDate },
  opts: { estimated?: boolean } = {}
): HoldingPeriodSummary {
  const { start, end } = period;
  const openingDate = addDays(start, -1);
  const estimated = opts.estimated ?? false;

  let openingValue = ZERO;
  let openingCost = ZERO;
  let openingExposure = false;
  let endQuantity = ZERO;
  let endValue = ZERO;
  let endCostBasis = ZERO;
  let purchaseOutlay = ZERO;
  let proceeds = ZERO;
  let realised = ZERO;
  let income = ZERO;
  let fees = ZERO;
  let tradeCash = ZERO;
  let inKind = ZERO;
  let firstActivity: LocalDate | null = null;
  let lastActivity: LocalDate | null = null;
  let lastDisposal: LocalDate | null = null;
  const flows = new Map<string, HoldingIrrFlow>();

  for (const position of positions) {
    if (position.opening) {
      openingValue = openingValue.plus(position.opening.value);
      openingCost = openingCost.plus(position.opening.costBasis);
      if (!position.opening.quantity.isZero() || !position.opening.value.isZero()) openingExposure = true;
    }
    if (position.closing) {
      endQuantity = endQuantity.plus(position.closing.quantity);
      endValue = endValue.plus(position.closing.value);
      endCostBasis = endCostBasis.plus(position.closing.costBasis);
    }
    for (const row of position.activity) {
      if (row.date < start || row.date > end) continue;
      if (firstActivity === null || row.date < firstActivity) firstActivity = row.date;
      if (lastActivity === null || row.date > lastActivity) lastActivity = row.date;
      // Most activity rows carry one non-zero figure; skip the zero sums.
      if (!row.tradeCash.isZero() || row.purchases !== undefined) {
        const legs = tradeLegs(row);
        purchaseOutlay = purchaseOutlay.plus(legs.purchases);
        proceeds = proceeds.plus(legs.sales);
        tradeCash = tradeCash.plus(row.tradeCash);
        // Same-date flows add up in XIRR, so gross legs leave the rate unchanged.
        addFlow(flows, row.date, "BUY", legs.purchases.neg());
        addFlow(flows, row.date, "SELL", legs.sales);
      }
      if (!row.inKindFlow.isZero()) {
        if (row.inKindFlow.gt(0)) purchaseOutlay = purchaseOutlay.plus(row.inKindFlow);
        else proceeds = proceeds.minus(row.inKindFlow);
        inKind = inKind.plus(row.inKindFlow);
        addFlow(flows, row.date, row.inKindFlow.gt(0) ? "IN_KIND_IN" : "IN_KIND_OUT", row.inKindFlow.neg());
      }
      if (!row.realisedGain.isZero()) realised = realised.plus(row.realisedGain);
      if (!row.income.isZero()) {
        income = income.plus(row.income);
        addFlow(flows, row.date, "DIVIDEND", row.income);
      }
      if (!row.fees.isZero()) fees = fees.plus(row.fees);
    }
    const disposal = lastDisposalDate(position.activity, end);
    if (disposal && disposal >= start && (lastDisposal === null || disposal > lastDisposal)) lastDisposal = disposal;
  }

  const isOpen = !endQuantity.isZero();
  const hasExposure = openingExposure || firstActivity !== null;
  if (openingExposure) addFlow(flows, openingDate, "OPENING", openingValue.neg());
  if (isOpen) addFlow(flows, end, "TERMINAL", endValue);

  const unrealisedStart = openingValue.minus(openingCost);
  const unrealised = endValue.minus(endCostBasis);
  const unrealisedChange = unrealised.minus(unrealisedStart);
  const total = realised.plus(unrealisedChange).plus(income);
  const contribution = endValue.minus(openingValue).plus(tradeCash).plus(income).minus(inKind);

  const firstDate = openingExposure ? start : firstActivity;
  const lastDate = isOpen ? end : lastDisposal ?? lastActivity;
  const irrFlows = [...flows.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : KIND_ORDER[a.kind] - KIND_ORDER[b.kind]));

  let irr: ReturnFigure;
  if (!hasExposure || firstDate === null) {
    irr = unavailableReturn("MWR", "INSUFFICIENT_DATA", null, estimated);
  } else if (!openingExposure && !isOpen && firstActivity !== null && firstActivity === lastActivity && irrFlows.length > 0) {
    // Bought and sold on one day: a zero-day span, on which no rate can be established.
    irr = unavailableReturn("MWR", "SAME_DAY", { start: firstActivity, end: firstActivity, days: 1 }, estimated);
  } else if (isOpen && endValue.isZero()) {
    // Open but valued at zero: an unpriced position, not a total loss.
    irr = unavailableReturn("MWR", "INSUFFICIENT_DATA", { start: firstDate, end, days: daysBetween(firstDate, end) + 1 }, true);
  } else {
    const windowEnd = isOpen ? end : maxDate(lastActivity ?? firstDate, firstDate);
    const window = { start: firstDate, end: windowEnd, days: daysBetween(firstDate, windowEnd) + 1 };
    const cashFlows: CashFlow[] = irrFlows.map((f) => ({ date: f.date, amount: toStatFloat(f.amount) }));
    irr = windowMwr(cashFlows, window, estimated);
  }

  return {
    hasExposure,
    isOpen,
    firstDate,
    lastDate,
    holdingDays: firstDate && lastDate ? Math.max(0, daysBetween(firstDate, lastDate)) : 0,
    openingValue,
    purchaseOutlay,
    capitalDeployed: openingValue.plus(purchaseOutlay),
    proceeds,
    realised,
    unrealisedStart,
    unrealised,
    unrealisedChange,
    income,
    fees,
    total,
    contribution,
    endQuantity,
    endValue,
    endCostBasis,
    irrFlows,
    irr
  };
}

/** Inception-to-date realised gain and income up to `end`. */
export function lifetimeTotals(positions: PositionHistory[], end: LocalDate): { realised: Decimal; income: Decimal } {
  let realised = ZERO;
  let income = ZERO;
  for (const p of positions) {
    for (const row of p.activity) {
      if (row.date > end) break;
      realised = realised.plus(row.realisedGain);
      income = income.plus(row.income);
    }
  }
  return { realised, income };
}

function maxDate(a: LocalDate, b: LocalDate): LocalDate {
  return a >= b ? a : b;
}
