/**
 * In-memory readers over the user's valuation snapshot (docs/ARCHITECTURE.md "Valuation
 * Snapshot") and ledger (through the ledger loader). Every reader is scoped to the user's own
 * stored build and to the scope's account ids, which are always a subset of the user's
 * accounts. Results are memoised on the request's context, so the sections of one page share
 * them.
 *
 * Each function returns exactly what its SQL predecessor returned over the valuation tables:
 * values are the stored decimals and every sum is exact; nothing here converts to float
 * except the chart and statistics columns through `toStatFloat`.
 */
import type { TransactionSource, TransactionType } from "@prisma/client";
import { addDays, daysBetween, eachDay, toLocalDate } from "@/lib/analytics/dates";
import { toStatFloat } from "@/lib/analytics/math/boundary";
import { ALWAYS_ESTIMATED_SOURCES, holdingEstimated, isMaterialEstimateDay, MARKET_CARRY_TOLERANCE_DAYS, windowEstimatesMaterial } from "@/lib/analytics/math/estimates";
import type { PositionActivityRow, PositionSnapshot } from "@/lib/analytics/math/holding-returns";
import { applyGrossTradeLegs } from "@/lib/analytics/services/gross-trades";
import { memo } from "@/lib/analytics/services/memo";
import type { AnalyticsContext } from "@/lib/analytics/services/query";
import { requestSnapshot, requestTransactions } from "@/lib/analytics/services/request";
import type { LocalDate, PriceSource } from "@/lib/analytics/types";
import { D, Decimal } from "@/lib/decimal";
import { LedgerStepper, type LedgerTransactionInput } from "@/lib/ledger/stepper";
import { ExactSum, type AccountSeries, type PositionSeries } from "@/lib/valuation/snapshot";
import type { ValuationSnapshotView } from "@/lib/valuation/snapshot-store";

const ZERO = new Decimal(0);
const dec = (v: string | null | undefined): Decimal => (v === null || v === undefined ? ZERO : D(v));

/** The request's decoded snapshot (one per build and request). */
export function loadSnapshotView(ctx: AnalyticsContext): Promise<ValuationSnapshotView> {
  const run = ctx.run;
  if (!run) return Promise.reject(new Error("No stored valuation"));
  return memo(ctx, `snapshot|${run.id}`, () => requestSnapshot(ctx.prisma, ctx.vault, run.id));
}

function scopeKey(ctx: AnalyticsContext, name: string, ...extra: string[]): string {
  return [name, ctx.run?.id ?? "none", ctx.userId, ctx.query.accountIds.join(","), ...extra].join("|");
}

/** The scope's account series, in account id order. */
function scopeAccounts(view: ValuationSnapshotView, ctx: AnalyticsContext): AccountSeries[] {
  const accounts = view.accounts();
  return [...new Set(ctx.query.accountIds)]
    .sort()
    .map((id) => accounts.get(id))
    .filter((a): a is AccountSeries => a !== undefined);
}

/** Index positions of the scope's position series (ascending account, then instrument). */
function scopePositions(view: ValuationSnapshotView, ctx: AnalyticsContext, filter?: (instrumentId: string, firstDate: LocalDate, lastDate: LocalDate) => boolean): number[] {
  const scope = new Set(ctx.query.accountIds);
  return view.positions().select((entry) => scope.has(entry.accountId) && (!filter || filter(entry.instrumentId, entry.firstDate, entry.lastDate)));
}

/** A position-day counts as estimate-priced for the flag (math/estimates.ts). */
const ALWAYS_ESTIMATED = new Set<string>(ALWAYS_ESTIMATED_SOURCES);
function flagEstimate(series: PositionSeries, i: number, includeUnpriced: boolean): boolean {
  const source = series.priceSource(i);
  if (ALWAYS_ESTIMATED.has(source) || (includeUnpriced && source === "UNPRICED")) return true;
  if (source !== "MARKET_STALE") return false;
  const priceDate = series.priceDate(i);
  return priceDate === null || daysBetween(priceDate, series.dates[i]) > MARKET_CARRY_TOLERANCE_DAYS;
}

// ---------------------------------------------------------------------------
// Scope daily series: PortfolioDay summed over the scope's accounts
// ---------------------------------------------------------------------------

export type ScopeSeries = {
  start: LocalDate | null;
  end: LocalDate | null;
  dates: LocalDate[];
  total: Decimal[];
  holdings: Decimal[];
  cash: Decimal[];
  flow: Decimal[]; // externalFlow
  grossIn: Decimal[]; // deposits + in-kind receipts (BUILD_NOTES ruling 17)
  grossOut: Decimal[]; // withdrawals + in-kind transfers out (magnitude)
  dividends: Decimal[];
  interest: Decimal[];
  fees: Decimal[];
  fx: Decimal[];
  /** Money that left one of the scope's accounts for another on the day (`ownTransfers`) and
   *  money that arrived from another of them (`ownTransfersIn`). Neither is in a flow column
   *  (`applyOwnTransfers`); read a window's amount with `windowOwnTransfers`. */
  ownTransfers: Decimal[];
  ownTransfersIn: Decimal[];
  marketPriced: Decimal[];
  unpriced: number[];
  /** Day quality: 0 market, 1 estimated, 2 incomplete. Exact: for chart points. */
  quality: number[];
  /** Estimate-priced securities for the "includes estimated prices" flag (math/estimates.ts). */
  flagEstimated: Decimal[];
  /** Whether estimates are material on the day (math/estimates.ts `isMaterialEstimateDay`). */
  material: boolean[];
  totalNum: number[];
  flowNum: number[];
  /** Indices of days with a non-zero external flow, ascending. */
  flowDays: number[];
  prefix: Record<"flow" | "grossIn" | "grossOut" | "dividends" | "interest" | "fees" | "fx" | "ownTransfers" | "ownTransfersIn", Decimal[]> & {
    estimatedDays: number[];
    incompleteDays: number[];
    materialDays: number[];
  };
};

type SeriesRow = {
  date: Date;
  holdings: string;
  cash: string;
  total: string;
  flow: string;
  gross_in: string;
  gross_out: string;
  dividends: string;
  interest: string;
  fees: string;
  fx: string;
  market_priced: string;
  unpriced: number;
};

export type SeriesInput = {
  date: LocalDate;
  holdings: Decimal;
  cash: Decimal;
  total: Decimal;
  flow: Decimal;
  grossIn: Decimal;
  grossOut: Decimal;
  dividends: Decimal;
  interest: Decimal;
  fees: Decimal;
  fx: Decimal;
  marketPriced: Decimal;
  unpriced: number;
  /** Estimate-priced securities for the flag; absent means none. */
  flagEstimated?: Decimal;
  /** Set by `applyOwnTransfers`; absent means none. */
  ownTransfers?: Decimal;
  ownTransfersIn?: Decimal;
};

function emptySeries(): ScopeSeries {
  return {
    start: null,
    end: null,
    dates: [],
    total: [],
    holdings: [],
    cash: [],
    flow: [],
    grossIn: [],
    grossOut: [],
    dividends: [],
    interest: [],
    fees: [],
    fx: [],
    ownTransfers: [],
    ownTransfersIn: [],
    marketPriced: [],
    unpriced: [],
    quality: [],
    flagEstimated: [],
    material: [],
    totalNum: [],
    flowNum: [],
    flowDays: [],
    prefix: {
      flow: [ZERO],
      grossIn: [ZERO],
      grossOut: [ZERO],
      dividends: [ZERO],
      interest: [ZERO],
      fees: [ZERO],
      fx: [ZERO],
      ownTransfers: [ZERO],
      ownTransfersIn: [ZERO],
      estimatedDays: [0],
      incompleteDays: [0],
      materialDays: [0]
    }
  };
}

/** Builds a dense daily series from ascending rows (a missing day carries values, no flows). */
function seriesFrom(rows: SeriesInput[]): ScopeSeries {
  const s = emptySeries();
  if (rows.length === 0) return s;
  const byDate = new Map(rows.map((r) => [r.date, r]));
  s.start = rows[0].date;
  s.end = rows[rows.length - 1].date;
  let previous: SeriesInput | undefined;
  for (const date of eachDay(s.start, s.end)) {
    const row = byDate.get(date);
    const carried = row ?? previous;
    const holdings = carried?.holdings ?? ZERO;
    const marketPriced = carried?.marketPriced ?? ZERO;
    const unpriced = carried?.unpriced ?? 0;
    const total = carried?.total ?? ZERO;
    const flow = row?.flow ?? ZERO;
    s.dates.push(date);
    s.holdings.push(holdings);
    s.cash.push(carried?.cash ?? ZERO);
    s.total.push(total);
    s.flow.push(flow);
    s.grossIn.push(row?.grossIn ?? ZERO);
    s.grossOut.push(row?.grossOut ?? ZERO);
    s.dividends.push(row?.dividends ?? ZERO);
    s.interest.push(row?.interest ?? ZERO);
    s.fees.push(row?.fees ?? ZERO);
    s.fx.push(row?.fx ?? ZERO);
    s.ownTransfers.push(row?.ownTransfers ?? ZERO);
    s.ownTransfersIn.push(row?.ownTransfersIn ?? ZERO);
    s.marketPriced.push(marketPriced);
    s.unpriced.push(unpriced);
    s.quality.push(unpriced > 0 ? 2 : holdings.eq(marketPriced) ? 0 : 1);
    const flagEstimated = carried?.flagEstimated ?? ZERO;
    s.flagEstimated.push(flagEstimated);
    s.material.push(isMaterialEstimateDay(flagEstimated, unpriced, total));
    s.totalNum.push(toStatFloat(total));
    s.flowNum.push(toStatFloat(flow));
    if (!flow.isZero()) s.flowDays.push(s.dates.length - 1);
    if (row) previous = row;
  }
  const keys = ["flow", "grossIn", "grossOut", "dividends", "interest", "fees", "fx", "ownTransfers", "ownTransfersIn"] as const;
  for (const key of keys) {
    const prefix = s.prefix[key];
    let running = ZERO;
    for (const value of s[key]) {
      if (!value.isZero()) running = running.plus(value);
      prefix.push(running);
    }
  }
  for (let i = 0; i < s.quality.length; i++) {
    const q = s.quality[i];
    s.prefix.estimatedDays.push(s.prefix.estimatedDays[i] + (q >= 1 ? 1 : 0));
    s.prefix.incompleteDays.push(s.prefix.incompleteDays[i] + (q === 2 ? 1 : 0));
    s.prefix.materialDays.push(s.prefix.materialDays[i] + (s.material[i] ? 1 : 0));
  }
  return s;
}

export function buildScopeSeries(
  rows: Array<{ date: LocalDate } & Omit<SeriesRow, "date">>,
  flagEstimates: ReadonlyMap<LocalDate, Decimal> = new Map(),
  transfers: readonly ScopeTransfer[] = []
): ScopeSeries {
  return seriesFrom(
    applyOwnTransfers(
      rows.map((r) => ({
        flagEstimated: flagEstimates.get(r.date),
        date: r.date,
        holdings: dec(r.holdings),
        cash: dec(r.cash),
        total: dec(r.total),
        flow: dec(r.flow),
        grossIn: dec(r.gross_in),
        grossOut: dec(r.gross_out),
        dividends: dec(r.dividends),
        interest: dec(r.interest),
        fees: dec(r.fees),
        fx: dec(r.fx),
        marketPriced: dec(r.market_priced),
        unpriced: r.unpriced
      })),
      transfers
    )
  );
}

// ---------------------------------------------------------------------------
// Transfers between the scope's own accounts
// ---------------------------------------------------------------------------

/**
 * An applied movement of money from one of the user's accounts to another, as the valuation
 * build stored it: the day each leg was applied and its value in base currency, both positive.
 */
export type ScopeTransfer = {
  outAccountId: string;
  outDate: LocalDate;
  outValue: Decimal;
  inAccountId: string;
  inDate: LocalDate;
  inValue: Decimal;
  /** The money's currency and amount (positive); absent from builds before engine version 7. */
  currency?: string;
  amount?: Decimal;
  /**
   * Foreign money only: its base-currency value on each day from the earlier leg's day to the
   * day before the later leg's, at that day's rate (`ValuationTransferRow.transit`). Absent, the
   * money is worth the earlier leg's value on each of those days.
   */
  transit?: Decimal[];
};

/**
 * The money of a transfer that the two accounts' own rows miss or hold twice on `date`, signed:
 * positive while it has left and not arrived (the accounts miss it), negative when the broker
 * dated the arrival first (both accounts hold it), zero outside those days. Value at that day's
 * rate for foreign money.
 */
export function transferInTransit(t: ScopeTransfer, date: LocalDate): Decimal {
  const forward = t.outDate < t.inDate;
  const [from, to] = forward ? [t.outDate, t.inDate] : [t.inDate, t.outDate];
  if (date < from || date >= to) return ZERO;
  const value = t.transit?.[daysBetween(from, date)] ?? (forward ? t.outValue : t.inValue);
  return forward ? value : value.negated();
}

/** Money in transit between the scope's accounts on one day, by currency (`transitCashAt`). */
export type TransitCash = { currency: string; balance: Decimal; value: Decimal; accountIds: string[] };

/**
 * What the scope's own accounts miss (positive) or hold twice (negative) on `date` because
 * money is moving between two of them, by currency: the line a combined breakdown adds so its
 * rows add up to the combined value (`applyOwnTransfers` holds the same amount in `cash`).
 * `baseCurrency` stands in for the currency of a build that did not record it.
 */
export function transitCashAt(transfers: readonly ScopeTransfer[], date: LocalDate, baseCurrency: string): TransitCash[] {
  const out = new Map<string, TransitCash>();
  for (const t of transfers) {
    const value = transferInTransit(t, date);
    if (value.isZero()) continue;
    const currency = t.currency ?? baseCurrency;
    const sign = value.isNegative() ? -1 : 1;
    const amount = (t.amount ?? (sign > 0 ? t.outValue : t.inValue)).times(sign);
    const entry = out.get(currency) ?? { currency, balance: ZERO, value: ZERO, accountIds: [] };
    entry.balance = entry.balance.plus(amount);
    entry.value = entry.value.plus(value);
    entry.accountIds = [...new Set([...entry.accountIds, t.outAccountId, t.inAccountId])].sort();
    out.set(currency, entry);
  }
  return [...out.values()].filter((c) => !c.value.isZero()).sort((a, b) => a.currency.localeCompare(b.currency));
}

/**
 * Removes transfers between accounts that are both in a combined series from its money in and
 * out. Each account's own rows keep the withdrawal and the
 * deposit: for one account alone the money did leave or arrive. In the combined rows:
 *
 * - the out leg comes off `grossOut` and the in leg off `grossIn`, and `flow` loses both, so
 *   gross deposits less gross withdrawals still equals net flow;
 * - while the money is between the accounts it is held once in `total` and `cash`
 *   (`transferInTransit`): added from the out day to the day before the in day, or, if a broker
 *   dates the arrival first, taken off from the in day to the day before the out day, when both
 *   accounts hold it. Foreign money is valued at each day's rate (`transit`), as account cash is;
 * - what the money gained or lost in base currency on the way (`inValue − outValue`, non-zero
 *   only for foreign currency on different days) is an FX effect, on each day by that day's
 *   change in its value, exactly as if one account had held it throughout.
 *
 * So value(d) − value(d − 1) − flow(d) − fx(d) is unchanged on every day and no day shows a fall
 * and a rise for money that was only moving. `rows` must hold every day the transfers touch, as the
 * account-day series do; they are changed in place. With no transfers nothing changes.
 *
 * `flowOnly` is for rows that carry no gross legs or FX effect (the combined account rows):
 * only `flow`, `total`, and `cash` change, so the columns left at zero stay zero.
 */
export function applyOwnTransfers(rows: SeriesInput[], transfers: readonly ScopeTransfer[], opts: { flowOnly?: boolean } = {}): SeriesInput[] {
  if (transfers.length === 0) return rows;
  const byDate = new Map(rows.map((r) => [r.date, r]));
  for (const t of transfers) {
    const out = byDate.get(t.outDate);
    const arrived = byDate.get(t.inDate);
    if (!out || !arrived) continue;
    out.flow = out.flow.plus(t.outValue);
    arrived.flow = arrived.flow.minus(t.inValue);
    if (!opts.flowOnly) {
      out.grossOut = out.grossOut.minus(t.outValue);
      out.ownTransfers = (out.ownTransfers ?? ZERO).plus(t.outValue);
      arrived.grossIn = arrived.grossIn.minus(t.inValue);
      arrived.ownTransfersIn = (arrived.ownTransfersIn ?? ZERO).plus(t.inValue);
      // The flows taken off move into FX on their days; with the change in the held-once value
      // below, the day's FX is the money's own revaluation (zero in base currency).
      out.fx = out.fx.minus(t.outValue);
      arrived.fx = arrived.fx.plus(t.inValue);
    }
    const [from, to] = t.outDate < t.inDate ? [t.outDate, t.inDate] : [t.inDate, t.outDate];
    let previous = ZERO;
    for (let date = from; date <= to; date = addDays(date, 1)) {
      const inTransit = transferInTransit(t, date);
      const row = byDate.get(date);
      if (row) {
        row.total = row.total.plus(inTransit);
        row.cash = row.cash.plus(inTransit);
        if (!opts.flowOnly) row.fx = row.fx.plus(inTransit).minus(previous);
      }
      previous = inTransit;
    }
  }
  return rows;
}

/** The build's applied transfers with both accounts in the scope; none unless the scope has two accounts. */
export function loadScopeTransfers(ctx: AnalyticsContext): Promise<ScopeTransfer[]> {
  return memo(ctx, scopeKey(ctx, "transfers"), async () => {
    if (!ctx.run) throw new Error("No stored valuation");
    const scope = new Set(ctx.query.accountIds);
    if (scope.size < 2) return [];
    const view = await loadSnapshotView(ctx);
    return view
      .summary()
      .transfers.filter((t) => scope.has(t.outAccountId) && scope.has(t.inAccountId))
      .sort((a, b) => (a.outDate < b.outDate ? -1 : a.outDate > b.outDate ? 1 : a.linkId < b.linkId ? -1 : a.linkId > b.linkId ? 1 : 0))
      .map(({ outAccountId, outDate, outValue, inAccountId, inDate, inValue, currency, amount, transit }) => ({
        outAccountId,
        outDate,
        outValue,
        inAccountId,
        inDate,
        inValue,
        ...(currency !== undefined ? { currency } : {}),
        ...(amount !== undefined ? { amount } : {}),
        ...(transit ? { transit } : {})
      }));
  });
}

export function loadScopeSeries(ctx: AnalyticsContext): Promise<ScopeSeries> {
  return memo(ctx, scopeKey(ctx, "series"), async () => {
    if (!ctx.run) throw new Error("No stored valuation");
    if (ctx.query.accountIds.length === 0) return buildScopeSeries([]);
    const [view, estimates, transfers] = await Promise.all([loadSnapshotView(ctx), loadFlagEstimates(ctx), loadScopeTransfers(ctx)]);
    const byDate = new Map<LocalDate, Decimal>();
    for (const perAccount of estimates.values()) for (const [date, value] of perAccount) byDate.set(date, (byDate.get(date) ?? ZERO).plus(value));
    return seriesFrom(applyOwnTransfers(sumAccountDays(scopeAccounts(view, ctx)).map((r) => ({ ...r, flagEstimated: byDate.get(r.date) })), transfers));
  });
}

/** Gross money in on an account-day: deposits plus in-kind receipts (BUILD_NOTES ruling 17). */
function grossIn(deposits: Decimal, withdrawals: Decimal, externalFlow: Decimal): Decimal {
  return deposits.plus(Decimal.max(externalFlow.minus(deposits).plus(withdrawals), ZERO));
}

/** Gross money out: withdrawals plus in-kind transfers out (magnitude). */
function grossOut(deposits: Decimal, withdrawals: Decimal, externalFlow: Decimal): Decimal {
  return withdrawals.plus(Decimal.max(deposits.minus(withdrawals).minus(externalFlow), ZERO));
}

type DaySums = {
  date: LocalDate;
  holdings: ExactSum;
  cash: ExactSum;
  total: ExactSum;
  flow: ExactSum;
  grossIn: ExactSum;
  grossOut: ExactSum;
  dividends: ExactSum;
  interest: ExactSum;
  fees: ExactSum;
  fx: ExactSum;
  marketPriced: ExactSum;
  unpriced: number;
};

const BIG_ZERO = BigInt(0);
const bigMax = (a: bigint, b: bigint) => (a > b ? a : b);

/**
 * Account-days summed by date over the given accounts, ascending (the old GROUP BY date).
 * Sums are exact (`ExactSum`) and become Decimals once per date and field.
 */
function sumAccountDays(accounts: AccountSeries[]): SeriesInput[] {
  const byDate = new Map<LocalDate, DaySums>();
  for (const a of accounts) {
    const holdings = a.column("holdingsValue");
    const cash = a.column("cashValue");
    const total = a.column("totalValue");
    const deposits = a.column("deposits");
    const withdrawals = a.column("withdrawals");
    const flow = a.column("externalFlow");
    const dividends = a.column("dividends");
    const interest = a.column("interest");
    const fees = a.column("fees");
    const fx = a.column("fxEffect");
    const marketPriced = a.column("marketPricedValue");
    const unpriced = a.unpricedPositions();
    for (let i = 0; i < a.length; i++) {
      const date = a.dates[i];
      let e = byDate.get(date);
      if (!e) {
        e = {
          date,
          holdings: new ExactSum(),
          cash: new ExactSum(),
          total: new ExactSum(),
          flow: new ExactSum(),
          grossIn: new ExactSum(),
          grossOut: new ExactSum(),
          dividends: new ExactSum(),
          interest: new ExactSum(),
          fees: new ExactSum(),
          fx: new ExactSum(),
          marketPriced: new ExactSum(),
          unpriced: 0
        };
        byDate.set(date, e);
      }
      holdings.addTo(e.holdings, i);
      cash.addTo(e.cash, i);
      total.addTo(e.total, i);
      marketPriced.addTo(e.marketPriced, i);
      e.unpriced += unpriced[i];
      dividends.addTo(e.dividends, i);
      interest.addTo(e.interest, i);
      fees.addTo(e.fees, i);
      fx.addTo(e.fx, i);
      if (!flow.isZero(i) || !deposits.isZero(i) || !withdrawals.isZero(i)) {
        const d = deposits.scaledAt(i);
        const w = withdrawals.scaledAt(i);
        const f = flow.scaledAt(i);
        flow.addTo(e.flow, i);
        // Gross in: deposits plus in-kind receipts; gross out: withdrawals plus in-kind
        // transfers out (BUILD_NOTES ruling 17), exactly as grossIn() and grossOut().
        e.grossIn.addScaled(d + bigMax(f - d + w, BIG_ZERO));
        e.grossOut.addScaled(w + bigMax(d - w - f, BIG_ZERO));
      }
    }
  }
  return [...byDate.values()]
    .sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0))
    .map((e) => ({
      date: e.date,
      holdings: e.holdings.value(),
      cash: e.cash.value(),
      total: e.total.value(),
      flow: e.flow.value(),
      grossIn: e.grossIn.value(),
      grossOut: e.grossOut.value(),
      dividends: e.dividends.value(),
      interest: e.interest.value(),
      fees: e.fees.value(),
      fx: e.fx.value(),
      marketPriced: e.marketPriced.value(),
      unpriced: e.unpriced
    }));
}

/**
 * Estimate-priced security value per account and day for the "includes estimated prices" flag
 * (math/estimates.ts): broker-snapshot and trade-derived prices, and market closes carried more
 * than MARKET_CARRY_TOLERANCE_DAYS. Sparse: only days with such a position. Unpriced positions
 * come from the account-day's unpriced count.
 */
export function loadFlagEstimates(ctx: AnalyticsContext): Promise<Map<string, Map<LocalDate, Decimal>>> {
  return memo(ctx, scopeKey(ctx, "flag-estimates"), async () => {
    if (!ctx.run) throw new Error("No stored valuation");
    const out = new Map<string, Map<LocalDate, Decimal>>();
    if (ctx.query.accountIds.length === 0) return out;
    const view = await loadSnapshotView(ctx);
    const blob = view.positions();
    for (const p of scopePositions(view, ctx)) {
      const series = blob.series(p);
      const quantity = series.column("quantity");
      const value = series.column("value");
      for (let i = 0; i < series.length; i++) {
        if (quantity.isZero(i) || !flagEstimate(series, i, false)) continue;
        let perAccount = out.get(series.accountId);
        if (!perAccount) {
          perAccount = new Map();
          out.set(series.accountId, perAccount);
        }
        const date = series.dates[i];
        perAccount.set(date, (perAccount.get(date) ?? ZERO).plus(value.at(i)));
      }
    }
    return out;
  });
}

/** Index of `date` in the series; −1 before it starts, the last index after it ends. */
export function seriesIndex(s: ScopeSeries, date: LocalDate): number {
  if (!s.start || date < s.start) return -1;
  if (s.end && date > s.end) return s.dates.length - 1;
  let lo = 0;
  let hi = s.dates.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (s.dates[mid] === date) return mid;
    if (s.dates[mid] < date) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi;
}

/** Closing value on `date` (0 before the series starts). */
export function valueAt(s: ScopeSeries, date: LocalDate): Decimal {
  const i = seriesIndex(s, date);
  return i < 0 ? ZERO : s.total[i];
}

/** Σ of a flow column over [start, end] by prefix sums. */
export function windowSum(
  s: ScopeSeries,
  key: keyof ScopeSeries["prefix"] & ("flow" | "grossIn" | "grossOut" | "dividends" | "interest" | "fees" | "fx" | "ownTransfers" | "ownTransfersIn"),
  start: LocalDate,
  end: LocalDate
): Decimal {
  const a = seriesIndex(s, addDays(start, -1));
  const b = seriesIndex(s, end);
  if (b < 0) return ZERO;
  return s.prefix[key][b + 1].minus(s.prefix[key][a + 1]);
}

/**
 * Money moved between two accounts of the scope that is missing from the window's deposits and
 * withdrawals: the total of the transfers with a leg inside the window, each counted once, at
 * the value it arrived with when it arrived inside the window and otherwise at the value it
 * left with. Two different movements in one window add up; one that straddles an end of the
 * window counts once.
 */
export function windowOwnTransfers(transfers: readonly ScopeTransfer[], start: LocalDate, end: LocalDate): Decimal {
  let total = ZERO;
  for (const t of transfers) {
    if (t.inDate >= start && t.inDate <= end) total = total.plus(t.inValue);
    else if (t.outDate >= start && t.outDate <= end) total = total.plus(t.outValue);
  }
  return total;
}

/**
 * Whether a portfolio or account figure over [start, end] carries the "includes estimated
 * prices" flag (math/estimates.ts): estimates material at the opening (start − 1) or closing
 * valuation, or on more than 5% of the window's days.
 */
export function windowEstimated(s: ScopeSeries, start: LocalDate, end: LocalDate): boolean {
  const b = seriesIndex(s, end);
  if (b < 0) return false;
  const openingDate = addDays(start, -1);
  const o = seriesIndex(s, openingDate);
  const openingMaterial = o >= 0 && s.dates[o] === openingDate && s.material[o];
  const a = Math.max(o, -1);
  return windowEstimatesMaterial({
    openingMaterial,
    closingMaterial: s.material[b],
    materialDays: s.prefix.materialDays[b + 1] - s.prefix.materialDays[a + 1],
    days: b - a
  });
}

/**
 * The waterfall's quality under the same rule: MARKET unless estimates are material; then
 * INCOMPLETE when unpriced positions alone are material (at either end or on more than 5% of
 * days), else ESTIMATED. 0 market, 1 estimated, 2 incomplete.
 */
export function windowFlagQuality(s: ScopeSeries, start: LocalDate, end: LocalDate): number {
  if (!windowEstimated(s, start, end)) return 0;
  const b = seriesIndex(s, end);
  const openingDate = addDays(start, -1);
  const o = seriesIndex(s, openingDate);
  const a = Math.max(o, -1);
  const incomplete = windowEstimatesMaterial({
    openingMaterial: o >= 0 && s.dates[o] === openingDate && s.unpriced[o] > 0,
    closingMaterial: s.unpriced[b] > 0,
    materialDays: s.prefix.incompleteDays[b + 1] - s.prefix.incompleteDays[a + 1],
    days: b - a
  });
  return incomplete ? 2 : 1;
}

// ---------------------------------------------------------------------------
// Per-account daily series (byAccount rows and account-like slice returns)
// ---------------------------------------------------------------------------

export type AccountDaily = {
  /** Set by `loadAccountSeries`; with `transfersOut`, lets a combination drop transfers between its accounts. */
  accountId?: string;
  /** Transfers out of this account into another account of the loaded scope (none when absent). */
  transfersOut?: ScopeTransfer[];
  dates: LocalDate[];
  total: Decimal[];
  cash: Decimal[];
  flow: Decimal[];
  unpriced: number[];
  /** Estimate-priced securities for the flag (zero on most days). */
  flagEstimated: Decimal[];
  byDate: Map<LocalDate, number>;
  /**
   * The series `combineAccountSeries` made from this account first and the others after it,
   * kept on these rows: they are loaded per request (`loadAccountSeries` memoises on the
   * request's context), so the cache goes with the request and no module holds a figure.
   */
  combined?: CombinedCache;
};

/** One node per account added to a combination: its series, and the combinations that extend it. */
type CombinedCache = { series?: ScopeSeries; next?: Map<AccountDaily, CombinedCache> };

export function loadAccountSeries(ctx: AnalyticsContext): Promise<Map<string, AccountDaily>> {
  return memo(ctx, scopeKey(ctx, "accounts"), async () => {
    if (!ctx.run) throw new Error("No stored valuation");
    const out = new Map<string, AccountDaily>();
    if (ctx.query.accountIds.length === 0) return out;
    const [view, estimates, transfers] = await Promise.all([loadSnapshotView(ctx), loadFlagEstimates(ctx), loadScopeTransfers(ctx)]);
    for (const s of scopeAccounts(view, ctx)) {
      if (s.length === 0) continue;
      const total = s.column("totalValue");
      const cash = s.column("cashValue");
      const flow = s.column("externalFlow");
      const unpriced = s.unpricedPositions();
      const flags = estimates.get(s.accountId);
      const a: AccountDaily = {
        accountId: s.accountId,
        transfersOut: transfers.filter((t) => t.outAccountId === s.accountId),
        dates: [],
        total: [],
        cash: [],
        flow: [],
        unpriced: [],
        flagEstimated: [],
        byDate: new Map()
      };
      for (let i = 0; i < s.length; i++) {
        const date = s.dates[i];
        a.byDate.set(date, a.dates.length);
        a.dates.push(date);
        a.total.push(total.at(i));
        a.cash.push(cash.at(i));
        a.flow.push(flow.at(i));
        a.unpriced.push(unpriced[i]);
        a.flagEstimated.push(flags?.get(date) ?? ZERO);
      }
      out.set(s.accountId, a);
    }
    return out;
  });
}

/**
 * One account's (or several accounts' summed) daily rows as a scope series, for account-scope
 * returns. Holdings are value minus cash and treated as market-priced unless a position was
 * unpriced. A transfer between two of the accounts combined is not a flow of the combination
 * (`applyOwnTransfers`); one account alone keeps every withdrawal and deposit. The series is
 * cached on the first account's loaded rows, keyed by the identity of each other account's rows
 * in order (`AccountDaily.combined`).
 */
export function combineAccountSeries(accounts: AccountDaily[]): ScopeSeries {
  if (accounts.length === 0) return combine(accounts);
  let node = (accounts[0].combined ??= {});
  for (const account of accounts.slice(1)) {
    const next = (node.next ??= new Map());
    let child = next.get(account);
    if (!child) next.set(account, (child = {}));
    node = child;
  }
  return (node.series ??= combine(accounts));
}

function combine(accounts: AccountDaily[]): ScopeSeries {
  // One account's dates are already unique and ascending: the rows need no merge or sort.
  if (accounts.length === 1) {
    const a = accounts[0];
    const rows: SeriesInput[] = new Array(a.dates.length);
    for (let i = 0; i < a.dates.length; i++) {
      const holdings = a.total[i].minus(a.cash[i]);
      rows[i] = { date: a.dates[i], holdings, cash: a.cash[i], total: a.total[i], flow: a.flow[i], grossIn: ZERO, grossOut: ZERO, dividends: ZERO, interest: ZERO, fees: ZERO, fx: ZERO, marketPriced: holdings, unpriced: a.unpriced[i], flagEstimated: a.flagEstimated[i] ?? ZERO };
    }
    return seriesFrom(rows);
  }
  const byDate = new Map<LocalDate, SeriesInput>();
  for (const a of accounts) {
    for (let i = 0; i < a.dates.length; i++) {
      const date = a.dates[i];
      const e = byDate.get(date);
      if (!e) {
        const holdings = a.total[i].minus(a.cash[i]);
        byDate.set(date, { date, holdings, cash: a.cash[i], total: a.total[i], flow: a.flow[i], grossIn: ZERO, grossOut: ZERO, dividends: ZERO, interest: ZERO, fees: ZERO, fx: ZERO, marketPriced: holdings, unpriced: a.unpriced[i], flagEstimated: a.flagEstimated[i] ?? ZERO });
      } else {
        e.total = e.total.plus(a.total[i]);
        e.cash = e.cash.plus(a.cash[i]);
        e.holdings = e.total.minus(e.cash);
        e.marketPriced = e.holdings;
        e.flow = e.flow.plus(a.flow[i]);
        e.unpriced += a.unpriced[i];
        e.flagEstimated = (e.flagEstimated ?? ZERO).plus(a.flagEstimated[i] ?? ZERO);
      }
    }
  }
  const ids = new Set(accounts.map((a) => a.accountId).filter((id): id is string => id !== undefined));
  const within = accounts.flatMap((a) => (a.transfersOut ?? []).filter((t) => ids.has(t.inAccountId)));
  const rows = [...byDate.values()].sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
  // The combined rows carry no gross legs or FX effect, so only flow, value, and cash change.
  return seriesFrom(applyOwnTransfers(rows, within, { flowOnly: true }));
}

/** The valuation's cash value per account on the given dates: `${accountId}|${date}` → value. */
export function loadAccountCashAt(ctx: AnalyticsContext, dates: LocalDate[]): Promise<Map<string, Decimal>> {
  const unique = [...new Set(dates)].sort();
  return memo(ctx, scopeKey(ctx, "cash-at", unique.join(",")), async () => {
    if (!ctx.run) throw new Error("No stored valuation");
    const out = new Map<string, Decimal>();
    if (ctx.query.accountIds.length === 0 || unique.length === 0) return out;
    const view = await loadSnapshotView(ctx);
    for (const s of scopeAccounts(view, ctx)) {
      const cash = s.column("cashValue");
      for (const date of unique) {
        const i = s.indexOf(date);
        if (i >= 0) out.set(`${s.accountId}|${date}`, cash.at(i));
      }
    }
    return out;
  });
}

// ---------------------------------------------------------------------------
// Flow markers: per account, day, and direction (BUILD_NOTES ruling 18)
// ---------------------------------------------------------------------------

export type FlowEntry = { date: LocalDate; accountId: string; kind: "DEPOSIT" | "WITHDRAWAL"; amount: Decimal; count: number };

const FLOW_TYPES = new Set<TransactionType>(["DEPOSIT", "WITHDRAWAL", "TRANSFER_IN", "TRANSFER_OUT", "VEST"]);

export function loadFlowEntries(ctx: AnalyticsContext): Promise<FlowEntry[]> {
  return memo(ctx, scopeKey(ctx, "flows"), async () => {
    if (!ctx.run) throw new Error("No stored valuation");
    if (ctx.query.accountIds.length === 0) return [];
    const [view, ledger, transfers] = await Promise.all([loadSnapshotView(ctx), loadLedger(ctx), loadScopeTransfers(ctx)]);
    // A transfer between two accounts of the scope is not an external flow: each leg comes off
    // its account's marker for the day (amount and count), and a marker left with nothing is dropped.
    const moved = new Map<string, { amount: Decimal; count: number }>();
    for (const t of transfers) {
      for (const [key, value] of [[`${t.outAccountId}|${t.outDate}|WITHDRAWAL`, t.outValue], [`${t.inAccountId}|${t.inDate}|DEPOSIT`, t.inValue]] as const) {
        const entry = moved.get(key) ?? { amount: ZERO, count: 0 };
        moved.set(key, { amount: entry.amount.plus(value), count: entry.count + 1 });
      }
    }
    const counts = new Map<string, number>();
    for (const tx of ledger) {
      if (!FLOW_TYPES.has(tx.type)) continue;
      const kind = tx.type === "WITHDRAWAL" || tx.type === "TRANSFER_OUT" ? "WITHDRAWAL" : "DEPOSIT";
      const key = `${tx.accountId}|${tx.localDate}|${kind}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const days: Array<{ date: LocalDate; accountId: string; grossIn: Decimal; grossOut: Decimal }> = [];
    for (const s of scopeAccounts(view, ctx)) {
      const deposits = s.column("deposits");
      const withdrawals = s.column("withdrawals");
      const flow = s.column("externalFlow");
      for (let i = 0; i < s.length; i++) {
        if (flow.isZero(i) && deposits.isZero(i) && withdrawals.isZero(i)) continue;
        const d = deposits.at(i);
        const w = withdrawals.at(i);
        const f = flow.at(i);
        days.push({ date: s.dates[i], accountId: s.accountId, grossIn: grossIn(d, w, f), grossOut: grossOut(d, w, f) });
      }
    }
    days.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0));
    const out: FlowEntry[] = [];
    for (const r of days) {
      for (const [kind, gross] of [["DEPOSIT", r.grossIn], ["WITHDRAWAL", r.grossOut]] as const) {
        const key = `${r.accountId}|${r.date}|${kind}`;
        const own = moved.get(key);
        const amount = own ? gross.minus(own.amount) : gross;
        if (own ? !amount.gt(0) : amount.isZero()) continue;
        out.push({ date: r.date, accountId: r.accountId, kind, amount, count: Math.max(1, (counts.get(key) ?? 0) - (own?.count ?? 0)) });
      }
    }
    return out;
  });
}

// ---------------------------------------------------------------------------
// Position activity and snapshots (PositionDay)
// ---------------------------------------------------------------------------

export type PricedActivityRow = PositionActivityRow & {
  price: Decimal | null;
  priceCurrency: string | null;
  priceDate: LocalDate | null;
  priceSource: PriceSource;
  fxRate: Decimal | null;
};

export type PositionTrack = {
  key: string; // `${accountId}:${instrumentId}`
  accountId: string;
  instrumentId: string;
  activity: PricedActivityRow[]; // ascending
  firstDate: LocalDate;
};

function activityRow(series: PositionSeries, i: number): PricedActivityRow {
  return {
    date: series.dates[i],
    quantity: series.column("quantity").at(i),
    value: series.column("value").at(i),
    costBasis: series.column("costBasis").at(i),
    tradeCash: series.column("tradeCash").at(i),
    income: series.column("income").at(i),
    fees: series.column("fees").at(i),
    realisedGain: series.column("realisedGain").at(i),
    inKindFlow: series.column("inKindFlow").at(i),
    price: series.column("price").nullableAt(i),
    priceCurrency: series.priceCurrency(i),
    priceDate: series.priceDate(i),
    priceSource: series.priceSource(i),
    fxRate: series.column("fxRate").nullableAt(i)
  };
}

/**
 * Every position-day with activity: a trade, income, fees, a realised gain, an in-kind flow,
 * or a quantity change (splits, adjustments, the first day). All dates, so any period slices it.
 * Days with both buys and sells carry their gross legs from the ledger (`gross-trades.ts`).
 */
export function loadPositionTracks(ctx: AnalyticsContext): Promise<Map<string, PositionTrack>> {
  return memo(ctx, scopeKey(ctx, "tracks"), async () => {
    if (!ctx.run) throw new Error("No stored valuation");
    const tracks = new Map<string, PositionTrack>();
    if (ctx.query.accountIds.length === 0) return tracks;
    const [view, ledger] = await Promise.all([loadSnapshotView(ctx), loadLedger(ctx)]);
    const blob = view.positions();
    for (const p of scopePositions(view, ctx)) {
      const series = blob.series(p);
      const quantity = series.column("quantity");
      const activity = [series.column("tradeCash"), series.column("income"), series.column("fees"), series.column("realisedGain"), series.column("inKindFlow")];
      const track: PositionTrack = { key: series.key, accountId: series.accountId, instrumentId: series.instrumentId, activity: [], firstDate: series.dates[0] };
      for (let i = 0; i < series.length; i++) {
        const active = i === 0 || !quantity.sameAs(i, i - 1) || activity.some((column) => !column.isZero(i));
        if (active) track.activity.push(activityRow(series, i));
      }
      tracks.set(track.key, track);
    }
    applyGrossTradeLegs(tracks, ledger, { baseCurrency: ctx.baseCurrency, valuationDate: ctx.valuationDate });
    return tracks;
  });
}

export type SnapshotRow = PositionSnapshot & {
  accountId: string;
  instrumentId: string;
  date: LocalDate;
  price: Decimal | null;
  priceCurrency: string | null;
  priceDate: LocalDate | null;
  priceSource: PriceSource;
  fxRate: Decimal | null;
};

function snapshotRow(series: PositionSeries, i: number): SnapshotRow {
  return {
    accountId: series.accountId,
    instrumentId: series.instrumentId,
    date: series.dates[i],
    quantity: series.column("quantity").at(i),
    value: series.column("value").at(i),
    costBasis: series.column("costBasis").at(i),
    price: series.column("price").nullableAt(i),
    priceCurrency: series.priceCurrency(i),
    priceDate: series.priceDate(i),
    priceSource: series.priceSource(i),
    fxRate: series.column("fxRate").nullableAt(i)
  };
}

/** Position rows on the given dates: date → position key → row (keys in account, instrument order). */
export function loadSnapshots(ctx: AnalyticsContext, dates: LocalDate[], instrumentIds?: string[]): Promise<Map<LocalDate, Map<string, SnapshotRow>>> {
  const unique = [...new Set(dates)].sort();
  const instrumentKey = instrumentIds ? [...new Set(instrumentIds)].sort().join(",") : "*";
  return memo(ctx, scopeKey(ctx, "snapshots", unique.join(","), instrumentKey), async () => {
    if (!ctx.run) throw new Error("No stored valuation");
    const out = new Map<LocalDate, Map<string, SnapshotRow>>(unique.map((d) => [d, new Map()]));
    if (ctx.query.accountIds.length === 0 || unique.length === 0 || (instrumentIds && instrumentIds.length === 0)) return out;
    const wanted = instrumentIds ? new Set(instrumentIds) : null;
    const first = unique[0];
    const last = unique[unique.length - 1];
    const view = await loadSnapshotView(ctx);
    const blob = view.positions();
    const positions = scopePositions(view, ctx, (instrumentId, firstDate, lastDate) => (!wanted || wanted.has(instrumentId)) && firstDate <= last && lastDate >= first);
    for (const p of positions) {
      const entry = blob.index[p];
      if (!unique.some((date) => date >= entry.firstDate && date <= entry.lastDate)) continue;
      const series = blob.series(p);
      for (const date of unique) {
        const i = series.indexOf(date);
        if (i >= 0) out.get(date)!.set(series.key, snapshotRow(series, i));
      }
    }
    return out;
  });
}

/**
 * Per position over [start, end]: the "includes estimated prices" flag under the holding rule
 * (math/estimates.ts `holdingEstimated`: estimate-priced at the opening snapshot or the end, or
 * on more than 5% of the days held), and the window's position FX effect and embedded fees.
 * Positions with no row from the opening date to the end are absent.
 */
export function loadWindowEstimates(ctx: AnalyticsContext, start: LocalDate, end: LocalDate): Promise<Map<string, { estimated: boolean; fx: Decimal; fees: Decimal }>> {
  return memo(ctx, scopeKey(ctx, "window", start, end), async () => {
    if (!ctx.run) throw new Error("No stored valuation");
    const out = new Map<string, { estimated: boolean; fx: Decimal; fees: Decimal }>();
    if (ctx.query.accountIds.length === 0 || start > end) return out;
    const openingDate = addDays(start, -1);
    const view = await loadSnapshotView(ctx);
    const blob = view.positions();
    for (const p of scopePositions(view, ctx, (_id, firstDate, lastDate) => firstDate <= end && lastDate >= openingDate)) {
      const series = blob.series(p);
      const from = series.lowerBound(openingDate);
      if (from >= series.length || series.dates[from] > end) continue;
      const quantity = series.column("quantity");
      const fxColumn = series.column("fxEffect");
      const feesColumn = series.column("fees");
      let held = 0;
      let estimatedDays = 0;
      let atStart = false;
      let atEnd = false;
      let fx = ZERO;
      let fees = ZERO;
      for (let i = from; i < series.length && series.dates[i] <= end; i++) {
        const date = series.dates[i];
        const open = !quantity.isZero(i);
        const estimate = open && flagEstimate(series, i, true);
        if (date === openingDate && estimate) atStart = true;
        if (date === end && estimate) atEnd = true;
        if (date < start) continue;
        if (open) held += 1;
        if (estimate) estimatedDays += 1;
        if (!fxColumn.isZero(i)) fx = fx.plus(fxColumn.at(i));
        if (!feesColumn.isZero(i)) fees = fees.plus(feesColumn.at(i));
      }
      out.set(series.key, { estimated: holdingEstimated({ atStart, atEnd, estimatedDays, heldDays: held }), fx, fees });
    }
    return out;
  });
}

/** One instrument's position-days in the scope up to `end`, by date then account. */
export async function loadInstrumentDays(ctx: AnalyticsContext, instrumentId: string, end: LocalDate): Promise<PositionDayView[]> {
  const view = await loadSnapshotView(ctx);
  const blob = view.positions();
  const rows: PositionDayView[] = [];
  for (const p of scopePositions(view, ctx, (id, firstDate) => id === instrumentId && firstDate <= end)) {
    const series = blob.series(p);
    for (let i = 0; i < series.length && series.dates[i] <= end; i++) {
      rows.push({ ...snapshotRow(series, i), tradeCash: series.column("tradeCash").at(i), income: series.column("income").at(i), inKindFlow: series.column("inKindFlow").at(i) });
    }
  }
  return rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0));
}

export type PositionDayView = SnapshotRow & { tradeCash: Decimal; income: Decimal; inKindFlow: Decimal };

/** Whether the stored build has any position-day for the instrument. */
export async function snapshotHasInstrument(ctx: AnalyticsContext, instrumentId: string): Promise<boolean> {
  if (!ctx.run) return false;
  const view = await loadSnapshotView(ctx);
  return view.positions().index.some((entry) => entry.instrumentId === instrumentId);
}

// ---------------------------------------------------------------------------
// Ledger transactions (cash by currency, holding detail)
// ---------------------------------------------------------------------------

export type LedgerRow = LedgerTransactionInput & {
  id: string;
  tradeDate: Date;
  localDate: LocalDate;
  type: TransactionType;
  price: Decimal | null;
  quantity: Decimal | null;
  fees: Decimal;
  taxes: Decimal;
  source: TransactionSource;
  externalId: string | null;
};

/** The scope's ledger in stepper order (trade date, then creation, then id), with account and instrument identity. */
export function loadLedger(ctx: AnalyticsContext): Promise<LedgerRow[]> {
  return memo(ctx, scopeKey(ctx, "ledger"), async () => {
    if (ctx.query.accountIds.length === 0) return [];
    const scope = new Set(ctx.query.accountIds);
    const rows = (await memo(ctx, `transactions|${ctx.userId}`, () => requestTransactions(ctx.prisma, ctx.vault))).filter((t) => scope.has(t.accountId));
    const instrumentIds = [...new Set(rows.map((r) => r.instrumentId).filter((id): id is string => id !== null))];
    // The instrument catalogue is shared reference data.
    const instruments = new Map(
      (instrumentIds.length
        ? await ctx.prisma.instrument.findMany({ where: { id: { in: instrumentIds } }, select: { id: true, name: true, symbol: true, currency: true } })
        : []
      ).map((i) => [i.id, i])
    );
    // The loader already returns the project's Decimal; decimal.js values are immutable, so
    // they are shared rather than copied.
    const exact = (value: Decimal) => value;
    const days = new Map<number, LocalDate>();
    const localDate = (instant: Date) => {
      let day = days.get(instant.getTime());
      if (day === undefined) {
        day = toLocalDate(instant, ctx.timeZone);
        days.set(instant.getTime(), day);
      }
      return day;
    };
    return rows.map((t) => {
      const account = ctx.accountById.get(t.accountId)!;
      return {
        id: t.id,
        tradeDate: t.tradeDate,
        localDate: localDate(t.tradeDate),
        accountId: t.accountId,
        instrumentId: t.instrumentId,
        type: t.type,
        currency: t.currency,
        quantity: t.quantity === null ? null : exact(t.quantity),
        price: t.price === null ? null : exact(t.price),
        amount: exact(t.amount),
        fees: exact(t.fees),
        taxes: exact(t.taxes),
        fxRate: t.fxRate === null ? null : exact(t.fxRate),
        source: t.source,
        externalId: t.externalId,
        account: { name: account.name, currency: account.currency, institution: { name: account.broker.name, slug: account.broker.slug } },
        instrument: t.instrumentId ? instruments.get(t.instrumentId) ?? null : null
      };
    });
  });
}

export type CashBalance = { accountId: string; currency: string; balance: Decimal };

/** Ledger cash balances by account and currency at the close of each requested date. */
export async function cashBalancesAt(ctx: AnalyticsContext, dates: LocalDate[]): Promise<Map<LocalDate, CashBalance[]>> {
  const ledger = await loadLedger(ctx);
  const sorted = [...new Set(dates)].sort();
  const out = new Map<LocalDate, CashBalance[]>();
  const stepper = new LedgerStepper();
  let i = 0;
  for (const date of sorted) {
    while (i < ledger.length && ledger[i].localDate <= date) stepper.apply(ledger[i++]);
    out.set(
      date,
      [...stepper.cashBalances()].map((c) => ({ accountId: c.accountId, currency: c.currency, balance: c.balance }))
    );
  }
  return out;
}
