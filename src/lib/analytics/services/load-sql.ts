/**
 * Loaders for the persisted valuation rows (TECH_PLAN 1.3, 5.2). Every query filters on the
 * user's id and the user's own active run id, and on the scope's account ids, which are always
 * a subset of the user's accounts. Results that depend only on (run, scope) are memoised in
 * `dataCache`, so changing the period or page reuses them.
 *
 * Money arrives from Postgres as numeric text and becomes Decimal; nothing here converts to
 * float.
 */
import { Prisma, type PriceSource, type TransactionSource, type TransactionType } from "@prisma/client";
import { addDays, eachDay, fromDbDate, toLocalDate } from "@/lib/analytics/dates";
import { toStatFloat } from "@/lib/analytics/math/boundary";
import { ALWAYS_ESTIMATED_SOURCES, holdingEstimated, isMaterialEstimateDay, MARKET_CARRY_TOLERANCE_DAYS, windowEstimatesMaterial } from "@/lib/analytics/math/estimates";
import type { PositionActivityRow, PositionSnapshot } from "@/lib/analytics/math/holding-returns";
import { dataCache, memo } from "@/lib/analytics/services/cache";
import { applyGrossTradeLegs } from "@/lib/analytics/services/gross-trades";
import type { AnalyticsContext } from "@/lib/analytics/services/query";
import type { LocalDate } from "@/lib/analytics/types";
import { D, Decimal } from "@/lib/decimal";
import { LedgerStepper, type LedgerTransactionInput } from "@/lib/ledger/stepper";

const ZERO = new Decimal(0);
const dec = (v: string | null | undefined): Decimal => (v === null || v === undefined ? ZERO : D(v));

function requireRun(ctx: AnalyticsContext): string {
  if (!ctx.run) throw new Error("No active valuation run");
  return ctx.run.id;
}

function scopeKey(ctx: AnalyticsContext, name: string, ...extra: string[]): string {
  return [name, ctx.run?.id ?? "none", ctx.userId, ctx.query.accountIds.join(","), ...extra].join("|");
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
  prefix: Record<"flow" | "grossIn" | "grossOut" | "dividends" | "interest" | "fees" | "fx", Decimal[]> & {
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

type SeriesInput = {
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
    marketPriced: [],
    unpriced: [],
    quality: [],
    flagEstimated: [],
    material: [],
    totalNum: [],
    flowNum: [],
    flowDays: [],
    prefix: { flow: [ZERO], grossIn: [ZERO], grossOut: [ZERO], dividends: [ZERO], interest: [ZERO], fees: [ZERO], fx: [ZERO], estimatedDays: [0], incompleteDays: [0], materialDays: [0] }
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
  const keys = ["flow", "grossIn", "grossOut", "dividends", "interest", "fees", "fx"] as const;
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

export function buildScopeSeries(rows: Array<{ date: LocalDate } & Omit<SeriesRow, "date">>, flagEstimates: ReadonlyMap<LocalDate, Decimal> = new Map()): ScopeSeries {
  return seriesFrom(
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
    }))
  );
}

export function loadScopeSeries(ctx: AnalyticsContext): Promise<ScopeSeries> {
  return memo(dataCache, scopeKey(ctx, "series"), async () => {
    const runId = requireRun(ctx);
    if (ctx.query.accountIds.length === 0) return buildScopeSeries([]);
    const [rows, estimates] = await Promise.all([loadSeriesRows(ctx, runId), loadFlagEstimates(ctx)]);
    const byDate = new Map<LocalDate, Decimal>();
    for (const perAccount of estimates.values()) for (const [date, value] of perAccount) byDate.set(date, (byDate.get(date) ?? ZERO).plus(value));
    return buildScopeSeries(rows.map((r) => ({ ...r, date: fromDbDate(r.date) })), byDate);
  });
}

function loadSeriesRows(ctx: AnalyticsContext, runId: string): Promise<SeriesRow[]> {
  return ctx.prisma.$queryRaw<SeriesRow[]>(Prisma.sql`
      SELECT "date",
        SUM("holdingsValue")::text AS holdings,
        SUM("cashValue")::text AS cash,
        SUM("totalValue")::text AS total,
        SUM("externalFlow")::text AS flow,
        SUM("deposits" + GREATEST("externalFlow" - "deposits" + "withdrawals", 0))::text AS gross_in,
        SUM("withdrawals" + GREATEST("deposits" - "withdrawals" - "externalFlow", 0))::text AS gross_out,
        SUM("dividends")::text AS dividends,
        SUM("interest")::text AS interest,
        SUM("fees")::text AS fees,
        SUM("fxEffect")::text AS fx,
        SUM("marketPricedValue")::text AS market_priced,
        SUM("unpricedPositions")::int AS unpriced
      FROM "PortfolioDay"
      WHERE "runId" = ${runId} AND "userId" = ${ctx.userId} AND "accountId" IN (${Prisma.join(ctx.query.accountIds)})
      GROUP BY "date"
      ORDER BY "date"`);
}

/**
 * Estimate-priced security value per account and day for the "includes estimated prices" flag
 * (math/estimates.ts): broker-snapshot and trade-derived prices, and market closes carried more
 * than MARKET_CARRY_TOLERANCE_DAYS. Sparse: only days with such a position. Unpriced positions
 * come from PortfolioDay.unpricedPositions.
 */
export function loadFlagEstimates(ctx: AnalyticsContext): Promise<Map<string, Map<LocalDate, Decimal>>> {
  return memo(dataCache, scopeKey(ctx, "flag-estimates"), async () => {
    const runId = requireRun(ctx);
    const out = new Map<string, Map<LocalDate, Decimal>>();
    if (ctx.query.accountIds.length === 0) return out;
    const always = Prisma.join(ALWAYS_ESTIMATED_SOURCES.map((s) => Prisma.sql`${s}::"PriceSource"`));
    const rows = await ctx.prisma.$queryRaw<Array<{ accountId: string; date: Date; value: string }>>(Prisma.sql`
      SELECT "accountId", "date", SUM(value)::text AS value
      FROM "PositionDay"
      WHERE "runId" = ${runId} AND "userId" = ${ctx.userId} AND "accountId" IN (${Prisma.join(ctx.query.accountIds)})
        AND quantity <> 0
        AND ("priceSource" IN (${always})
          OR ("priceSource" = 'MARKET_STALE'::"PriceSource" AND ("priceDate" IS NULL OR "date" - "priceDate" > ${MARKET_CARRY_TOLERANCE_DAYS}::int)))
      GROUP BY "accountId", "date"`);
    for (const r of rows) {
      const perAccount = out.get(r.accountId) ?? new Map<LocalDate, Decimal>();
      perAccount.set(fromDbDate(r.date), D(r.value));
      out.set(r.accountId, perAccount);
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
export function windowSum(s: ScopeSeries, key: keyof ScopeSeries["prefix"] & ("flow" | "grossIn" | "grossOut" | "dividends" | "interest" | "fees" | "fx"), start: LocalDate, end: LocalDate): Decimal {
  const a = seriesIndex(s, addDays(start, -1));
  const b = seriesIndex(s, end);
  if (b < 0) return ZERO;
  return s.prefix[key][b + 1].minus(s.prefix[key][a + 1]);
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
  dates: LocalDate[];
  total: Decimal[];
  cash: Decimal[];
  flow: Decimal[];
  unpriced: number[];
  /** Estimate-priced securities for the flag (zero on most days). */
  flagEstimated: Decimal[];
  byDate: Map<LocalDate, number>;
};

export function loadAccountSeries(ctx: AnalyticsContext): Promise<Map<string, AccountDaily>> {
  return memo(dataCache, scopeKey(ctx, "accounts"), async () => {
    const runId = requireRun(ctx);
    const out = new Map<string, AccountDaily>();
    if (ctx.query.accountIds.length === 0) return out;
    const [rows, estimates] = await Promise.all([
      ctx.prisma.$queryRaw<Array<{ accountId: string; date: Date; total: string; cash: string; flow: string; unpriced: number }>>(Prisma.sql`
        SELECT "accountId", "date", "totalValue"::text AS total, "cashValue"::text AS cash, "externalFlow"::text AS flow, "unpricedPositions" AS unpriced
        FROM "PortfolioDay"
        WHERE "runId" = ${runId} AND "userId" = ${ctx.userId} AND "accountId" IN (${Prisma.join(ctx.query.accountIds)})
        ORDER BY "accountId", "date"`),
      loadFlagEstimates(ctx)
    ]);
    for (const r of rows) {
      let a = out.get(r.accountId);
      if (!a) {
        a = { dates: [], total: [], cash: [], flow: [], unpriced: [], flagEstimated: [], byDate: new Map() };
        out.set(r.accountId, a);
      }
      const date = fromDbDate(r.date);
      a.byDate.set(date, a.dates.length);
      a.dates.push(date);
      a.total.push(D(r.total));
      a.cash.push(D(r.cash));
      a.flow.push(D(r.flow));
      a.unpriced.push(r.unpriced);
      a.flagEstimated.push(estimates.get(r.accountId)?.get(date) ?? ZERO);
    }
    return out;
  });
}

const singleAccountSeries = new WeakMap<AccountDaily, ScopeSeries>();

/**
 * One account's (or several accounts' summed) daily rows as a scope series, for account-scope
 * returns. Holdings are value minus cash and treated as market-priced unless a position was
 * unpriced; a single account's series is cached with its loaded rows.
 */
const combinedSeries = new WeakMap<AccountDaily, Map<string, ScopeSeries>>();

export function combineAccountSeries(accounts: AccountDaily[]): ScopeSeries {
  if (accounts.length === 1) {
    const cached = singleAccountSeries.get(accounts[0]);
    if (cached) return cached;
  } else if (accounts.length > 1) {
    // Combinations are cached on the first account's loaded rows, keyed by the others' identity.
    const key = accounts.map((a) => accountIdentity(a)).join(",");
    const hit = combinedSeries.get(accounts[0])?.get(key);
    if (hit) return hit;
    const series = combine(accounts);
    const map = combinedSeries.get(accounts[0]) ?? new Map<string, ScopeSeries>();
    map.set(key, series);
    combinedSeries.set(accounts[0], map);
    return series;
  }
  const series = combine(accounts);
  if (accounts.length === 1) singleAccountSeries.set(accounts[0], series);
  return series;
}

const identities = new WeakMap<AccountDaily, number>();
let nextIdentity = 1;
function accountIdentity(a: AccountDaily): number {
  let id = identities.get(a);
  if (id === undefined) {
    id = nextIdentity++;
    identities.set(a, id);
  }
  return id;
}

function combine(accounts: AccountDaily[]): ScopeSeries {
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
  return seriesFrom([...byDate.values()].sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0)));
}

/** The valuation's cash value per account on the given dates: `${accountId}|${date}` → value. */
export function loadAccountCashAt(ctx: AnalyticsContext, dates: LocalDate[]): Promise<Map<string, Decimal>> {
  const unique = [...new Set(dates)].sort();
  return memo(dataCache, scopeKey(ctx, "cash-at", unique.join(",")), async () => {
    const runId = requireRun(ctx);
    const out = new Map<string, Decimal>();
    if (ctx.query.accountIds.length === 0 || unique.length === 0) return out;
    const rows = await ctx.prisma.$queryRaw<Array<{ accountId: string; date: Date; cash: string }>>(Prisma.sql`
      SELECT "accountId", "date", "cashValue"::text AS cash
      FROM "PortfolioDay"
      WHERE "runId" = ${runId} AND "userId" = ${ctx.userId} AND "accountId" IN (${Prisma.join(ctx.query.accountIds)})
        AND "date" IN (${Prisma.join(unique.map((d) => Prisma.sql`${d}::date`))})`);
    for (const r of rows) out.set(`${r.accountId}|${fromDbDate(r.date)}`, D(r.cash));
    return out;
  });
}

// ---------------------------------------------------------------------------
// Flow markers: per account, day, and direction (BUILD_NOTES ruling 18)
// ---------------------------------------------------------------------------

export type FlowEntry = { date: LocalDate; accountId: string; kind: "DEPOSIT" | "WITHDRAWAL"; amount: Decimal; count: number };

const FLOW_TYPES: TransactionType[] = ["DEPOSIT", "WITHDRAWAL", "TRANSFER_IN", "TRANSFER_OUT", "VEST"];

export function loadFlowEntries(ctx: AnalyticsContext): Promise<FlowEntry[]> {
  return memo(dataCache, scopeKey(ctx, "flows"), async () => {
    const runId = requireRun(ctx);
    if (ctx.query.accountIds.length === 0) return [];
    const [rows, txs] = await Promise.all([
      ctx.prisma.$queryRaw<Array<{ accountId: string; date: Date; gross_in: string; gross_out: string }>>(Prisma.sql`
        SELECT "accountId", "date",
          ("deposits" + GREATEST("externalFlow" - "deposits" + "withdrawals", 0))::text AS gross_in,
          ("withdrawals" + GREATEST("deposits" - "withdrawals" - "externalFlow", 0))::text AS gross_out
        FROM "PortfolioDay"
        WHERE "runId" = ${runId} AND "userId" = ${ctx.userId} AND "accountId" IN (${Prisma.join(ctx.query.accountIds)})
          AND ("externalFlow" <> 0 OR "deposits" <> 0 OR "withdrawals" <> 0)
        ORDER BY "date", "accountId"`),
      ctx.prisma.transaction.findMany({
        where: { userId: ctx.userId, accountId: { in: ctx.query.accountIds }, type: { in: FLOW_TYPES } },
        select: { accountId: true, type: true, tradeDate: true }
      })
    ]);
    const counts = new Map<string, number>();
    for (const tx of txs) {
      const kind = tx.type === "WITHDRAWAL" || tx.type === "TRANSFER_OUT" ? "WITHDRAWAL" : "DEPOSIT";
      const key = `${tx.accountId}|${toLocalDate(tx.tradeDate, ctx.timeZone)}|${kind}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const out: FlowEntry[] = [];
    for (const r of rows) {
      const date = fromDbDate(r.date);
      for (const [kind, amount] of [["DEPOSIT", D(r.gross_in)], ["WITHDRAWAL", D(r.gross_out)]] as const) {
        if (amount.isZero()) continue;
        out.push({ date, accountId: r.accountId, kind, amount, count: Math.max(1, counts.get(`${r.accountId}|${date}|${kind}`) ?? 0) });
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

type ActivitySqlRow = {
  accountId: string;
  instrumentId: string;
  date: Date;
  quantity: string;
  value: string;
  cost: string;
  trade_cash: string;
  income: string;
  fees: string;
  realised: string;
  in_kind: string;
  price: string | null;
  priceCurrency: string | null;
  priceDate: Date | null;
  priceSource: PriceSource;
  fx_rate: string | null;
};

/**
 * Every position-day with activity: a trade, income, fees, a realised gain, an in-kind flow,
 * or a quantity change (splits, adjustments, the first day). All dates, so any period slices it.
 * Days with both buys and sells carry their gross legs from the ledger (`gross-trades.ts`).
 */
export function loadPositionTracks(ctx: AnalyticsContext): Promise<Map<string, PositionTrack>> {
  return memo(dataCache, scopeKey(ctx, "tracks"), async () => {
    const runId = requireRun(ctx);
    const tracks = new Map<string, PositionTrack>();
    if (ctx.query.accountIds.length === 0) return tracks;
    const [rows, ledger] = await Promise.all([loadActivityRows(ctx, runId), loadLedger(ctx)]);
    for (const r of rows) {
      const key = `${r.accountId}:${r.instrumentId}`;
      const date = fromDbDate(r.date);
      let track = tracks.get(key);
      if (!track) {
        track = { key, accountId: r.accountId, instrumentId: r.instrumentId, activity: [], firstDate: date };
        tracks.set(key, track);
      }
      track.activity.push({
        date,
        quantity: D(r.quantity),
        value: D(r.value),
        costBasis: D(r.cost),
        tradeCash: D(r.trade_cash),
        income: D(r.income),
        fees: D(r.fees),
        realisedGain: D(r.realised),
        inKindFlow: D(r.in_kind),
        price: r.price === null ? null : D(r.price),
        priceCurrency: r.priceCurrency,
        priceDate: r.priceDate ? fromDbDate(r.priceDate) : null,
        priceSource: r.priceSource,
        fxRate: r.fx_rate === null ? null : D(r.fx_rate)
      });
    }
    applyGrossTradeLegs(tracks, ledger, { baseCurrency: ctx.baseCurrency, valuationDate: ctx.valuationDate });
    return tracks;
  });
}

function loadActivityRows(ctx: AnalyticsContext, runId: string): Promise<ActivitySqlRow[]> {
  return ctx.prisma.$queryRaw<ActivitySqlRow[]>(Prisma.sql`
      SELECT "accountId", "instrumentId", "date", quantity::text AS quantity, value::text AS value, "costBasis"::text AS cost,
        "tradeCash"::text AS trade_cash, income::text AS income, fees::text AS fees, "realisedGain"::text AS realised,
        "inKindFlow"::text AS in_kind, price::text AS price, "priceCurrency", "priceDate", "priceSource", "fxRate"::text AS fx_rate
      FROM (
        SELECT p.*, LAG(quantity) OVER (PARTITION BY "accountId", "instrumentId" ORDER BY "date") AS prev_qty
        FROM "PositionDay" p
        WHERE "runId" = ${runId} AND "userId" = ${ctx.userId} AND "accountId" IN (${Prisma.join(ctx.query.accountIds)})
      ) d
      WHERE "tradeCash" <> 0 OR income <> 0 OR fees <> 0 OR "realisedGain" <> 0 OR "inKindFlow" <> 0
        OR prev_qty IS NULL OR prev_qty <> quantity
      ORDER BY "accountId", "instrumentId", "date"`);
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

/** Position rows on the given dates: date → position key → row. */
export function loadSnapshots(ctx: AnalyticsContext, dates: LocalDate[], instrumentIds?: string[]): Promise<Map<LocalDate, Map<string, SnapshotRow>>> {
  const unique = [...new Set(dates)].sort();
  const instrumentKey = instrumentIds ? [...new Set(instrumentIds)].sort().join(",") : "*";
  return memo(dataCache, scopeKey(ctx, "snapshots", unique.join(","), instrumentKey), async () => {
    const runId = requireRun(ctx);
    const out = new Map<LocalDate, Map<string, SnapshotRow>>(unique.map((d) => [d, new Map()]));
    if (ctx.query.accountIds.length === 0 || unique.length === 0 || (instrumentIds && instrumentIds.length === 0)) return out;
    const instrumentFilter = instrumentIds ? Prisma.sql`AND "instrumentId" IN (${Prisma.join([...new Set(instrumentIds)])})` : Prisma.empty;
    const rows = await ctx.prisma.$queryRaw<Array<Omit<ActivitySqlRow, "trade_cash" | "income" | "fees" | "realised" | "in_kind">>>(Prisma.sql`
      SELECT "accountId", "instrumentId", "date", quantity::text AS quantity, value::text AS value, "costBasis"::text AS cost,
        price::text AS price, "priceCurrency", "priceDate", "priceSource", "fxRate"::text AS fx_rate
      FROM "PositionDay"
      WHERE "runId" = ${runId} AND "userId" = ${ctx.userId} AND "accountId" IN (${Prisma.join(ctx.query.accountIds)})
        AND "date" IN (${Prisma.join(unique.map((d) => Prisma.sql`${d}::date`))}) ${instrumentFilter}`);
    for (const r of rows) {
      const date = fromDbDate(r.date);
      out.get(date)?.set(`${r.accountId}:${r.instrumentId}`, {
        accountId: r.accountId,
        instrumentId: r.instrumentId,
        date,
        quantity: D(r.quantity),
        value: D(r.value),
        costBasis: D(r.cost),
        price: r.price === null ? null : D(r.price),
        priceCurrency: r.priceCurrency,
        priceDate: r.priceDate ? fromDbDate(r.priceDate) : null,
        priceSource: r.priceSource,
        fxRate: r.fx_rate === null ? null : D(r.fx_rate)
      });
    }
    return out;
  });
}

/**
 * Per position over [start, end]: the "includes estimated prices" flag under the holding rule
 * (math/estimates.ts `holdingEstimated`: estimate-priced at the opening snapshot or the end, or
 * on more than 5% of the days held), and the window's position FX effect and embedded fees.
 */
export function loadWindowEstimates(ctx: AnalyticsContext, start: LocalDate, end: LocalDate): Promise<Map<string, { estimated: boolean; fx: Decimal; fees: Decimal }>> {
  return memo(dataCache, scopeKey(ctx, "window", start, end), async () => {
    const runId = requireRun(ctx);
    const out = new Map<string, { estimated: boolean; fx: Decimal; fees: Decimal }>();
    if (ctx.query.accountIds.length === 0 || start > end) return out;
    const openingDate = addDays(start, -1);
    const always = Prisma.join([...ALWAYS_ESTIMATED_SOURCES, "UNPRICED"].map((s) => Prisma.sql`${s}::"PriceSource"`));
    const isEstimate = Prisma.sql`("priceSource" IN (${always})
      OR ("priceSource" = 'MARKET_STALE'::"PriceSource" AND ("priceDate" IS NULL OR "date" - "priceDate" > ${MARKET_CARRY_TOLERANCE_DAYS}::int)))`;
    const inWindow = Prisma.sql`"date" BETWEEN ${start}::date AND ${end}::date`;
    const rows = await ctx.prisma.$queryRaw<Array<{ accountId: string; instrumentId: string; held: number; estimated_days: number; at_start: boolean | null; at_end: boolean | null; fx: string | null; fees: string | null }>>(Prisma.sql`
      SELECT "accountId", "instrumentId",
        COUNT(*) FILTER (WHERE ${inWindow} AND quantity <> 0)::int AS held,
        COUNT(*) FILTER (WHERE ${inWindow} AND quantity <> 0 AND ${isEstimate})::int AS estimated_days,
        bool_or("date" = ${openingDate}::date AND quantity <> 0 AND ${isEstimate}) AS at_start,
        bool_or("date" = ${end}::date AND quantity <> 0 AND ${isEstimate}) AS at_end,
        (SUM("fxEffect") FILTER (WHERE ${inWindow}))::text AS fx, (SUM(fees) FILTER (WHERE ${inWindow}))::text AS fees
      FROM "PositionDay"
      WHERE "runId" = ${runId} AND "userId" = ${ctx.userId} AND "accountId" IN (${Prisma.join(ctx.query.accountIds)})
        AND "date" BETWEEN ${openingDate}::date AND ${end}::date
      GROUP BY "accountId", "instrumentId"`);
    for (const r of rows) {
      out.set(`${r.accountId}:${r.instrumentId}`, {
        estimated: holdingEstimated({ atStart: r.at_start === true, atEnd: r.at_end === true, estimatedDays: r.estimated_days, heldDays: r.held }),
        fx: dec(r.fx),
        fees: dec(r.fees)
      });
    }
    return out;
  });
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

type LedgerSqlRow = {
  id: string;
  tradeDate: Date;
  accountId: string;
  instrumentId: string | null;
  type: TransactionType;
  currency: string;
  quantity: string | null;
  price: string | null;
  amount: string;
  fees: string;
  taxes: string;
  fx_rate: string | null;
  source: TransactionSource;
  externalId: string | null;
};

/** The scope's ledger in stepper order (trade date, then creation), with account and instrument identity. */
export function loadLedger(ctx: AnalyticsContext): Promise<LedgerRow[]> {
  return memo(dataCache, scopeKey(ctx, "ledger"), async () => {
    if (ctx.query.accountIds.length === 0) return [];
    const rows = await ctx.prisma.$queryRaw<LedgerSqlRow[]>(Prisma.sql`
      SELECT id, "tradeDate", "accountId", "instrumentId", type, currency, quantity::text AS quantity, price::text AS price,
        amount::text AS amount, fees::text AS fees, taxes::text AS taxes, "fxRate"::text AS fx_rate, source, "externalId"
      FROM "Transaction"
      WHERE "userId" = ${ctx.userId} AND "accountId" IN (${Prisma.join(ctx.query.accountIds)})
      ORDER BY "tradeDate" ASC, "createdAt" ASC, id ASC`);
    const instrumentIds = [...new Set(rows.map((r) => r.instrumentId).filter((id): id is string => id !== null))];
    const instruments = new Map(
      (instrumentIds.length
        ? await ctx.prisma.instrument.findMany({ where: { id: { in: instrumentIds } }, select: { id: true, name: true, symbol: true, currency: true } })
        : []
      ).map((i) => [i.id, i])
    );
    return rows.map((t) => {
      const account = ctx.accountById.get(t.accountId)!;
      return {
        id: t.id,
        tradeDate: t.tradeDate,
        localDate: toLocalDate(t.tradeDate, ctx.timeZone),
        accountId: t.accountId,
        instrumentId: t.instrumentId,
        type: t.type,
        currency: t.currency,
        quantity: t.quantity === null ? null : D(t.quantity),
        price: t.price === null ? null : D(t.price),
        amount: D(t.amount),
        fees: D(t.fees),
        taxes: D(t.taxes),
        fxRate: t.fx_rate === null ? null : D(t.fx_rate),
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
