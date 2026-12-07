/**
 * Holdings register (`/holdings`), TECH_PLAN 7.3 with BUILD_NOTES section 3 "HoldingsData and
 * HoldingRow" and rulings 15 and 16. One row per account × instrument; Open/Closed/All are as
 * at the period end. Lifetime realised, income, and total return run from inception to the
 * period end; `irr` and `periodTotalReturn` are period-scoped.
 */
import { instrumentToken } from "@/lib/ledger/instrument-token";
import { addDays, fromDbDate, toDbDate } from "@/lib/analytics/dates";
import { chartPrice, exactString, moneyString, statRatio } from "@/lib/analytics/math/boundary";
import { lastDisposalDate } from "@/lib/analytics/math/holding-returns";
import { loadCashRows } from "@/lib/analytics/services/allocation";
import { loadLiveMarks, positionLive } from "@/lib/analytics/services/live";
import { majorUnit } from "@/lib/analytics/services/fx";
import { loadInstruments, type InstrumentInfo } from "@/lib/analytics/services/instruments";
import { loadAccountCashAt, loadLedger, loadScopeSeries, loadSnapshots, seriesIndex } from "@/lib/analytics/services/load";
import { loadHoldingPeriodData, summarizeTracks } from "@/lib/analytics/services/positions";
import { isEmptyContext, type AnalyticsContext } from "@/lib/analytics/services/query";
import { scopeMwr } from "@/lib/analytics/services/series-returns";
import { contributionStrings, noReturn, pennies, prefetch, section, ZERO_MONEY } from "@/lib/analytics/services/shared";
import type { HoldingRow, HoldingsData, LocalDate, ResolvedQuery, SectionError, Sparkline } from "@/lib/analytics/types";
import { isMarketPriced } from "@/lib/analytics/math/estimates";
import { D, Decimal } from "@/lib/decimal";

const ZERO = new Decimal(0);
export type HoldingStatus = "OPEN" | "CLOSED" | "ALL";

export function emptyHoldings(query: ResolvedQuery, status: HoldingStatus): HoldingsData {
  return {
    query,
    asOf: query.period.end,
    status,
    rows: [],
    summary: { irr: noReturn("MWR"), totalValue: ZERO_MONEY, securitiesValue: ZERO_MONEY, cashValue: ZERO_MONEY, cashWeight: null, openCount: 0, closedCount: 0, cash: [] },
    errors: []
  };
}

/** One unit's price in base currency: raw price in major units × base per major unit. */
export function priceInBase(price: Decimal | null, priceCurrency: string | null, fxRate: Decimal | null, baseCurrency: string): Decimal | null {
  if (price === null || !priceCurrency) return null;
  const { major, divisor } = majorUnit(priceCurrency);
  const rate = fxRate ?? (major === majorUnit(baseCurrency).major ? new Decimal(1) : null);
  return rate ? price.div(divisor).mul(rate) : null;
}

/** Weekly sample dates over the trailing year ending at `end`, oldest first, at most 53. */
export function sparklineDates(end: LocalDate): LocalDate[] {
  const dates: LocalDate[] = [];
  for (let i = 52; i >= 0; i--) dates.push(addDays(end, -7 * i));
  return dates;
}

/**
 * Trailing-year, split-adjusted native price paths (ruling 15). Market-linked instruments use
 * the listing's raw closes divided by later provider splits; fallback-priced instruments use
 * their valuation prices (ledger units) and are marked estimated.
 */
export async function loadSparklines(ctx: AnalyticsContext, instruments: Map<string, InstrumentInfo>, ids: string[], end: LocalDate): Promise<Map<string, Sparkline>> {
  const dates = sparklineDates(end);
  const from = dates[0];
  const out = new Map<string, Sparkline>();
  const linked = ids.filter((id) => instruments.get(id)?.market.marketSymbolId);
  const symbolIds = [...new Set(linked.map((id) => instruments.get(id)!.market.marketSymbolId as string))];
  const [prices, splits] = symbolIds.length
    ? await Promise.all([
        ctx.prisma.marketPrice.findMany({
          where: { marketSymbolId: { in: symbolIds }, date: { gte: toDbDate(addDays(from, -10)), lte: toDbDate(end) } },
          select: { marketSymbolId: true, date: true, close: true },
          orderBy: [{ marketSymbolId: "asc" }, { date: "asc" }]
        }),
        ctx.prisma.marketSplit.findMany({
          where: { marketSymbolId: { in: symbolIds }, exDate: { gt: toDbDate(from), lte: toDbDate(end) } },
          select: { marketSymbolId: true, exDate: true, numerator: true, denominator: true }
        })
      ])
    : [[], []];
  const closesBy = new Map<string, Array<{ date: LocalDate; close: Decimal }>>();
  for (const p of prices) closesBy.set(p.marketSymbolId, [...(closesBy.get(p.marketSymbolId) ?? []), { date: fromDbDate(p.date), close: D(p.close.toString()) }]);
  const splitsBy = new Map<string, Array<{ exDate: LocalDate; ratio: Decimal }>>();
  for (const s of splits) {
    const ratio = D(s.numerator.toString()).div(D(s.denominator.toString()));
    splitsBy.set(s.marketSymbolId, [...(splitsBy.get(s.marketSymbolId) ?? []), { exDate: fromDbDate(s.exDate), ratio }]);
  }
  const finish = (id: string, currency: string | null, path: Array<Decimal | null>, estimated: boolean) => {
    const known = path.filter((x): x is Decimal => x !== null);
    if (known.length === 0) {
      out.set(id, null);
      return;
    }
    out.set(id, {
      currency,
      start: dates[0],
      end: dates[dates.length - 1],
      points: path.map((x) => (x === null ? null : chartPrice(x))),
      firstPrice: exactString(known[0], 6),
      lastPrice: exactString(known[known.length - 1], 6),
      estimated
    });
  };
  for (const id of linked) {
    const info = instruments.get(id)!;
    const closes = closesBy.get(info.market.marketSymbolId as string) ?? [];
    const symbolSplits = splitsBy.get(info.market.marketSymbolId as string) ?? [];
    let j = -1;
    const path = dates.map((d) => {
      while (j + 1 < closes.length && closes[j + 1].date <= d) j++;
      if (j < 0) return null;
      const factor = symbolSplits.filter((s) => s.exDate > d).reduce((f, s) => f.mul(s.ratio), new Decimal(1));
      return closes[j].close.div(factor);
    });
    finish(id, info.market.quoteCurrency, path, false);
  }
  const fallback = ids.filter((id) => !instruments.get(id)?.market.marketSymbolId);
  if (fallback.length > 0) {
    const snapshots = await loadSnapshots(ctx, dates, fallback);
    for (const id of fallback) {
      let currency: string | null = null;
      let estimated = false;
      const path = dates.map((d) => {
        const snap = [...(snapshots.get(d)?.values() ?? [])].find((s) => s.instrumentId === id && s.price !== null);
        if (!snap) return null;
        currency = currency ?? snap.priceCurrency;
        if (!isMarketPriced(snap.priceSource)) estimated = true;
        return snap.price;
      });
      finish(id, currency, path, estimated);
    }
  }
  return out;
}

async function computeHoldings(ctx: AnalyticsContext, status: HoldingStatus): Promise<HoldingsData> {
  const errors: SectionError[] = [];
  const { start, end } = ctx.query.period;
  const data = emptyHoldings(ctx.query, status);
  prefetch(() => loadLedger(ctx), () => loadAccountCashAt(ctx, [end]));
  const [series, holdingData, liveMarks] = await Promise.all([loadScopeSeries(ctx), loadHoldingPeriodData(ctx, start, end), loadLiveMarks(ctx)]);
  const iEnd = seriesIndex(series, end);
  const total = iEnd >= 0 ? series.total[iEnd] : ZERO;
  const instruments = await loadInstruments(ctx, holdingData.tracks.map((t) => t.instrumentId));

  data.summary = await section(errors, "summary", () => data.summary, async () => {
    const cash = (await loadCashRows(ctx, [end])).get(end) ?? [];
    const securities = pennies(iEnd >= 0 ? series.holdings[iEnd] : ZERO);
    const cashValue = pennies(total).minus(securities);
    let openCount = 0;
    for (const t of holdingData.tracks) if (!(holdingData.closing.get(t.key)?.quantity ?? ZERO).isZero()) openCount++;
    return {
      irr: scopeMwr(series, start, end),
      totalValue: moneyString(total),
      securitiesValue: moneyString(securities),
      cashValue: moneyString(cashValue),
      cashWeight: total.gt(0) ? statRatio(cashValue, total) : null,
      openCount,
      closedCount: holdingData.tracks.length - openCount,
      cash: cash.map((c) => ({
        accountId: c.accountId,
        accountName: c.accountName,
        currency: c.currency,
        balance: moneyString(c.balance),
        value: c.value === null ? null : moneyString(c.value),
        fxMissing: c.fxMissing
      }))
    };
  });

  data.rows = await section(errors, "rows", () => [], async () => {
    const selected = holdingData.tracks.filter((t) => {
      const open = !(holdingData.closing.get(t.key)?.quantity ?? ZERO).isZero();
      return status === "ALL" || (status === "OPEN") === open;
    });
    const sparklines = await loadSparklines(ctx, instruments, [...new Set(selected.map((t) => t.instrumentId))], end);
    const rows: HoldingRow[] = selected.map((track) => {
      const account = ctx.accountById.get(track.accountId)!;
      const info = instruments.get(track.instrumentId);
      const closing = holdingData.closing.get(track.key);
      const isOpen = closing !== undefined && !closing.quantity.isZero();
      const f = summarizeTracks([track], holdingData);
      const value = pennies(isOpen ? closing!.value : ZERO);
      const costBasis = pennies(isOpen ? closing!.costBasis : ZERO);
      const unrealised = value.minus(costBasis);
      const realised = pennies(f.realisedLifetime);
      const income = pennies(f.incomeLifetime);
      const price = isOpen ? (closing!.price ? { price: closing!.price, priceCurrency: closing!.priceCurrency, priceDate: closing!.priceDate, priceSource: closing!.priceSource, fxRate: closing!.fxRate } : null) : f.lastPriced;
      const base = price ? priceInBase(price.price, price.priceCurrency, price.fxRate, ctx.baseCurrency) : null;
      // An open row's closing snapshot on the valuation date may rest on a live quote or rate (WP31).
      const live = isOpen && end === ctx.valuationDate ? positionLive(liveMarks, closing!, ctx.valuationDate) : {};
      return {
        key: track.key,
        accountId: track.accountId,
        accountName: account.name,
        wrapper: account.wrapper,
        broker: account.broker,
        instrumentId: track.instrumentId,
        instrumentToken: instrumentToken(ctx.vault, track.instrumentId),
        name: info?.name ?? track.instrumentId,
        symbol: info?.symbol ?? null,
        vehicle: info?.vehicle ?? "UNCLASSIFIED",
        instrumentType: info?.instrumentType ?? "OTHER",
        isOpen,
        quantity: isOpen ? exactString(closing!.quantity, 12) : "0",
        price: price ? exactString(price.price, 10) : null,
        priceCurrency: price?.priceCurrency ?? null,
        priceDate: price?.priceDate ?? null,
        priceSource: isOpen ? closing!.priceSource : f.priceSource,
        liveQuote: live.liveQuote ?? null,
        liveRate: live.liveRate ?? null,
        priceBase: base ? exactString(base, 6) : null,
        value: moneyString(value),
        weight: isOpen ? (total.gt(0) ? statRatio(value, total) : null) : 0,
        averageCost: isOpen && !closing!.quantity.isZero() ? exactString(closing!.costBasis.div(closing!.quantity), 6) : null,
        costBasis: moneyString(costBasis),
        unrealised: moneyString(unrealised),
        unrealisedPct: isOpen && closing!.costBasis.gt(0) ? statRatio(closing!.value.minus(closing!.costBasis), closing!.costBasis) : null,
        realised: moneyString(realised),
        income: moneyString(income),
        totalReturn: moneyString(realised.plus(unrealised).plus(income)),
        periodTotalReturn: f.hasExposure ? contributionStrings(f).contribution : null,
        irr: f.irr,
        sparkline: sparklines.get(track.instrumentId) ?? null,
        firstAcquired: f.firstAcquired,
        lastDisposed: isOpen ? null : lastDisposalDate(track.activity, end)
      };
    });
    return rows.sort((a, b) => new Decimal(b.value).comparedTo(new Decimal(a.value)) || a.name.localeCompare(b.name) || a.accountName.localeCompare(b.accountName));
  });

  data.errors = errors;
  return data;
}

export async function buildHoldings(ctx: AnalyticsContext, status: HoldingStatus = "OPEN"): Promise<HoldingsData> {
  const s: HoldingStatus = status === "CLOSED" || status === "ALL" ? status : "OPEN";
  if (isEmptyContext(ctx)) return emptyHoldings(ctx.query, s);
  const data = await computeHoldings(ctx, s);
  return { ...data, query: ctx.query };
}
