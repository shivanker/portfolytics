/**
 * The live marks pages show (WP31; docs/PLAN.md "WP31", "What the user sees"): which figures on the
 * valuation date rest on a live quote or a live exchange rate, read from the stored build's
 * `liveQuotes` and `liveFx` (snapshot summary format 4), never from the shared quote tables, so a
 * page names exactly the inputs its figures were computed from.
 *
 * - A quote mark's times are in the valuation time zone; `sessionOpen` is decided by the request
 *   clock (`deps.now`).
 * - A currency was converted live on the valuation date when every leg of its cross with the base
 *   currency that is not EUR is in the build's `liveFx` (the engine's resolver and `SimpleFx` decide
 *   the same way). Minor units count as their major currency. The mark's rate is base currency per
 *   one unit of the currency; its time is the older leg's.
 * - A scope's mark covers its open positions on the valuation date, its cash in every currency
 *   with a balance, and money moving between two of its accounts; null when nothing in it is live.
 */
import { toLocalDate, toLocalTime } from "@/lib/analytics/dates";
import { majorUnit } from "@/lib/analytics/services/fx";
import { cashBalancesAt, loadScopeTransfers, loadSnapshots, loadSnapshotView, transitCashAt, type SnapshotRow } from "@/lib/analytics/services/load";
import { memo } from "@/lib/analytics/services/memo";
import type { AnalyticsContext } from "@/lib/analytics/services/query";
import type { LiveMark, LiveQuoteMark, LiveRateMark, PriceSource } from "@/lib/analytics/types";
import { D, Decimal } from "@/lib/decimal";
import type { LiveFxUse, LiveQuoteUse } from "@/lib/valuation/snapshot";

/** Digits a live rate mark keeps (a display rate; the figures used the exact legs). */
const RATE_PLACES = 10;

/** A stored build's live quote (or a benchmark point's quote) as a page shows it. */
export function quoteMark(use: Pick<LiveQuoteUse, "quotedAt" | "sessionEnd" | "delayed">, timeZone: string, now: Date): LiveQuoteMark {
  const quotedAt = new Date(use.quotedAt);
  return {
    quotedAt: quotedAt.toISOString(),
    localDate: toLocalDate(quotedAt, timeZone),
    localTime: toLocalTime(quotedAt, timeZone),
    sessionOpen: use.sessionEnd !== null && now.getTime() < new Date(use.sessionEnd).getTime(),
    delayed: use.delayed
  };
}

/**
 * The live rate `currency` was converted to `base` at, from a build's `liveFx`; null when the
 * conversion was not live (same currency, or a leg that is not EUR without a live rate).
 */
export function rateMark(currency: string, base: string, uses: readonly LiveFxUse[], timeZone: string): LiveRateMark | null {
  const from = majorUnit(currency).major;
  const to = majorUnit(base).major;
  if (from === to) return null;
  const byCurrency = new Map(uses.map((use) => [use.currency, use]));
  const leg = (c: string): { perEuro: Decimal; quotedAt: Date | null } | null => {
    if (c === "EUR") return { perEuro: new Decimal(1), quotedAt: null };
    const use = byCurrency.get(c);
    return use ? { perEuro: D(use.perEuro), quotedAt: new Date(use.quotedAt) } : null;
  };
  const a = leg(from);
  const b = leg(to);
  if (!a || !b) return null;
  const times = [a.quotedAt, b.quotedAt].filter((t): t is Date => t !== null);
  if (times.length === 0) return null;
  const quotedAt = new Date(Math.min(...times.map((t) => t.getTime())));
  return {
    currency: from,
    rate: b.perEuro.div(a.perEuro).toDecimalPlaces(RATE_PLACES).toFixed(),
    quotedAt: quotedAt.toISOString(),
    localTime: toLocalTime(quotedAt, timeZone)
  };
}

/** The newest of several quote marks, with `sessionOpen` and `delayed` true when any is. */
export function newestQuote(marks: readonly LiveQuoteMark[]): LiveQuoteMark | null {
  if (marks.length === 0) return null;
  const newest = marks.reduce((best, mark) => (mark.quotedAt > best.quotedAt ? mark : best));
  return { ...newest, sessionOpen: marks.some((m) => m.sessionOpen), delayed: marks.some((m) => m.delayed) };
}

export type LiveMarks = {
  /** Quote marks by instrument id (only instruments the build priced from a live quote). */
  quotes: Map<string, LiveQuoteMark>;
  /** The live rate a currency (major, as a position or cash states it) was converted at; null when not live. */
  rate(currency: string | null): LiveRateMark | null;
  /** Whether the build used anything live at all. */
  any: boolean;
};

/** The request's live marks from its stored build (memoised; empty without a build). */
export function loadLiveMarks(ctx: AnalyticsContext): Promise<LiveMarks> {
  return memo(ctx, `live-marks|${ctx.run?.id ?? "none"}`, async () => {
    if (!ctx.run) return { quotes: new Map(), rate: () => null, any: false };
    const view = await loadSnapshotView(ctx);
    const now = ctx.deps.now();
    const liveFx = view.liveFx();
    const quotes = new Map(view.liveQuotes().map((use) => [use.instrumentId, quoteMark(use, ctx.timeZone, now)]));
    const rates = new Map<string, LiveRateMark | null>();
    const rate = (currency: string | null): LiveRateMark | null => {
      if (!currency || liveFx.length === 0) return null;
      const major = majorUnit(currency).major;
      if (!rates.has(major)) rates.set(major, rateMark(major, ctx.baseCurrency, liveFx, ctx.timeZone));
      return rates.get(major) ?? null;
    };
    return { quotes, rate, any: quotes.size > 0 || liveFx.length > 0 };
  });
}

/** The live marks behind a price on the valuation date: its quote (`MARKET_LIVE`) and its currency's live rate; each absent when not live. */
export function pricedLive(marks: LiveMarks, instrumentId: string, priceSource: PriceSource, priceCurrency: string | null): { liveQuote?: LiveQuoteMark; liveRate?: LiveRateMark } {
  const quote = priceSource === "MARKET_LIVE" ? marks.quotes.get(instrumentId) : undefined;
  const rate = priceSource === "UNPRICED" ? null : marks.rate(priceCurrency);
  return { ...(quote ? { liveQuote: quote } : {}), ...(rate ? { liveRate: rate } : {}) };
}

/** An open position's live marks on the valuation date (each absent when not live, or on another date). */
export function positionLive(marks: LiveMarks, row: Pick<SnapshotRow, "instrumentId" | "priceSource" | "priceCurrency" | "quantity" | "date">, valuationDate: string): { liveQuote?: LiveQuoteMark; liveRate?: LiveRateMark } {
  if (row.date !== valuationDate || row.quantity.isZero()) return {};
  return pricedLive(marks, row.instrumentId, row.priceSource, row.priceCurrency);
}

/**
 * The scope's live mark on the valuation date: its open positions' quotes and the rates its
 * positions and cash were converted at; null when none. `instrumentIds` narrows it to those
 * instruments' positions (a holding's page), leaving cash out.
 */
export function loadScopeLive(ctx: AnalyticsContext, instrumentIds?: string[]): Promise<LiveMark | null> {
  const key = instrumentIds ? [...new Set(instrumentIds)].sort().join(",") : "*";
  return memo(ctx, `scope-live|${ctx.run?.id ?? "none"}|${ctx.query.accountIds.join(",")}|${key}`, async () => {
    if (!ctx.run || ctx.query.accountIds.length === 0) return null;
    const marks = await loadLiveMarks(ctx);
    if (!marks.any) return null;
    const date = ctx.valuationDate;
    const rows = (await loadSnapshots(ctx, [date], instrumentIds)).get(date) ?? new Map<string, SnapshotRow>();
    const quotes: LiveQuoteMark[] = [];
    const rates = new Map<string, LiveRateMark>();
    for (const row of rows.values()) {
      const live = positionLive(marks, row, date);
      if (live.liveQuote) quotes.push(live.liveQuote);
      if (live.liveRate) rates.set(live.liveRate.currency, live.liveRate);
    }
    if (!instrumentIds) {
      const [balances, transfers] = await Promise.all([cashBalancesAt(ctx, [date]), loadScopeTransfers(ctx)]);
      const scope = new Set(ctx.query.accountIds);
      const cashCurrencies = [
        ...(balances.get(date) ?? []).filter((b) => scope.has(b.accountId) && !b.balance.isZero()).map((b) => b.currency),
        // Money moving between two of the scope's accounts is held at the day's rate too.
        ...transitCashAt(transfers, date, ctx.baseCurrency).map((t) => t.currency)
      ];
      for (const currency of cashCurrencies) {
        const rate = marks.rate(currency);
        if (rate) rates.set(rate.currency, rate);
      }
    }
    const quote = newestQuote(quotes);
    if (!quote && rates.size === 0) return null;
    return { quote, rates: [...rates.values()].sort((a, b) => a.currency.localeCompare(b.currency)) };
  });
}
