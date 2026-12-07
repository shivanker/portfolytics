/**
 * Holding detail (`/holdings/[instrumentId]?account=`), TECH_PLAN 7.3 with BUILD_NOTES section 3
 * "HoldingDetail". One instrument across the scope's accounts, or one account when `accountId`
 * is given. Returns null (the page answers 404) unless the user has transactions for the
 * instrument in those accounts.
 */
import { instrumentToken } from "@/lib/ledger/instrument-token";
import type { TransactionType } from "@prisma/client";
import { addDays, daysBetween, fromDbDate, toDbDate } from "@/lib/analytics/dates";
import { chartMoney, chartPrice, exactString, moneyString, statRatio, toStatFloat } from "@/lib/analytics/math/boundary";
import { sampleDates } from "@/lib/analytics/math/downsample";
import { lastDisposalDate } from "@/lib/analytics/math/holding-returns";
import { isEstimatedSource } from "@/lib/analytics/services/allocation";
import { majorUnit } from "@/lib/analytics/services/fx";
import { loadInstruments } from "@/lib/analytics/services/instruments";
import { loadInstrumentDays, loadLedger, type LedgerRow } from "@/lib/analytics/services/load";
import { loadHoldingPeriodData, summarizeTracks } from "@/lib/analytics/services/positions";
import { loadLiveMarks, loadScopeLive, pricedLive } from "@/lib/analytics/services/live";
import type { AnalyticsContext } from "@/lib/analytics/services/query";
import { contributionStrings, pennies, section } from "@/lib/analytics/services/shared";
import { valuationIssues } from "@/lib/analytics/services/trust";
import type { HoldingDetail, HoldingTradeType, LocalDate, PointQuality, PriceSource, SectionError } from "@/lib/analytics/types";
import { D, Decimal } from "@/lib/decimal";
import { settledCash } from "@/lib/ledger/settlement";

const ZERO = new Decimal(0);
const TRADE_TYPES = new Set<TransactionType>(["BUY", "SELL", "TRANSFER_IN", "TRANSFER_OUT", "VEST"]);
const SPLIT_TOLERANCE_DAYS = 5;

/** How a ledger row's cash maps onto its position-day: settled trade cash, in-kind value, or its own type. */
function dayKind(type: TransactionType): string {
  if (type === "BUY" || type === "SELL") return "cash-trade";
  return TRADE_TYPES.has(type) ? "in-kind" : type;
}

type DayRow = {
  accountId: string;
  date: LocalDate;
  quantity: Decimal;
  value: Decimal;
  costBasis: Decimal;
  tradeCash: Decimal;
  income: Decimal;
  inKindFlow: Decimal;
  price: Decimal | null;
  priceCurrency: string | null;
  priceSource: PriceSource;
  fxRate: Decimal | null;
};

type SplitEvent = { date: LocalDate; ratio: Decimal; source: "ledger" | "market" | "both" };

function splitFactorAt(splits: SplitEvent[], date: LocalDate, end: LocalDate): Decimal {
  return splits.filter((s) => s.date > date && s.date <= end).reduce((f, s) => f.mul(s.ratio), new Decimal(1));
}

function scopedContext(ctx: AnalyticsContext, accountIds: string[], label: string): AnalyticsContext {
  return {
    ...ctx,
    scopeAccounts: accountIds.map((id) => ctx.accountById.get(id)!),
    query: { ...ctx.query, accountIds, scopeLabel: label }
  };
}

/**
 * A transaction's cash in base: exact when it settled in base, else from the valuation's own
 * day figures. For buys and sells `dayNative` is the day's signed net settled amount, so the
 * ratio is the engine's conversion rate even when buys and sells net against each other.
 */
function baseAmount(tx: LedgerRow, baseCurrency: string, day: { dayTotal: Decimal; dayNative: Decimal; fxRate: Decimal | null; priceCurrency: string | null; signed: boolean } | null): Decimal | null {
  const settled = settledCash(tx, { currency: tx.account.currency, institutionSlug: tx.account.institution.slug });
  const settledUnit = majorUnit(settled.currency);
  if (settledUnit.major === majorUnit(baseCurrency).major) return settled.amount.div(settledUnit.divisor);
  if (!day) return null;
  if (day.signed && !day.dayNative.isZero()) return settled.amount.mul(day.dayTotal.div(day.dayNative));
  if (!day.signed && !day.dayNative.isZero()) return day.dayTotal.mul(settled.amount.abs().div(day.dayNative)).abs().mul(settled.amount.isNegative() ? -1 : 1);
  if (day.fxRate && day.priceCurrency && majorUnit(day.priceCurrency).major === settledUnit.major) return settled.amount.div(settledUnit.divisor).mul(day.fxRate);
  return null;
}

async function computeDetail(ctx: AnalyticsContext, instrumentId: string, accountFilter: string | null, ledger: LedgerRow[]): Promise<HoldingDetail> {
  const errors: SectionError[] = [];
  const { start, end, openingDate } = ctx.query.period;
  const [holdingData, instruments, rawDays, issues, liveMarks] = await Promise.all([
    loadHoldingPeriodData(ctx, start, end),
    loadInstruments(ctx, [instrumentId]),
    loadInstrumentDays(ctx, instrumentId, end),
    valuationIssues(ctx, { instrumentId }),
    loadLiveMarks(ctx)
  ]);
  const info = instruments.get(instrumentId);
  const days: DayRow[] = rawDays.map((r) => ({
    accountId: r.accountId,
    date: r.date,
    quantity: r.quantity,
    value: r.value,
    costBasis: r.costBasis,
    tradeCash: r.tradeCash,
    income: r.income,
    inKindFlow: r.inKindFlow,
    price: r.price,
    priceCurrency: r.priceCurrency,
    priceSource: r.priceSource,
    fxRate: r.fxRate
  }));
  const dayKey = (accountId: string, date: LocalDate) => `${accountId}|${date}`;
  const dayBy = new Map(days.map((d) => [dayKey(d.accountId, d.date), d]));
  const tracks = holdingData.tracks.filter((t) => t.instrumentId === instrumentId);
  const figures = summarizeTracks(tracks, holdingData);
  const txs = ledger.filter((t) => t.instrumentId === instrumentId);

  // Splits: ledger SPLIT rows (ratio from the quantity before) matched with provider events.
  const ledgerSplits: SplitEvent[] = [];
  for (const tx of txs.filter((t) => t.type === "SPLIT" && t.localDate <= end)) {
    const before = days.filter((d) => d.accountId === tx.accountId && d.date < tx.localDate).pop()?.quantity ?? ZERO;
    const delta = tx.quantity ?? ZERO;
    if (!before.isZero()) ledgerSplits.push({ date: tx.localDate, ratio: before.plus(delta).div(before), source: "ledger" });
  }
  const marketSplits: SplitEvent[] = info?.market.marketSymbolId
    ? (await ctx.prisma.marketSplit.findMany({ where: { marketSymbolId: info.market.marketSymbolId, exDate: { lte: toDbDate(end) } }, orderBy: { exDate: "asc" } })).map((s) => ({
        date: fromDbDate(s.exDate),
        ratio: D(s.numerator.toString()).div(D(s.denominator.toString())),
        source: "market" as const
      }))
    : [];
  const splits: SplitEvent[] = [...marketSplits];
  for (const ls of ledgerSplits) {
    const match = splits.find((m) => m.source === "market" && Math.abs(daysBetween(m.date, ls.date)) <= SPLIT_TOLERANCE_DAYS);
    if (match) match.source = "both";
    else if (!splits.some((s) => s.date === ls.date)) splits.push(ls);
  }
  // Provider splits outside every holding spell only matter for the quote basis; keep those
  // that fall inside the instrument's history with the user.
  const historyStart = days[0]?.date ?? start;
  const relevantSplits = splits.filter((s) => s.date >= historyStart).sort((a, b) => (a.date < b.date ? -1 : 1));

  const detail: HoldingDetail = {
    query: ctx.query,
    accountFilter,
    instrument: {
      id: instrumentId,
      token: instrumentToken(ctx.vault, instrumentId),
      name: info?.name ?? instrumentId,
      symbol: info?.symbol ?? null,
      isin: info?.isin ?? null,
      vehicle: info?.vehicle ?? "UNCLASSIFIED",
      instrumentType: info?.instrumentType ?? "OTHER",
      classification: info!.classification,
      market: { status: info?.market.status ?? "NONE", symbol: info?.market.symbol ?? null, quoteCurrency: info?.market.quoteCurrency ?? null, currencyInferred: info?.market.currencyInferred ?? false }
    },
    accounts: [...new Set(txs.map((t) => t.accountId))].map((id) => {
      const a = ctx.accountById.get(id)!;
      const closing = holdingData.closing.get(`${id}:${instrumentId}`);
      return { id, name: a.name, wrapper: a.wrapper, isOpen: closing !== undefined && !closing.quantity.isZero() };
    }),
    priceSeries: [],
    splits: relevantSplits.map((s) => ({ date: s.date, ratio: toStatFloat(s.ratio), source: s.source })),
    trades: [],
    positionSeries: [],
    transactions: [],
    irrFlows: figures.irrFlows.map((f) => ({ date: f.date, amount: moneyString(f.amount), kind: f.kind })),
    summary: {
      status: figures.isOpen ? "OPEN" : "CLOSED",
      quantity: exactString(figures.endQuantity, 12),
      openingValue: moneyString(figures.openingValue),
      value: moneyString(figures.endValue),
      costBasis: moneyString(figures.endCostBasis),
      averageCost: figures.isOpen && !figures.endQuantity.isZero() ? exactString(figures.endCostBasis.div(figures.endQuantity), 6) : null,
      realised: moneyString(figures.realisedLifetime),
      unrealised: moneyString(pennies(figures.endValue).minus(pennies(figures.endCostBasis))),
      unrealisedPct: figures.isOpen && figures.endCostBasis.gt(0) ? statRatio(figures.unrealised, figures.endCostBasis) : null,
      income: moneyString(figures.incomeLifetime),
      periodContribution: contributionStrings(figures).contribution,
      capitalDeployed: moneyString(pennies(figures.openingValue).plus(pennies(figures.purchaseOutlay))),
      proceeds: moneyString(figures.proceeds),
      irr: figures.irr,
      lastPrice: figures.lastPriced && figures.lastPriced.priceDate
        ? {
            price: exactString(figures.lastPriced.price, 10),
            currency: figures.lastPriced.priceCurrency ?? info?.market.quoteCurrency ?? info?.currency ?? "",
            date: figures.lastPriced.priceDate,
            source: figures.lastPriced.priceSource,
            // On the valuation date, an open holding's live quote and the live rate its currency was converted at (WP31).
            ...(figures.isOpen && end === ctx.valuationDate ? pricedLive(liveMarks, instrumentId, figures.lastPriced.priceSource, figures.lastPriced.priceCurrency) : {})
          }
        : null,
      firstDate: figures.firstAcquired,
      lastDate: figures.isOpen ? null : tracks.map((t) => lastDisposalDate(t.activity, end)).filter((d): d is LocalDate => d !== null).sort().pop() ?? null
    },
    issues,
    errors
  };

  // Base amounts per transaction, allocating each position-day's base cash across its rows.
  const nativeByDay = new Map<string, Decimal>();
  for (const tx of txs) {
    if (tx.localDate < start || tx.localDate > end) continue;
    const kind = dayKind(tx.type);
    const key = `${dayKey(tx.accountId, tx.localDate)}|${kind}`;
    const settled = settledCash(tx, { currency: tx.account.currency, institutionSlug: tx.account.institution.slug });
    nativeByDay.set(key, (nativeByDay.get(key) ?? ZERO).plus(kind === "cash-trade" ? settled.amount : settled.amount.abs()));
  }
  const dayContext = (tx: LedgerRow) => {
    const row = dayBy.get(dayKey(tx.accountId, tx.localDate));
    if (!row) return null;
    const kind = dayKind(tx.type);
    const dayTotal = kind === "cash-trade" ? row.tradeCash : kind === "in-kind" ? row.inKindFlow.neg() : kind === "DIVIDEND" ? row.income : ZERO;
    return { dayTotal, dayNative: nativeByDay.get(`${dayKey(tx.accountId, tx.localDate)}|${kind}`) ?? ZERO, fxRate: row.fxRate, priceCurrency: row.priceCurrency, signed: kind === "cash-trade" };
  };
  const feesBase = (tx: LedgerRow): Decimal | null => {
    const native = tx.fees.plus(tx.taxes);
    if (native.isZero()) return ZERO;
    const settled = settledCash({ currency: tx.currency, amount: native, fxRate: tx.fxRate }, { currency: tx.account.currency, institutionSlug: tx.account.institution.slug });
    const unit = majorUnit(settled.currency);
    if (unit.major === majorUnit(ctx.baseCurrency).major) return settled.amount.div(unit.divisor);
    const row = dayBy.get(dayKey(tx.accountId, tx.localDate));
    return row?.fxRate && row.priceCurrency && majorUnit(row.priceCurrency).major === unit.major ? settled.amount.div(unit.divisor).mul(row.fxRate) : null;
  };

  await section(errors, "transactions", () => null, () => {
    const inWindow = txs.filter((t) => t.localDate >= start && t.localDate <= end);
    detail.trades = inWindow
      .filter((t) => TRADE_TYPES.has(t.type))
      .map((tx) => {
        const direction = tx.type === "SELL" || tx.type === "TRANSFER_OUT" ? -1 : 1;
        const quantity = (tx.quantity ?? ZERO).abs().mul(direction);
        const amount = baseAmount(tx, ctx.baseCurrency, dayContext(tx));
        const inKind = dayKind(tx.type) === "in-kind";
        const ctxDay = dayContext(tx);
        const inKindBase = inKind && ctxDay && !ctxDay.dayTotal.isZero() ? ctxDay.dayTotal : null;
        const fb = feesBase(tx);
        return {
          id: tx.id,
          date: tx.localDate,
          type: tx.type as HoldingTradeType,
          accountId: tx.accountId,
          quantity: exactString(quantity, 12),
          price: tx.price ? exactString(tx.price, 10) : null,
          currency: tx.currency,
          splitFactor: toStatFloat(splitFactorAt(relevantSplits, tx.localDate, end)),
          fees: exactString(tx.fees.plus(tx.taxes), 10),
          feesBase: fb === null ? null : moneyString(fb.abs()),
          amountBase: moneyString(inKindBase ?? amount ?? ZERO)
        };
      });
    detail.transactions = [...inWindow].reverse().map((tx) => {
      const amount = tx.type === "SPLIT" ? ZERO : baseAmount(tx, ctx.baseCurrency, dayContext(tx));
      const fb = feesBase(tx);
      return {
        id: tx.id,
        date: tx.localDate,
        type: tx.type,
        accountId: tx.accountId,
        quantity: tx.quantity === null ? null : exactString(tx.quantity, 12),
        price: tx.price === null ? null : exactString(tx.price, 10),
        amount: exactString(D(tx.amount), 10),
        currency: tx.currency,
        fees: exactString(tx.fees.plus(tx.taxes), 10),
        amountBase: amount === null ? null : moneyString(amount),
        feesBase: fb === null ? null : moneyString(fb.abs()),
        source: tx.source,
        externalId: tx.externalId
      };
    });
    return null;
  });

  await section(errors, "positionSeries", () => null, () => {
    const first = days[0]?.date;
    if (!first) return null;
    const from = first > openingDate ? first : openingDate;
    const last = days[days.length - 1].date;
    const to = last < end ? last : end;
    const byDate = new Map<LocalDate, { quantity: Decimal; value: Decimal; cost: Decimal; quality: number }>();
    for (const d of days) {
      if (d.date < from || d.date > to) continue;
      const e = byDate.get(d.date) ?? { quantity: ZERO, value: ZERO, cost: ZERO, quality: 0 };
      const q = d.quantity.isZero() ? 0 : d.priceSource === "UNPRICED" ? 2 : isEstimatedSource(d.priceSource) ? 1 : 0;
      byDate.set(d.date, { quantity: e.quantity.plus(d.quantity), value: e.value.plus(d.value), cost: e.cost.plus(d.costBasis), quality: Math.max(e.quality, q) });
    }
    const all: LocalDate[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) all.push(d);
    const activity = days.filter((d) => !d.tradeCash.isZero() || !d.inKindFlow.isZero()).map((d) => d.date);
    const { dates } = sampleDates(all, [...activity, ...relevantSplits.map((s) => s.date)]);
    const quality: PointQuality[] = ["MARKET", "ESTIMATED", "INCOMPLETE"];
    detail.positionSeries = dates.map((date) => {
      const e = byDate.get(date) ?? { quantity: ZERO, value: ZERO, cost: ZERO, quality: 0 };
      const point: HoldingDetail["positionSeries"][number] = { date, quantity: chartPrice(e.quantity), value: chartMoney(e.value), costBasis: chartMoney(e.cost) };
      if (e.quality > 0) point.quality = quality[e.quality];
      return point;
    });
    return null;
  });

  await section(errors, "priceSeries", () => null, async () => {
    const tradeDates = detail.trades.map((t) => t.date);
    const firstHeld = days[0]?.date ?? start;
    const from = maxDate(start, addDays(firstHeld, -30));
    const lastHeld = figures.isOpen ? end : days[days.length - 1]?.date ?? end;
    const to = minDate(end, addDays(lastHeld, 30));
    if (from > to) return null;
    let points: Array<{ date: LocalDate; price: Decimal; source: PriceSource }> = [];
    if (info?.market.marketSymbolId) {
      const closes = await ctx.prisma.marketPrice.findMany({
        where: { marketSymbolId: info.market.marketSymbolId, date: { gte: toDbDate(from), lte: toDbDate(to) } },
        select: { date: true, close: true },
        orderBy: { date: "asc" }
      });
      points = closes.map((c) => ({ date: fromDbDate(c.date), price: D(c.close.toString()), source: "MARKET" as PriceSource }));
    }
    if (points.length === 0) {
      const seen = new Set<LocalDate>();
      for (const d of days) {
        if (d.date < from || d.date > to || d.price === null || seen.has(d.date)) continue;
        seen.add(d.date);
        points.push({ date: d.date, price: d.price, source: d.priceSource });
      }
    }
    const { dates } = sampleDates(points.map((p) => p.date), tradeDates);
    const keep = new Set(dates);
    detail.priceSeries = points
      .filter((p) => keep.has(p.date))
      .map((p) => ({ date: p.date, price: chartPrice(p.price), source: p.source, splitFactor: toStatFloat(splitFactorAt(relevantSplits, p.date, end)) }));
    // A listing's stored closes never hold a live quote (WP31): when the build priced the valuation
    // date from one, the series ends with that point, in the valuation date's units.
    const live = end === ctx.valuationDate && to >= end ? days.find((d) => d.date === end && d.priceSource === "MARKET_LIVE" && d.price !== null) : undefined;
    const last = detail.priceSeries[detail.priceSeries.length - 1];
    if (live && (!last || last.date < end)) detail.priceSeries.push({ date: end, price: chartPrice(live.price!), source: "MARKET_LIVE", splitFactor: 1 });
    return null;
  });

  return detail;
}

function maxDate(a: LocalDate, b: LocalDate): LocalDate {
  return a >= b ? a : b;
}

function minDate(a: LocalDate, b: LocalDate): LocalDate {
  return a <= b ? a : b;
}

export async function buildHoldingDetail(ctx: AnalyticsContext, instrumentId: string, accountId?: string): Promise<HoldingDetail | null> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(instrumentId)) return null;
  let accountIds = ctx.query.accountIds;
  let label = ctx.query.scopeLabel;
  if (accountId !== undefined) {
    const account = ctx.accountById.get(accountId);
    if (!account) return null;
    accountIds = [accountId];
    label = account.name;
  }
  if (accountIds.length === 0) return null;
  const dctx = scopedContext(ctx, accountIds, label);
  const ledger = await loadLedger(dctx);
  if (!ledger.some((t) => t.instrumentId === instrumentId)) return null;
  if (!ctx.run || ctx.query.period.beforeInception) return emptyDetail(dctx, instrumentId, accountId ?? null, ledger);
  const [detail, live] = await Promise.all([computeDetail(dctx, instrumentId, accountId ?? null, ledger), loadScopeLive(dctx, [instrumentId])]);
  // The holding's own live mark: its figures rest only on its quote and its currency's rate.
  return { ...detail, query: { ...dctx.query, live } };
}

/** Not-built state: identity and ledger transactions, no valuation figures. */
async function emptyDetail(ctx: AnalyticsContext, instrumentId: string, accountFilter: string | null, ledger: LedgerRow[]): Promise<HoldingDetail> {
  const info = (await loadInstruments(ctx, [instrumentId])).get(instrumentId);
  const txs = ledger.filter((t) => t.instrumentId === instrumentId);
  const none = { value: null, annualised: false, basis: "MWR" as const, status: "INSUFFICIENT_DATA" as const, window: null, estimated: false };
  return {
    query: ctx.query,
    accountFilter,
    instrument: {
      id: instrumentId,
      token: instrumentToken(ctx.vault, instrumentId),
      name: info?.name ?? instrumentId,
      symbol: info?.symbol ?? null,
      isin: info?.isin ?? null,
      vehicle: info?.vehicle ?? "UNCLASSIFIED",
      instrumentType: info?.instrumentType ?? "OTHER",
      classification: info!.classification,
      market: { status: info?.market.status ?? "NONE", symbol: info?.market.symbol ?? null, quoteCurrency: info?.market.quoteCurrency ?? null, currencyInferred: info?.market.currencyInferred ?? false }
    },
    accounts: [...new Set(txs.map((t) => t.accountId))].map((id) => {
      const a = ctx.accountById.get(id)!;
      return { id, name: a.name, wrapper: a.wrapper, isOpen: false };
    }),
    priceSeries: [],
    splits: [],
    trades: [],
    positionSeries: [],
    transactions: [...txs].reverse().map((tx) => ({
      id: tx.id,
      date: tx.localDate,
      type: tx.type,
      accountId: tx.accountId,
      quantity: tx.quantity === null ? null : exactString(tx.quantity, 12),
      price: tx.price === null ? null : exactString(tx.price, 10),
      amount: exactString(D(tx.amount), 10),
      currency: tx.currency,
      fees: exactString(tx.fees.plus(tx.taxes), 10),
      amountBase: null,
      feesBase: null,
      source: tx.source,
      externalId: tx.externalId
    })),
    irrFlows: [],
    summary: {
      status: "CLOSED",
      quantity: "0",
      openingValue: "0.00",
      value: "0.00",
      costBasis: "0.00",
      averageCost: null,
      realised: "0.00",
      unrealised: "0.00",
      unrealisedPct: null,
      income: "0.00",
      periodContribution: "0.00",
      capitalDeployed: "0.00",
      proceeds: "0.00",
      irr: none,
      lastPrice: null,
      firstDate: txs[0]?.localDate ?? ctx.query.period.start,
      lastDate: null
    },
    issues: [],
    errors: []
  };
}
