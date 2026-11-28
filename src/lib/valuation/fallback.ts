import { TransactionType } from "@prisma/client";
import type { PriceSource } from "@/lib/analytics/types";
import type { LocalDate } from "@/lib/analytics/types";
import { daysBetween } from "@/lib/analytics/dates";
import { D, Decimal } from "@/lib/decimal";
import { LedgerStepper } from "@/lib/ledger/stepper";
import type { FxResolver } from "@/lib/valuation/fx-resolver";
import type { ValuationTransaction } from "@/lib/valuation/inputs";

/** Persisted prices use the `PositionDay.price` scale. */
export const PRICE_DECIMALS = 10;

const ONE = new Decimal(1);

/** Normalises a quote unit code, keeping pence distinct: "GBp" and "gbx" → "GBX". */
export function normalizeQuoteUnit(currency: string): string {
  const trimmed = (currency ?? "").trim();
  return trimmed === "GBp" ? "GBX" : trimmed.toUpperCase();
}

/** One ledger SPLIT row with the quantities the stepper saw around it. */
export type LedgerSplitRow = {
  transactionId: string;
  accountId: string;
  instrumentId: string;
  date: LocalDate;
  quantityBefore: Decimal;
  quantityAfter: Decimal;
  /** quantityAfter / quantityBefore; null when nothing was held before the row. */
  ratio: Decimal | null;
};

/**
 * Replays the ledger once through a `LedgerStepper` to find each SPLIT row's implied ratio.
 * `dates[i]` is the calendar day the engine applies `transactions[i]` on.
 */
export function collectLedgerSplits(transactions: ValuationTransaction[], dates: LocalDate[]): LedgerSplitRow[] {
  const stepper = new LedgerStepper();
  const rows: LedgerSplitRow[] = [];
  transactions.forEach((tx, index) => {
    const effect = stepper.apply(tx);
    if (tx.type !== TransactionType.SPLIT || !effect.position || !tx.instrumentId) return;
    const { quantityBefore, quantityAfter } = effect.position;
    rows.push({
      transactionId: tx.id,
      accountId: tx.accountId,
      instrumentId: tx.instrumentId,
      date: dates[index],
      quantityBefore,
      quantityAfter,
      ratio: quantityBefore.isZero() ? null : quantityAfter.div(quantityBefore)
    });
  });
  return rows;
}

/**
 * Ledger split events for one instrument, in date order, with suffix products so the factor
 * from any day to today's units is one lookup. The same split recorded in several accounts
 * counts once (the first row with a ratio wins).
 */
export class SplitFactors {
  readonly events: Array<{ date: LocalDate; ratio: Decimal }>;
  private readonly suffix: Decimal[];

  constructor(events: Array<{ date: LocalDate; ratio: Decimal }>) {
    const byDate = new Map<LocalDate, Decimal>();
    for (const event of events) if (!byDate.has(event.date) && event.ratio.gt(0)) byDate.set(event.date, event.ratio);
    this.events = [...byDate.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([date, ratio]) => ({ date, ratio }));
    this.suffix = new Array<Decimal>(this.events.length + 1);
    this.suffix[this.events.length] = ONE;
    for (let i = this.events.length - 1; i >= 0; i--) this.suffix[i] = this.suffix[i + 1].times(this.events[i].ratio);
  }

  /**
   * Product of the ratios of splits dated strictly after `date`: a raw price on `date`
   * divided by this is in today's (fully split-adjusted) units. A split applies on its own
   * day, before that day's close and trades.
   */
  after(date: LocalDate): Decimal {
    let lo = 0;
    let hi = this.events.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.events[mid].date > date) hi = mid;
      else lo = mid + 1;
    }
    return this.suffix[lo];
  }
}

export function splitFactorsByInstrument(rows: LedgerSplitRow[]): Map<string, SplitFactors> {
  const grouped = new Map<string, Array<{ date: LocalDate; ratio: Decimal }>>();
  for (const row of rows) {
    if (!row.ratio) continue;
    let list = grouped.get(row.instrumentId);
    if (!list) {
      list = [];
      grouped.set(row.instrumentId, list);
    }
    list.push({ date: row.date, ratio: row.ratio });
  }
  const result = new Map<string, SplitFactors>();
  for (const [instrumentId, events] of grouped) result.set(instrumentId, new SplitFactors(events));
  return result;
}

export type FallbackAnchor = {
  date: LocalDate;
  /** In the anchor currency and today's split-adjusted units. */
  adjusted: Decimal;
  kind: "TRADE" | "BROKER";
  /** How many trades (or snapshots) were averaged into this day's anchor. */
  count: number;
};

export type InstrumentFallback = {
  instrumentId: string;
  /** The most common trade currency (GBX kept as GBX); estimates are in this unit. */
  currency: string;
  anchors: FallbackAnchor[];
  splits: SplitFactors;
  /** Memo: (pᵢ₊₁/pᵢ)^(1/span) for the segment starting at anchor i. */
  dailyGrowth?: Array<Decimal | undefined>;
};

const EMPTY_SPLITS = new SplitFactors([]);

function mostCommon(currencies: string[]): string | null {
  const counts = new Map<string, number>();
  for (const currency of currencies) counts.set(currency, (counts.get(currency) ?? 0) + 1);
  let best: string | null = null;
  let bestCount = 0;
  // Ties go to the earliest occurrence: Map iteration follows first insertion.
  for (const [currency, count] of counts) {
    if (count > bestCount) {
      best = currency;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Builds fallback anchors for every instrument (TECH_PLAN 3.3) from all of the user's
 * accounts: ledger BUY/SELL prices, and broker snapshot prices (price evidence only, never
 * quantity). Anchors are converted to one anchor currency through ECB FX on their own date
 * (an anchor whose currency has no FX is dropped) and to today's split-adjusted units through
 * the ledger's split ratios. Same-day trades are averaged by quantity; a broker anchor on a day
 * that has a trade anchor is dropped.
 */
export function buildFallbackAnchors(params: {
  transactions: ValuationTransaction[];
  dates: LocalDate[];
  snapshotAnchors: Array<{ instrumentId: string; date: LocalDate; price: Decimal; currency: string }>;
  splits: Map<string, SplitFactors>;
  fx: FxResolver;
}): Map<string, InstrumentFallback> {
  type Candidate = { date: LocalDate; price: Decimal; currency: string; weight: Decimal };
  const trades = new Map<string, Candidate[]>();
  params.transactions.forEach((tx, index) => {
    if (!tx.instrumentId || (tx.type !== TransactionType.BUY && tx.type !== TransactionType.SELL)) return;
    const price = D(tx.price ?? null);
    if (!price.gt(0)) return;
    let list = trades.get(tx.instrumentId);
    if (!list) {
      list = [];
      trades.set(tx.instrumentId, list);
    }
    list.push({ date: params.dates[index], price, currency: normalizeQuoteUnit(tx.currency), weight: D(tx.quantity ?? null).abs() });
  });

  const snapshots = new Map<string, Candidate[]>();
  for (const anchor of params.snapshotAnchors) {
    if (!anchor.price.gt(0)) continue;
    let list = snapshots.get(anchor.instrumentId);
    if (!list) {
      list = [];
      snapshots.set(anchor.instrumentId, list);
    }
    list.push({ date: anchor.date, price: anchor.price, currency: normalizeQuoteUnit(anchor.currency), weight: ONE });
  }

  const result = new Map<string, InstrumentFallback>();
  const instrumentIds = new Set([...trades.keys(), ...snapshots.keys()]);
  for (const instrumentId of instrumentIds) {
    const tradeList = trades.get(instrumentId) ?? [];
    const snapshotList = snapshots.get(instrumentId) ?? [];
    const currency = mostCommon(tradeList.map((t) => t.currency)) ?? mostCommon(snapshotList.map((s) => s.currency));
    if (!currency) continue;
    const splits = params.splits.get(instrumentId) ?? EMPTY_SPLITS;

    const toAnchors = (list: Candidate[], kind: FallbackAnchor["kind"]) => {
      const byDate = new Map<LocalDate, { sum: Decimal; weight: Decimal; plain: Decimal; count: number }>();
      for (const candidate of list) {
        let price = candidate.price;
        if (candidate.currency !== currency) {
          const converted = params.fx.convert(candidate.price, candidate.currency, currency, candidate.date);
          if (!converted) continue;
          price = converted.value;
        }
        const adjusted = price.div(splits.after(candidate.date));
        const day = byDate.get(candidate.date) ?? { sum: new Decimal(0), weight: new Decimal(0), plain: new Decimal(0), count: 0 };
        day.sum = day.sum.plus(adjusted.times(candidate.weight));
        day.weight = day.weight.plus(candidate.weight);
        day.plain = day.plain.plus(adjusted);
        day.count += 1;
        byDate.set(candidate.date, day);
      }
      const anchors: FallbackAnchor[] = [];
      for (const [date, day] of byDate) {
        const adjusted = day.weight.gt(0) ? day.sum.div(day.weight) : day.plain.div(day.count);
        anchors.push({ date, adjusted, kind, count: day.count });
      }
      return anchors;
    };

    const tradeAnchors = toAnchors(tradeList, "TRADE");
    const tradeDays = new Set(tradeAnchors.map((a) => a.date));
    const brokerAnchors = toAnchors(snapshotList, "BROKER").filter((a) => !tradeDays.has(a.date));
    const anchors = [...tradeAnchors, ...brokerAnchors].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    if (anchors.length) result.set(instrumentId, { instrumentId, currency, anchors, splits });
  }
  return result;
}

export type FallbackMethod = "AT_ANCHOR" | "INTERPOLATED" | "CARRIED_FORWARD" | "CARRIED_BACKWARD" | "NONE";

export type FallbackEstimate = {
  /** Raw price in `currency` units for the ledger quantity held on the day. */
  price: Decimal | null;
  currency: string | null;
  priceDate: LocalDate | null;
  source: PriceSource;
  method: FallbackMethod;
  /** Days between the day and the anchor carried (0 unless carried). */
  carriedDays: number;
  previous: FallbackAnchor | null;
  next: FallbackAnchor | null;
};

/**
 * The fallback price for `date` (TECH_PLAN 3.3):
 *
 * 1. on an anchor day, that anchor (TRADE_INTERPOLATED, or BROKER_SNAPSHOT for a broker anchor);
 * 2. between two anchors, log-linear interpolation in split-adjusted space,
 *    p = p₁ × (p₂/p₁)^((D−A₁)/(A₂−A₁)) (TRADE_INTERPOLATED);
 * 3. after the last anchor, the last anchor carried forward (TRADE_CARRIED);
 * 4. before the first anchor, the first anchor carried backwards (TRADE_CARRIED);
 * 5. no anchors at all: UNPRICED.
 *
 * The estimate is converted back to the raw units valid on `date` and rounded to the
 * `PositionDay.price` scale.
 */
export function estimateFallbackPrice(fallback: InstrumentFallback | undefined, date: LocalDate): FallbackEstimate {
  if (!fallback || !fallback.anchors.length) {
    return { price: null, currency: null, priceDate: null, source: "UNPRICED", method: "NONE", carriedDays: 0, previous: null, next: null };
  }
  const { anchors, splits, currency } = fallback;
  let lo = 0;
  let hi = anchors.length - 1;
  let index = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (anchors[mid].date <= date) {
      index = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const toRaw = (adjusted: Decimal) => adjusted.times(splits.after(date)).toDecimalPlaces(PRICE_DECIMALS);

  if (index < 0) {
    const first = anchors[0];
    return {
      price: toRaw(first.adjusted),
      currency,
      priceDate: first.date,
      source: "TRADE_CARRIED",
      method: "CARRIED_BACKWARD",
      carriedDays: daysBetween(date, first.date),
      previous: null,
      next: first
    };
  }
  const previous = anchors[index];
  if (previous.date === date) {
    return {
      price: toRaw(previous.adjusted),
      currency,
      priceDate: date,
      source: previous.kind === "BROKER" ? "BROKER_SNAPSHOT" : "TRADE_INTERPOLATED",
      method: "AT_ANCHOR",
      carriedDays: 0,
      previous,
      next: anchors[index + 1] ?? null
    };
  }
  const next = anchors[index + 1];
  if (!next) {
    return {
      price: toRaw(previous.adjusted),
      currency,
      priceDate: previous.date,
      source: "TRADE_CARRIED",
      method: "CARRIED_FORWARD",
      carriedDays: daysBetween(previous.date, date),
      previous,
      next: null
    };
  }
  // p₁ × (p₂/p₁)^(k/n) computed as p₁ × g^k with the segment's daily factor g = (p₂/p₁)^(1/n):
  // one fractional power per segment, then an integer power per day (exponentiation by
  // squaring). The difference is far below the 10 dp a price is stored at.
  const span = daysBetween(previous.date, next.date);
  const elapsed = daysBetween(previous.date, date);
  fallback.dailyGrowth ??= new Array<Decimal | undefined>(anchors.length);
  let growth = fallback.dailyGrowth[index];
  if (!growth) {
    growth = next.adjusted.div(previous.adjusted).pow(ONE.div(span));
    fallback.dailyGrowth[index] = growth;
  }
  const adjusted = previous.adjusted.times(growth.pow(elapsed));
  return {
    price: toRaw(adjusted),
    currency,
    priceDate: date,
    source: "TRADE_INTERPOLATED",
    method: "INTERPOLATED",
    carriedDays: 0,
    previous,
    next
  };
}
