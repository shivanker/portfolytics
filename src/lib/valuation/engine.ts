import { TransactionType } from "@prisma/client";
import type { LocalDate, PriceSource, ValuationIssueKind, ValuationIssueSeverity } from "@/lib/analytics/types";
import { PRICE_SOURCES } from "@/lib/analytics/types";
import { isMarketPriced } from "@/lib/analytics/math/estimates";
import { addDays, daysBetween, eachDay } from "@/lib/analytics/dates";
import { D, Decimal } from "@/lib/decimal";
import { settledCash, type SettledCash } from "@/lib/ledger/settlement";
import { LedgerStepper, positionKey, type LedgerEffect } from "@/lib/ledger/stepper";
import {
  buildFallbackAnchors,
  collectLedgerSplits,
  splitFactorsByInstrument
} from "@/lib/valuation/fallback";
import {
  createFxResolver,
  currencyUnit,
  impliedFxObservations,
  majorCurrency,
  type FxRateResult
} from "@/lib/valuation/fx-resolver";
import { isMarketLink, type ValuationInputs, type ValuationTransaction } from "@/lib/valuation/inputs";
import { countIssues, issueDate, issueMoney, issueRange, IssueSpells, type ValuationIssueRow } from "@/lib/valuation/issues";
import { createPriceResolver, type ResolvedPrice } from "@/lib/valuation/price-resolver";
import { checkSplits, type SplitCheckResult } from "@/lib/valuation/splits-check";
import type { LiveFxUse, LiveQuoteUse } from "@/lib/valuation/snapshot";
import { transferLegsDigest } from "@/lib/valuation/transfer-legs";

/** Money columns are `Decimal(36, 12)`: every persisted money figure is rounded here first,
 *  so sums of persisted rows reproduce the engine's totals exactly. */
export const MONEY_DECIMALS = 12;
/** A position estimated from a ledger price older than this raises UNPRICED_POSITION (warn). */
export const CARRY_WARN_AFTER_DAYS = 30;
/** A position-day value move larger than this fraction with no activity raises VALUE_JUMP. */
export const VALUE_JUMP_THRESHOLD = new Decimal("0.5");

const ZERO = new Decimal(0);
const money = (value: Decimal) => value.toDecimalPlaces(MONEY_DECIMALS);

/** One `PortfolioDay`: an account on a calendar day, money in the base currency. */
export type PortfolioDayRow = {
  accountId: string;
  date: LocalDate;
  holdingsValue: Decimal;
  cashValue: Decimal;
  totalValue: Decimal;
  deposits: Decimal;
  withdrawals: Decimal;
  externalFlow: Decimal;
  dividends: Decimal;
  interest: Decimal;
  fees: Decimal;
  fxEffect: Decimal;
  realisedGain: Decimal;
  costBasis: Decimal;
  marketPricedValue: Decimal;
  unpricedPositions: number;
  /**
   * Not persisted. Cash moved by rows with no line of their own (ADJUSTMENT cash, FX
   * conversions, a VEST with no instrument, a BUY or SELL with no instrument), the excess of a
   * positive FEE/TAX row over its −|fee|, and the sub-1e-12 rounding of base-currency cash.
   * The market residual equals Σ position market gains + otherCash (see `checks.ts`).
   */
  otherCash: Decimal;
};

/** One `PositionDay`: an account × instrument on a calendar day. */
export type PositionDayRow = {
  accountId: string;
  instrumentId: string;
  date: LocalDate;
  quantity: Decimal;
  price: Decimal | null;
  priceCurrency: string | null;
  priceDate: LocalDate | null;
  priceSource: PriceSource;
  /** Base per 1 major unit of `priceCurrency`, full precision (persisted at 10 dp). */
  fxRate: Decimal | null;
  value: Decimal;
  tradeCash: Decimal;
  income: Decimal;
  fees: Decimal;
  fxEffect: Decimal;
  realisedGain: Decimal;
  costBasis: Decimal;
  inKindFlow: Decimal;
};

/**
 * A per-price-source record as a build stores it in its stats: `MARKET_LIVE` (WP31) is present
 * only when it is not zero, so a build with no live quote stores exactly the keys builds stored
 * before `MARKET_LIVE` existed, and a reader takes a missing `MARKET_LIVE` as zero.
 */
export type StoredBySource<T> = Omit<Record<PriceSource, T>, "MARKET_LIVE"> & { MARKET_LIVE?: T };

export type ValuationStats = {
  transactions: number;
  /** Transactions dated after the valuation date, applied on the valuation date. */
  futureDatedTransactions: number;
  days: number;
  accounts: number;
  positions: number;
  portfolioDayRows: number;
  positionDayRows: number;
  /** Position-days with a non-zero quantity, by price source. */
  positionDaysBySource: StoredBySource<number>;
  issues: ReturnType<typeof countIssues>;
  splitCheck: { matched: number; missingInLedger: number; missingInMarketData: number };
  /** Instruments in the ledger with no `InstrumentMarketLink` row (WP1 has not resolved them). */
  instrumentsWithoutLink: number;
  /** Transfers between the user's own accounts: links recorded, and links the build could apply.
   *  Absent when the user has none. */
  transferLinks?: { recorded: number; applied: number };
  latestDay: {
    date: LocalDate;
    holdingsValue: string;
    cashValue: string;
    totalValue: string;
    marketPricedValue: string;
    valueBySource: StoredBySource<string>;
    openPositions: number;
    unpricedPositions: number;
  } | null;
};

/**
 * One applied transfer between two of the user's accounts: a linked withdrawal and deposit, with
 * the day each leg was applied and its value in base currency (both positive). The two values
 * differ when the money is not in base currency and the legs fall on different days.
 */
export type ValuationTransferRow = {
  linkId: string;
  outAccountId: string;
  outDate: LocalDate;
  outValue: Decimal;
  inAccountId: string;
  inDate: LocalDate;
  inValue: Decimal;
  /** The money's currency as the rows settle it, and its amount there (positive). */
  currency: string;
  amount: Decimal;
  /**
   * `transferLegsDigest` of the two rows this link was applied to: each leg's account, its own
   * ledger day (not the day it was applied on), and the exact cash it settled. For comparison
   * with the ledger only; the figures above are what the analytics read.
   */
  legs: string;
  /**
   * Only for money not in base currency whose legs fall on different days: the money's value in
   * base currency on each day from the earlier leg's day to the day before the later leg's, at
   * that day's rate, as the account cash is valued (zero on a day with no rate). The first entry
   * equals the earlier leg's value. Without it the money is worth the earlier leg's value on
   * every one of those days.
   */
  transit?: Decimal[];
};

export type ValuationResult = {
  fromDate: LocalDate | null;
  toDate: LocalDate;
  latestPriceDate: LocalDate | null;
  /**
   * One per instrument held on the valuation date and priced from a live quote (`MARKET_LIVE`,
   * WP31), once across accounts, ordered by instrument id. Empty when none.
   */
  liveQuotes: LiveQuoteUse[];
  /**
   * One per currency whose live euro rate a conversion on the valuation date used (a position, cash,
   * or a flow), the base currency included when it was a leg; ordered by currency. Empty when none.
   */
  liveFx: LiveFxUse[];
  portfolioDays: PortfolioDayRow[];
  positionDays: PositionDayRow[];
  issues: ValuationIssueRow[];
  /** Ordered by link id. Changes no figure in `portfolioDays` or `positionDays`. */
  transfers: ValuationTransferRow[];
  stats: ValuationStats;
  /** The stepper's state after the last transaction, shaped like `computeLedgerHoldings()`'s
   *  non-zero holdings and cash. Not persisted; used by checks and the CLI. */
  closing: {
    positions: Array<{ accountId: string; instrumentId: string; quantity: Decimal }>;
    cash: Array<{ accountId: string; currency: string; balance: Decimal }>;
  };
};

type PositionTrack = {
  accountId: string;
  instrumentId: string;
  /** Base-currency average-cost pool. */
  pool: Decimal;
  /** State at the close of the previous calendar day. */
  prevQuantity: Decimal;
  prevValue: Decimal;
  prevCurrency: string | null;
  prevRate: Decimal | null;
  prevSource: PriceSource | null;
  /** End-of-day quantity on each day it changed, for the split check. */
  timeline: Array<{ date: LocalDate; quantity: Decimal }>;
};

type PositionDayAcc = {
  tradeCash: Decimal;
  income: Decimal;
  fees: Decimal;
  realisedGain: Decimal;
  inKindFlow: Decimal;
  /** Quantity added by today's SPLIT rows (the FX effect applies to the carried holding). */
  splitDelta: Decimal;
  /** A trade, split, adjustment, or in-kind transfer happened (suppresses VALUE_JUMP). */
  quantityActivity: boolean;
};

type AccountDayAcc = {
  deposits: Decimal;
  withdrawals: Decimal;
  inKindFlow: Decimal;
  dividends: Decimal;
  interest: Decimal;
  fees: Decimal;
  otherCash: Decimal;
};

type Valued = { resolved: ResolvedPrice; rate: FxRateResult | null; value: Decimal; source: PriceSource; fxMissing: boolean };

function emptyPositionAcc(): PositionDayAcc {
  return {
    tradeCash: ZERO,
    income: ZERO,
    fees: ZERO,
    realisedGain: ZERO,
    inKindFlow: ZERO,
    splitDelta: ZERO,
    quantityActivity: false
  };
}

function emptyAccountAcc(): AccountDayAcc {
  return { deposits: ZERO, withdrawals: ZERO, inKindFlow: ZERO, dividends: ZERO, interest: ZERO, fees: ZERO, otherCash: ZERO };
}

function zeroBySource<T>(value: () => T): Record<PriceSource, T> {
  return Object.fromEntries(PRICE_SOURCES.map((source) => [source, value()])) as Record<PriceSource, T>;
}

/** `record` with `MARKET_LIVE` left out while it is zero (`StoredBySource`); key order is `PRICE_SOURCES`'. */
function storedBySource<T>(record: Record<PriceSource, T>, isZero: (value: T) => boolean): StoredBySource<T> {
  return Object.fromEntries(
    PRICE_SOURCES.filter((source) => source !== "MARKET_LIVE" || !isZero(record[source])).map((source) => [source, record[source]])
  ) as StoredBySource<T>;
}

/**
 * Values one user's ledger on every calendar day from the first transaction to the valuation
 * date (TECH_PLAN 4.2). Pure: no I/O. Holdings rules come only from `LedgerStepper`; this
 * function feeds a parallel base-currency cost pool from the stepper's effects and prices each
 * open position through the price and FX resolvers.
 *
 * Per account and day, exactly:
 *   totalValue − previous totalValue
 *     = externalFlow + dividends + interest − fees + fxEffect + market residual,
 * and the market residual equals the sum of the positions' market gains plus `otherCash`.
 */
/**
 * The FX resolver, ledger split rows, fallback anchors, and price resolver for one run, built
 * the same way for the engine and for `scripts/valuation.ts explain`. `dates[i]` is the day
 * transaction i is applied on (its local date, clamped to the valuation date).
 */
export function buildPricing(inputs: ValuationInputs) {
  const toDate = inputs.valuationDate;
  const dates = inputs.transactions.map((tx) => (tx.localDate > toDate ? toDate : tx.localDate));
  const implied = impliedFxObservations(inputs.transactions, dates);
  // The engine's conversions may use live rates on the valuation date (WP31); the fallback chain's
  // anchors never do, so an estimate does not move with a live rate.
  const fx = createFxResolver(inputs.fxRows, "EUR", implied, { rates: inputs.liveRates ?? new Map(), valuationDate: toDate, timeZone: inputs.timeZone });
  const dailyFx = createFxResolver(inputs.fxRows, "EUR", implied);
  const ledgerSplits = collectLedgerSplits(inputs.transactions, dates);
  const fallback = buildFallbackAnchors({
    transactions: inputs.transactions,
    dates,
    snapshotAnchors: inputs.snapshotAnchors,
    splits: splitFactorsByInstrument(ledgerSplits),
    fx: dailyFx
  });
  const resolver = createPriceResolver({
    links: inputs.links,
    prices: inputs.prices,
    fallback,
    providerSplits: inputs.providerSplits,
    quotes: inputs.quotes,
    valuationDate: toDate
  });
  return { dates, fx, ledgerSplits, fallback, resolver };
}

export function computeValuation(inputs: ValuationInputs): ValuationResult {
  const base = majorCurrency(inputs.baseCurrency);
  const toDate = inputs.valuationDate;
  const transactions = inputs.transactions;
  const futureDatedTransactions = transactions.filter((tx) => tx.localDate > toDate).length;
  const { dates, fx, ledgerSplits, resolver } = buildPricing(inputs);

  const issues: ValuationIssueRow[] = [];
  const spells = new IssueSpells();
  const instrumentLabel = (instrumentId: string) => {
    const instrument = inputs.instruments.get(instrumentId);
    if (!instrument) return instrumentId;
    return instrument.symbol ? `${instrument.name} (${instrument.symbol})` : instrument.name;
  };

  // Transfers between the user's own accounts: each linked row, with what the day loop finds.
  type TransferLegFound = { accountId: string; date: LocalDate; ledgerDate: LocalDate; value: Decimal; currency: string; amount: Decimal; settled: SettledCash };
  type TransferFound = { out?: TransferLegFound; in?: TransferLegFound };
  const transferLegs = new Map<string, { side: "out" | "in"; found: TransferFound }>();
  const transferLinks: Array<{ linkId: string; found: TransferFound }> = [];
  for (const link of inputs.transferLinks ?? []) {
    // A row is an end of one transfer only; a link that reuses one is left out.
    if (link.outTransactionId === link.inTransactionId || transferLegs.has(link.outTransactionId) || transferLegs.has(link.inTransactionId)) continue;
    const found: TransferFound = {};
    transferLegs.set(link.outTransactionId, { side: "out", found });
    transferLegs.set(link.inTransactionId, { side: "in", found });
    transferLinks.push({ linkId: link.linkId, found });
  }

  const byDate = new Map<LocalDate, ValuationTransaction[]>();
  const accountFirstDay = new Map<string, LocalDate>();
  transactions.forEach((tx, index) => {
    const date = dates[index];
    const list = byDate.get(date) ?? [];
    list.push(tx);
    byDate.set(date, list);
    if (!accountFirstDay.has(tx.accountId)) accountFirstDay.set(tx.accountId, date);
  });

  const fromDate = dates.length ? dates[0] : null;
  const stepper = new LedgerStepper();
  const tracks = new Map<string, PositionTrack>();
  const openKeys = new Set<string>();
  const cashPrevValue = new Map<string, Decimal>();
  const portfolioDays: PortfolioDayRow[] = [];
  const positionDays: PositionDayRow[] = [];
  const positionDaysBySource = zeroBySource(() => 0);
  const heldInstruments = new Set<string>();
  const unknownByAccount = new Map<string, { count: number; firstDate: LocalDate; ids: string[] }>();
  const valueJumps = new Set<string>();
  let latestPriceDate: LocalDate | null = null;
  let latestDay: ValuationStats["latestDay"] = null;
  // Live quotes used and set aside on the valuation date, by instrument (WP31).
  const liveQuoteUses = new Map<string, LiveQuoteUse>();
  const quotesOutOfBand = new Set<string>();
  let days = 0;

  // FX findings are recorded once per currency and day.
  const fxNoted = new Set<string>();
  function noteFx(currency: string, date: LocalDate, found: FxRateResult | null) {
    const major = majorCurrency(currency);
    const ledgerImplied = found?.source === "LEDGER";
    if (major === base || (found && !found.stale && !ledgerImplied)) return;
    const tag = `${major}|${date}`;
    if (fxNoted.has(tag)) return;
    fxNoted.add(tag);
    if (found && ledgerImplied) {
      const age = daysBetween(found.rateDate, date);
      spells.touch({ kind: "FX_STALE", key: `${major}|LEDGER` }, date, (detail) => {
        detail.currency = major;
        detail.reason = "LEDGER_IMPLIED";
        detail.maxAgeDays = Math.max(Number(detail.maxAgeDays ?? 0), age);
      });
    } else if (!found) {
      spells.touch({ kind: "FX_MISSING", key: major }, date, (detail) => {
        detail.currency = major;
      });
    } else {
      const age = daysBetween(found.rateDate, date);
      spells.touch({ kind: "FX_STALE", key: major }, date, (detail) => {
        detail.currency = major;
        detail.maxAgeDays = Math.max(Number(detail.maxAgeDays ?? 0), age);
      });
    }
  }

  /** A settled cash leg in base currency, rounded to the money scale. */
  function flowToBase(settled: SettledCash, date: LocalDate): Decimal {
    const currency = majorCurrency(settled.currency);
    if (currency === base) return money(settled.amount);
    const found = fx.rate(currency, base, date);
    if (!settled.amount.isZero()) noteFx(currency, date, found);
    return found ? money(settled.amount.times(found.rate)) : ZERO;
  }

  if (fromDate) {
    for (const date of eachDay(fromDate, toDate)) {
      days += 1;
      const accountAcc = new Map<string, AccountDayAcc>();
      const positionAcc = new Map<string, PositionDayAcc>();
      const cashFlows = new Map<string, Decimal>();
      const priceCache = new Map<string, ResolvedPrice>();

      const accFor = (accountId: string) => {
        let acc = accountAcc.get(accountId);
        if (!acc) {
          acc = emptyAccountAcc();
          accountAcc.set(accountId, acc);
        }
        return acc;
      };
      const positionAccFor = (key: string) => {
        let acc = positionAcc.get(key);
        if (!acc) {
          acc = emptyPositionAcc();
          positionAcc.set(key, acc);
        }
        return acc;
      };
      const trackFor = (accountId: string, instrumentId: string) => {
        const key = positionKey(accountId, instrumentId);
        let track = tracks.get(key);
        if (!track) {
          track = {
            accountId,
            instrumentId,
            pool: ZERO,
            prevQuantity: ZERO,
            prevValue: ZERO,
            prevCurrency: null,
            prevRate: null,
            prevSource: null,
            timeline: []
          };
          tracks.set(key, track);
        }
        return track;
      };
      const resolvePrice = (instrumentId: string) => {
        let resolved = priceCache.get(instrumentId);
        if (!resolved) {
          resolved = resolver.priceOn(instrumentId, date);
          priceCache.set(instrumentId, resolved);
        }
        return resolved;
      };
      const valueOf = (instrumentId: string, quantity: Decimal): Valued => {
        const resolved = resolvePrice(instrumentId);
        if (!resolved.price || !resolved.currency) {
          return { resolved, rate: null, value: ZERO, source: "UNPRICED", fxMissing: false };
        }
        const rate = fx.rate(resolved.currency, base, date);
        if (!quantity.isZero()) noteFx(resolved.currency, date, rate);
        if (!rate) return { resolved, rate: null, value: ZERO, source: "UNPRICED", fxMissing: true };
        const unit = currencyUnit(resolved.currency);
        return {
          resolved,
          rate,
          value: money(quantity.times(resolved.price).div(unit.divisor).times(rate.rate)),
          source: resolved.source,
          fxMissing: false
        };
      };
      const removeCost = (track: PositionTrack, position: NonNullable<LedgerEffect["position"]>) => {
        if (position.quantityBefore.isZero() || position.reduction.isZero()) return ZERO;
        const removed = money(track.pool.times(position.reduction).div(position.quantityBefore.abs()));
        track.pool = track.pool.minus(removed);
        return removed;
      };
      /** The share of `value` that closed a short position (the stepper's `covered` of `quantity`). */
      const coverShare = (value: Decimal, position: NonNullable<LedgerEffect["position"]>, quantity: Decimal) =>
        position.covered.isZero() || quantity.isZero() ? ZERO : money(value.times(position.covered).div(quantity.abs()));
      const addExternalCash = (acc: AccountDayAcc, amount: Decimal) => {
        if (amount.gte(0)) acc.deposits = acc.deposits.plus(amount);
        else acc.withdrawals = acc.withdrawals.minus(amount);
      };

      // 1. Apply the day's transactions and accumulate flows.
      for (const tx of byDate.get(date) ?? []) {
        const effect = stepper.apply(tx);
        const acc = accFor(tx.accountId);
        let amount = ZERO;
        if (effect.cashApplied) {
          amount = flowToBase(effect.settled, date);
          const cashKey = `${tx.accountId}:${effect.settled.currency}`;
          cashFlows.set(cashKey, (cashFlows.get(cashKey) ?? ZERO).plus(amount));
        }

        const instrumentId = tx.instrument ? (tx.instrumentId ?? tx.instrument.id) : null;
        const key = instrumentId ? positionKey(tx.accountId, instrumentId) : null;
        const track = instrumentId ? trackFor(tx.accountId, instrumentId) : null;
        const pacc = key ? positionAccFor(key) : null;
        const position = effect.position;

        switch (tx.type) {
          case TransactionType.DEPOSIT:
          case TransactionType.WITHDRAWAL: {
            addExternalCash(acc, amount);
            const leg = transferLegs.get(tx.id);
            // A leg counts only as money leaving on the out side and arriving on the in side.
            if (leg && (leg.side === "out" ? amount.lt(0) : amount.gt(0))) {
              leg.found[leg.side] = {
                accountId: tx.accountId,
                date,
                ledgerDate: tx.localDate,
                value: amount.abs(),
                currency: effect.settled.currency,
                amount: effect.settled.amount.abs(),
                settled: effect.settled
              };
            }
            break;
          }
          case TransactionType.TRANSFER_IN:
          case TransactionType.TRANSFER_OUT:
          case TransactionType.VEST: {
            if (tx.type === TransactionType.VEST && !position) {
              acc.otherCash = acc.otherCash.plus(amount);
              break;
            }
            addExternalCash(acc, amount);
            if (!position || !track || !pacc || !instrumentId) break;
            const delta = position.quantityAfter.minus(position.quantityBefore);
            if (delta.isZero()) break;
            const valued = valueOf(instrumentId, delta);
            pacc.inKindFlow = pacc.inKindFlow.plus(valued.value);
            acc.inKindFlow = acc.inKindFlow.plus(valued.value);
            pacc.quantityActivity = true;
            if (position.kind === "ACQUIRE") track.pool = track.pool.plus(valued.value.minus(coverShare(valued.value, position, delta)));
            else if (position.kind === "DISPOSE") removeCost(track, position); // realised gain zero by construction
            issues.push({
              kind: "IN_KIND_TRANSFER",
              severity: "info",
              accountId: tx.accountId,
              instrumentId,
              date,
              detail: {
                transactionId: tx.id,
                type: tx.type,
                quantity: delta.toFixed(),
                marketValue: valued.value.toFixed(),
                priceSource: valued.source,
                message:
                  `${instrumentLabel(instrumentId)}: ${tx.type === TransactionType.TRANSFER_OUT ? "transfer out" : tx.type === TransactionType.VEST ? "vest" : "transfer in"} ` +
                  `of ${delta.abs().toFixed()} on ${issueDate(date)} had no cash leg, so it counts as a ${delta.gt(0) ? "deposit" : "withdrawal"} ` +
                  `at market value (${valued.source === "UNPRICED" ? "no price, so zero" : issueMoney(base, valued.value)}).`
              }
            });
            break;
          }
          case TransactionType.BUY:
          case TransactionType.SELL: {
            if (!position || !track || !pacc) {
              acc.otherCash = acc.otherCash.plus(amount);
              break;
            }
            pacc.tradeCash = pacc.tradeCash.plus(amount);
            pacc.quantityActivity = true;
            const embedded = D(tx.fees ?? null).plus(D(tx.taxes ?? null));
            if (!embedded.isZero()) {
              const feeCash = settledCash(
                { currency: tx.currency, amount: embedded, fxRate: tx.fxRate },
                { currency: tx.account.currency, institutionSlug: tx.account.institution.slug }
              );
              const fee = flowToBase(feeCash, date).abs();
              pacc.fees = pacc.fees.plus(fee);
              acc.fees = acc.fees.plus(fee);
            }
            if (position.kind === "ACQUIRE") {
              // The part of a purchase that closes a short is a realised result, not cost.
              const covering = coverShare(amount, position, D(tx.quantity ?? null));
              pacc.realisedGain = pacc.realisedGain.plus(covering);
              track.pool = track.pool.plus(amount.minus(covering).abs());
            } else if (position.kind === "DISPOSE") {
              const removed = removeCost(track, position);
              pacc.realisedGain = pacc.realisedGain.plus(amount.minus(removed));
            }
            break;
          }
          case TransactionType.DIVIDEND:
            acc.dividends = acc.dividends.plus(amount);
            if (pacc) pacc.income = pacc.income.plus(amount);
            break;
          case TransactionType.INTEREST:
            acc.interest = acc.interest.plus(amount);
            break;
          case TransactionType.FEE:
          case TransactionType.TAX:
            acc.fees = acc.fees.plus(amount.abs());
            acc.otherCash = acc.otherCash.plus(amount).plus(amount.abs());
            break;
          case TransactionType.SPLIT:
            if (position && pacc) {
              pacc.splitDelta = pacc.splitDelta.plus(position.quantityAfter.minus(position.quantityBefore));
              pacc.quantityActivity = true;
            }
            acc.otherCash = acc.otherCash.plus(amount);
            break;
          case TransactionType.ADJUSTMENT:
            if (position && pacc) pacc.quantityActivity = true;
            acc.otherCash = acc.otherCash.plus(amount);
            break;
          case TransactionType.UNKNOWN: {
            const entry = unknownByAccount.get(tx.accountId) ?? { count: 0, firstDate: date, ids: [] };
            entry.count += 1;
            if (entry.ids.length < 20) entry.ids.push(tx.id);
            unknownByAccount.set(tx.accountId, entry);
            acc.otherCash = acc.otherCash.plus(amount);
            break;
          }
          default:
            // FX conversions and anything else: no line of their own; the cash lands in the
            // market residual.
            acc.otherCash = acc.otherCash.plus(amount);
        }
        // A position that this row left closed or short holds nothing at cost, as the stepper
        // says (`bookCostAfter`): whatever took it there (a negative adjustment as much as a
        // sale), no cost carries into a holding a later row opens, the same day or after.
        if (position && track && position.quantityAfter.lte(0)) track.pool = ZERO;
      }

      // 2. Value positions held at the close or touched today.
      const accountPositions = new Map<
        string,
        { holdings: Decimal; market: Decimal; realised: Decimal; costBasis: Decimal; fx: Decimal; unpriced: number }
      >();
      const keys = new Set<string>([...openKeys, ...positionAcc.keys()]);
      for (const key of keys) {
        const track = tracks.get(key);
        if (!track) continue;
        const pacc = positionAcc.get(key) ?? emptyPositionAcc();
        const quantity = stepper.position(key)?.quantity ?? ZERO;
        const valued = valueOf(track.instrumentId, quantity);
        const { resolved, rate } = valued;

        let fxEffect = ZERO;
        const carried = track.prevQuantity.plus(pacc.splitDelta);
        if (
          !carried.isZero() &&
          resolved.price &&
          resolved.currency &&
          rate &&
          track.prevRate &&
          track.prevCurrency === resolved.currency &&
          majorCurrency(resolved.currency) !== base
        ) {
          const unit = currencyUnit(resolved.currency);
          fxEffect = money(carried.times(resolved.price).div(unit.divisor).times(rate.rate.minus(track.prevRate)));
        }

        const open = !quantity.isZero();
        const costBasis = open ? track.pool : ZERO;
        positionDays.push({
          accountId: track.accountId,
          instrumentId: track.instrumentId,
          date,
          quantity,
          price: resolved.price,
          priceCurrency: resolved.currency,
          priceDate: resolved.priceDate,
          priceSource: valued.source,
          fxRate: rate ? rate.rate : null,
          value: valued.value,
          tradeCash: pacc.tradeCash,
          income: pacc.income,
          fees: pacc.fees,
          fxEffect,
          realisedGain: pacc.realisedGain,
          costBasis,
          inKindFlow: pacc.inKindFlow
        });

        const totals =
          accountPositions.get(track.accountId) ??
          { holdings: ZERO, market: ZERO, realised: ZERO, costBasis: ZERO, fx: ZERO, unpriced: 0 };
        totals.holdings = totals.holdings.plus(valued.value);
        if (isMarketPriced(valued.source)) totals.market = totals.market.plus(valued.value);
        totals.realised = totals.realised.plus(pacc.realisedGain);
        totals.costBasis = totals.costBasis.plus(costBasis);
        totals.fx = totals.fx.plus(fxEffect);
        accountPositions.set(track.accountId, totals);

        if (open) {
          heldInstruments.add(track.instrumentId);
          positionDaysBySource[valued.source] += 1;
          if (valued.source === "UNPRICED") totals.unpriced += 1;
          const subject = { accountId: track.accountId, instrumentId: track.instrumentId };
          if (quantity.lt(0)) {
            spells.touch({ kind: "NEGATIVE_QUANTITY", ...subject }, date, (detail) => {
              const min = detail.minQuantity === undefined ? quantity : Decimal.min(D(detail.minQuantity as string), quantity);
              detail.minQuantity = min.toFixed();
            });
          }
          if (valued.source === "UNPRICED") {
            spells.touch({ kind: "UNPRICED_POSITION", severity: "error", key: "UNPRICED", ...subject }, date, (detail) => {
              detail.reason = valued.fxMissing ? "FX_MISSING" : "NO_PRICE";
              if (valued.fxMissing) detail.currency = resolved.currency;
            });
          } else if (resolved.fallback?.method === "CARRIED_BACKWARD") {
            spells.touch({ kind: "UNPRICED_POSITION", severity: "warn", key: "CARRIED_BACKWARD", ...subject }, date, (detail) => {
              detail.reason = "CARRIED_BACKWARD";
              detail.anchorDate = resolved.priceDate;
            });
          } else if (resolved.fallback?.method === "CARRIED_FORWARD" && resolved.fallback.carriedDays > CARRY_WARN_AFTER_DAYS) {
            spells.touch({ kind: "UNPRICED_POSITION", severity: "warn", key: "CARRIED_LONG", ...subject }, date, (detail) => {
              detail.reason = "CARRIED_LONG";
              detail.anchorDate = resolved.priceDate;
              detail.maxCarriedDays = Math.max(Number(detail.maxCarriedDays ?? 0), resolved.fallback?.carriedDays ?? 0);
            });
          } else if (valued.source === "MARKET_STALE") {
            spells.touch({ kind: "STALE_MARKET_PRICE", ...subject }, date, (detail) => {
              detail.maxAgeDays = Math.max(Number(detail.maxAgeDays ?? 0), resolved.marketAgeDays ?? 0);
            });
          }
          if (
            !pacc.quantityActivity &&
            !track.prevQuantity.isZero() &&
            !track.prevValue.isZero() &&
            valued.value.div(track.prevValue).minus(1).abs().gt(VALUE_JUMP_THRESHOLD)
          ) {
            valueJumps.add(`${key}|${date}`);
            const change = valued.value.div(track.prevValue).minus(1).times(100);
            issues.push({
              kind: "VALUE_JUMP",
              severity: "warn",
              accountId: track.accountId,
              instrumentId: track.instrumentId,
              date,
              detail: {
                previousValue: track.prevValue.toFixed(),
                value: valued.value.toFixed(),
                changePercent: change.toDecimalPlaces(1).toFixed(1),
                previousSource: track.prevSource,
                source: valued.source,
                message: `${instrumentLabel(track.instrumentId)} moved ${change.toDecimalPlaces(1).toFixed(1)}% in value on ${issueDate(date)} with no trade, split or transfer.`
              }
            });
          }
          if (date === toDate && isMarketPriced(valued.source) && resolved.priceDate) {
            if (!latestPriceDate || resolved.priceDate > latestPriceDate) latestPriceDate = resolved.priceDate;
          }
          if (date === toDate && valued.source === "MARKET_LIVE" && resolved.live && !liveQuoteUses.has(track.instrumentId)) {
            liveQuoteUses.set(track.instrumentId, {
              instrumentId: track.instrumentId,
              quotedAt: resolved.live.quotedAt.toISOString(),
              sessionEnd: resolved.live.sessionEnd?.toISOString() ?? null,
              delayed: resolved.live.delayed
            });
          }
          if (date === toDate && resolved.quoteSetAside === "OUT_OF_BAND") quotesOutOfBand.add(track.instrumentId);
        }

        if (!quantity.eq(track.prevQuantity)) track.timeline.push({ date, quantity });
        track.prevQuantity = quantity;
        track.prevValue = valued.value;
        track.prevCurrency = rate ? resolved.currency : null;
        track.prevRate = rate ? rate.rate : null;
        track.prevSource = valued.source;
        if (open) openKeys.add(key);
        else openKeys.delete(key);
      }

      // 3. Cash value, and FX effect on foreign cash.
      const accountCash = new Map<string, { value: Decimal; fx: Decimal; other: Decimal }>();
      for (const balance of stepper.cashBalances()) {
        const cashKey = `${balance.accountId}:${balance.currency}`;
        const previous = cashPrevValue.get(cashKey) ?? ZERO;
        const flows = cashFlows.get(cashKey) ?? ZERO;
        const currency = majorCurrency(balance.currency);
        const totals = accountCash.get(balance.accountId) ?? { value: ZERO, fx: ZERO, other: ZERO };
        let value: Decimal;
        if (currency === base) {
          value = money(balance.balance);
          // Rounding each flow to 12 dp can leave a sub-1e-12 difference; it is not FX.
          totals.other = totals.other.plus(value.minus(previous).minus(flows));
        } else {
          const rate = fx.rate(currency, base, date);
          if (!balance.balance.isZero()) noteFx(currency, date, rate);
          value = rate ? money(balance.balance.times(rate.rate)) : ZERO;
          // c(D−1) × (X_D − X_{D−1}), as the exact remainder of the day's change in value.
          totals.fx = totals.fx.plus(value.minus(previous).minus(flows));
        }
        totals.value = totals.value.plus(value);
        accountCash.set(balance.accountId, totals);
        cashPrevValue.set(cashKey, value);
      }

      // 4. One row per account active today.
      let dayHoldings = ZERO;
      let dayCash = ZERO;
      let dayMarket = ZERO;
      let dayUnpriced = 0;
      for (const [accountId, firstDay] of accountFirstDay) {
        if (firstDay > date) continue;
        const acc = accountAcc.get(accountId) ?? emptyAccountAcc();
        const positions = accountPositions.get(accountId);
        const cash = accountCash.get(accountId) ?? { value: ZERO, fx: ZERO, other: ZERO };
        const holdingsValue = positions?.holdings ?? ZERO;
        const fees = acc.fees;
        portfolioDays.push({
          accountId,
          date,
          holdingsValue,
          cashValue: cash.value,
          totalValue: holdingsValue.plus(cash.value),
          deposits: acc.deposits,
          withdrawals: acc.withdrawals,
          externalFlow: acc.deposits.minus(acc.withdrawals).plus(acc.inKindFlow),
          dividends: acc.dividends,
          interest: acc.interest,
          fees,
          fxEffect: (positions?.fx ?? ZERO).plus(cash.fx),
          realisedGain: positions?.realised ?? ZERO,
          costBasis: positions?.costBasis ?? ZERO,
          marketPricedValue: positions?.market ?? ZERO,
          unpricedPositions: positions?.unpriced ?? 0,
          otherCash: acc.otherCash.plus(cash.other)
        });
        dayHoldings = dayHoldings.plus(holdingsValue);
        dayCash = dayCash.plus(cash.value);
        dayMarket = dayMarket.plus(positions?.market ?? ZERO);
        dayUnpriced += positions?.unpriced ?? 0;
      }

      if (date === toDate) {
        const valueBySource = zeroBySource(() => ZERO);
        let openPositions = 0;
        for (let i = positionDays.length - 1; i >= 0 && positionDays[i].date === date; i--) {
          const row = positionDays[i];
          if (row.quantity.isZero()) continue;
          openPositions += 1;
          valueBySource[row.priceSource] = valueBySource[row.priceSource].plus(row.value);
        }
        latestDay = {
          date,
          holdingsValue: dayHoldings.toFixed(),
          cashValue: dayCash.toFixed(),
          totalValue: dayHoldings.plus(dayCash).toFixed(),
          marketPricedValue: dayMarket.toFixed(),
          valueBySource: Object.fromEntries(
            Object.entries(storedBySource(valueBySource, (value) => value.isZero())).map(([source, value]) => [source, value.toFixed()])
          ) as StoredBySource<string>,
          openPositions,
          unpricedPositions: dayUnpriced
        };
      }
    }
  }

  // 5. Checks after the loop: splits, links, unknown rows.
  const quantityAtClose = (accountId: string, instrumentId: string, date: LocalDate) => {
    const timeline = tracks.get(positionKey(accountId, instrumentId))?.timeline ?? [];
    let quantity = ZERO;
    for (const point of timeline) {
      if (point.date > date) break;
      quantity = point.quantity;
    }
    return quantity;
  };
  const splitCheck: SplitCheckResult = checkSplits({
    positions: [...tracks.values()].filter((t) => t.timeline.length > 0),
    ledgerSplits,
    providerSplits: inputs.providerSplits,
    links: inputs.links,
    quantityAtClose,
    valuationDate: toDate
  });
  const symbolOf = (instrumentId: string) => inputs.links.get(instrumentId)?.symbol ?? inputs.instruments.get(instrumentId)?.symbol ?? null;
  for (const missing of splitCheck.missingInLedger) {
    const ratio = missing.ratio.toDecimalPlaces(6).toFixed();
    const nearby = missing.nearbyLedger;
    const ledgerSays = nearby
      ? nearby.ratio
        ? `the ledger's ${nearby.rows === 1 ? "split row" : `${nearby.rows} split rows`} there ${nearby.rows === 1 ? "gives" : "give"} ${nearby.ratio.toDecimalPlaces(6).toFixed()}-for-1`
        : "the ledger's split there has no ratio because nothing was held before it"
      : null;
    issues.push({
      kind: "SPLIT_MISSING_IN_LEDGER",
      severity: "error",
      accountId: missing.accountId,
      instrumentId: missing.instrumentId,
      date: missing.exDate,
      detail: {
        exDate: missing.exDate,
        ratio: missing.ratio.toFixed(),
        marketSymbolId: missing.marketSymbolId,
        symbol: symbolOf(missing.instrumentId),
        quantityBefore: missing.quantityBefore.toFixed(),
        nearbyLedgerSplit: nearby
          ? { date: nearby.date, ratio: nearby.ratio?.toFixed() ?? null, transactionId: nearby.transactionId, rows: nearby.rows }
          : null,
        fix: nearby
          ? "Review the SPLIT rows near that date: one may be entered twice or carry the wrong quantity. Roll back or correct it with a correction batch."
          : "Add the SPLIT row with a correction batch (scripts/import-corrections.ts).",
        message: ledgerSays
          ? `${instrumentLabel(missing.instrumentId)}: the market data shows a ${ratio}-for-1 split on ${issueDate(missing.exDate)}, ` +
            `but ${ledgerSays}, so later values are wrong.`
          : `${instrumentLabel(missing.instrumentId)}: the market data shows a ${ratio}-for-1 split on ${issueDate(missing.exDate)} ` +
            "that the ledger does not record, so later values are off by that factor."
      }
    });
    const jumpKey = `${positionKey(missing.accountId, missing.instrumentId)}|${missing.exDate}`;
    if (!valueJumps.has(jumpKey)) {
      valueJumps.add(jumpKey);
      issues.push({
        kind: "VALUE_JUMP",
        severity: "warn",
        accountId: missing.accountId,
        instrumentId: missing.instrumentId,
        date: missing.exDate,
        detail: {
          reason: "SPLIT_MISSING_IN_LEDGER",
          ratio: missing.ratio.toFixed(),
          message: `${instrumentLabel(missing.instrumentId)} changes value on ${issueDate(missing.exDate)} by the factor of a split the ledger does not record.`
        }
      });
    }
  }
  for (const missing of splitCheck.missingInMarketData) {
    issues.push({
      kind: "SPLIT_MISSING_IN_MARKET_DATA",
      severity: "info",
      accountId: missing.accountId,
      instrumentId: missing.instrumentId,
      date: missing.date,
      detail: {
        transactionId: missing.transactionId,
        ratio: missing.ratio?.toFixed() ?? null,
        marketSymbolId: missing.marketSymbolId,
        symbol: symbolOf(missing.instrumentId),
        message:
          `${instrumentLabel(missing.instrumentId)}: the ledger records a split on ${issueDate(missing.date)} that the market data does not show; ` +
          "if the provider is only late, values are still right."
      }
    });
  }

  const openOnValuationDate = new Set([...openKeys].map((key) => tracks.get(key)?.instrumentId).filter(Boolean) as string[]);
  let instrumentsWithoutLink = 0;
  for (const instrumentId of inputs.instruments.keys()) if (!inputs.links.has(instrumentId)) instrumentsWithoutLink += 1;
  for (const instrumentId of heldInstruments) {
    const link = inputs.links.get(instrumentId);
    const open = openOnValuationDate.has(instrumentId);
    const symbol = inputs.instruments.get(instrumentId)?.symbol ?? null;
    let kind: ValuationIssueKind | null = null;
    let severity: ValuationIssueSeverity = open ? "warn" : "info";
    let reason = "";
    // The user's own listing choice (WP28): existing kinds with their own reasons, so the
    // snapshot format does not change.
    const chosenSymbol = link?.symbol ?? symbol;
    if (link?.origin === "USER_NO_MARKET_DATA") {
      kind = "UNRESOLVED_SYMBOL";
      severity = "info";
      reason = "CHOSEN_NO_MARKET_DATA";
    } else if (link?.origin === "USER_LISTING") {
      if (!isMarketLink(link) || !link.quoteCurrency || !(inputs.prices.get(link.marketSymbolId)?.length)) {
        kind = "UNRESOLVED_SYMBOL";
        reason = "CHOSEN_LISTING_MISSING";
      } else if (link.userPriceCheck === "FAILED") {
        kind = "PRICE_CHECK_FAILED";
        severity = "warn";
        reason = "CHOSEN_LISTING_DISAGREES";
      }
      // A chosen listing no trade of the user's could check raises nothing: the user chose it.
    } else if (!link) {
      kind = "UNRESOLVED_SYMBOL";
      reason = "NO_LINK";
    } else if (link.status === "UNRESOLVED") {
      kind = "UNRESOLVED_SYMBOL";
      reason = "UNRESOLVED";
    } else if (link.status === "PRICE_CHECK_FAILED") {
      kind = "PRICE_CHECK_FAILED";
      severity = "warn";
      reason = link.userPriceCheck === "FAILED" ? "USER_PRICE_CHECK_FAILED" : "PRICE_CHECK_FAILED";
    } else if (isMarketLink(link) && (!link.quoteCurrency || !(inputs.prices.get(link.marketSymbolId)?.length))) {
      kind = "UNRESOLVED_SYMBOL";
      reason = link.quoteCurrency ? "LISTING_HAS_NO_CLOSES" : "LISTING_HAS_NO_CURRENCY";
    } else if (isMarketLink(link) && link.userPriceCheck === "NOT_CHECKED") {
      // Valued from the link, but no trade price of this user's could check it (review 2,
      // remaining gap of earlier finding 4): said, not hidden.
      kind = "PRICE_NOT_CHECKED";
      severity = "info";
      reason = "NOT_CHECKED_AGAINST_YOUR_TRADES";
    }
    if (!kind) continue;
    const label = instrumentLabel(instrumentId);
    const message =
      reason === "CHOSEN_NO_MARKET_DATA"
        ? `${label} is valued from your own trade prices, as you chose.`
        : reason === "CHOSEN_LISTING_MISSING"
        ? `${label}: the listing you chose, ${chosenSymbol ?? "unknown"}, has no stored prices, so it is valued from ledger prices.`
        : reason === "CHOSEN_LISTING_DISAGREES"
        ? `${label} is valued from the listing you chose, ${chosenSymbol ?? "unknown"}, although your own trade prices do not match it.`
        : reason === "NOT_CHECKED_AGAINST_YOUR_TRADES"
        ? `${label} is valued from its market listing, which has not been checked against your own trade prices: your ledger has no trade price it can be compared with.`
        : reason === "USER_PRICE_CHECK_FAILED"
        ? `${label}: the market listing it is linked to disagrees with your own trade prices, so it is valued from ledger prices (an estimate).`
        : kind === "PRICE_CHECK_FAILED"
        ? `${label}: the candidate market listing disagrees with the ledger's trade prices, so it is valued from ledger prices.`
        : reason === "NO_LINK"
          ? `${label} has not been matched to a market listing yet, so it is valued from ledger prices.`
          : reason === "UNRESOLVED"
            ? `${label} has no market listing, so it is valued from ledger prices.`
            : `${label} is linked to a market listing with no usable closes yet, so it is valued from ledger prices.`;
    issues.push({
      kind,
      severity,
      accountId: null,
      instrumentId,
      date: null,
      detail: { reason, linkStatus: link?.status ?? null, symbol: link?.origin === "USER_LISTING" ? chosenSymbol : symbol, open, message }
    });
  }

  // Live data set aside on the valuation date (WP31): a held instrument's quote, or a needed
  // currency's live rate, too far from its last close or daily rate. Other reasons raise nothing.
  // `quotesOutOfBand` holds only instruments open at the valuation date's close (it is filled in the
  // open-position branch of the day loop).
  for (const instrumentId of [...quotesOutOfBand].sort()) {
    const label = instrumentLabel(instrumentId);
    issues.push({
      kind: "LIVE_DATA_SET_ASIDE",
      severity: "info",
      accountId: null,
      instrumentId,
      date: toDate,
      detail: {
        reason: "QUOTE_OUT_OF_BAND",
        message: `${label}: the live quote on ${issueDate(toDate)} was more than 30% below or 43% above its last close (perhaps a split not shown yet), so the last close is used.`
      }
    });
  }
  for (const [currency, reason] of [...fx.liveSetAside()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (reason !== "OUT_OF_BAND") continue;
    issues.push({
      kind: "LIVE_DATA_SET_ASIDE",
      severity: "info",
      accountId: null,
      instrumentId: null,
      date: toDate,
      detail: {
        reason: "RATE_OUT_OF_BAND",
        currency,
        message: `The live ${currency} rate on ${issueDate(toDate)} was set aside: it is more than 10% from the latest daily rate, so today's figures use the daily rate.`
      }
    });
  }

  for (const [accountId, entry] of unknownByAccount) {
    issues.push({
      kind: "UNKNOWN_TRANSACTION",
      severity: "warn",
      accountId,
      instrumentId: null,
      date: entry.firstDate,
      detail: {
        count: entry.count,
        transactionIds: entry.ids,
        message: `${entry.count} unrecognised transaction${entry.count === 1 ? "" : "s"} from ${issueDate(entry.firstDate)} ${entry.count === 1 ? "has" : "have"} no effect on value.`
      }
    });
  }

  issues.push(
    ...spells.rows((spell) => {
      const label = spell.instrumentId ? instrumentLabel(spell.instrumentId) : "";
      const range = issueRange(spell.firstDate, spell.lastDate);
      switch (spell.kind) {
        case "UNPRICED_POSITION":
          if (spell.detail.reason === "CARRIED_BACKWARD") {
            return `${label} was held before its first known price; the price of ${issueDate(String(spell.detail.anchorDate))} was carried back (${range}).`;
          }
          if (spell.detail.reason === "CARRIED_LONG") {
            return `${label} is estimated from a ledger price up to ${spell.detail.maxCarriedDays} days old (${range}).`;
          }
          return spell.detail.reason === "FX_MISSING"
            ? `${label} has no exchange rate for ${spell.detail.currency} and is counted at zero (${range}).`
            : `${label} has no price at all and is counted at zero (${range}).`;
        case "STALE_MARKET_PRICE":
          return `${label} used a market close up to ${spell.detail.maxAgeDays} days old (${range}).`;
        case "FX_MISSING":
          return `No exchange rate for ${spell.detail.currency}; amounts in it are counted at zero (${range}).`;
        case "FX_STALE":
          return spell.detail.reason === "LEDGER_IMPLIED"
            ? `No ECB rate for ${spell.detail.currency}: amounts were converted at the broker's own rates from ledger rows, up to ${spell.detail.maxAgeDays} days old (${range}).`
            : `The exchange rate for ${spell.detail.currency} was up to ${spell.detail.maxAgeDays} days old (${range}).`;
        case "NEGATIVE_QUANTITY":
          return `${label} has a negative quantity in the ledger (an oversell), valued as is (${range}).`;
        default:
          return `${label ? `${label}: valuation` : "Valuation"} issue ${range}.`;
      }
    })
  );

  const closing: ValuationResult["closing"] = { positions: [], cash: [] };
  for (const position of stepper.positions()) {
    if (!position.quantity.isZero()) {
      closing.positions.push({ accountId: position.accountId, instrumentId: position.instrumentId, quantity: position.quantity });
    }
  }
  for (const balance of stepper.cashBalances()) {
    if (!balance.balance.isZero()) closing.cash.push({ accountId: balance.accountId, currency: balance.currency, balance: balance.balance });
  }

  const transfers: ValuationTransferRow[] = [];
  for (const { linkId, found } of transferLinks) {
    if (!found.out || !found.in || found.out.accountId === found.in.accountId) continue;
    // While the money is between the two legs it is held once, in its own currency: valued at
    // each day's rate, exactly as account cash is, so its FX effect falls on the day it happens.
    const currency = majorCurrency(found.out.currency);
    const [first, last] = found.out.date <= found.in.date ? [found.out.date, found.in.date] : [found.in.date, found.out.date];
    let transit: Decimal[] | undefined;
    if (currency !== base && first < last) {
      transit = [];
      for (let date = first; date < last; date = addDays(date, 1)) {
        const rate = fx.rate(currency, base, date);
        transit.push(rate ? money(found.out.amount.times(rate.rate)) : ZERO);
      }
    }
    transfers.push({
      linkId,
      outAccountId: found.out.accountId,
      outDate: found.out.date,
      outValue: found.out.value,
      inAccountId: found.in.accountId,
      inDate: found.in.date,
      inValue: found.in.value,
      currency: found.out.currency,
      amount: found.out.amount,
      legs: transferLegsDigest(
        { accountId: found.out.accountId, date: found.out.ledgerDate, settled: found.out.settled },
        { accountId: found.in.accountId, date: found.in.ledgerDate, settled: found.in.settled }
      ),
      ...(transit ? { transit } : {})
    });
  }
  transfers.sort((a, b) => (a.linkId < b.linkId ? -1 : a.linkId > b.linkId ? 1 : 0));
  const recordedLinks = inputs.transferLinksRecorded ?? inputs.transferLinks?.length ?? 0;

  const liveFx: LiveFxUse[] = [...fx.liveUsed()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([currency, rate]) => ({ currency, perEuro: rate.rate.toFixed(), quotedAt: rate.quotedAt.toISOString(), sessionEnd: rate.sessionEnd.toISOString() }));

  return {
    fromDate,
    toDate,
    latestPriceDate,
    liveQuotes: [...liveQuoteUses.values()].sort((a, b) => (a.instrumentId < b.instrumentId ? -1 : a.instrumentId > b.instrumentId ? 1 : 0)),
    liveFx,
    portfolioDays,
    positionDays,
    issues,
    transfers,
    stats: {
      transactions: transactions.length,
      futureDatedTransactions,
      days,
      accounts: accountFirstDay.size,
      positions: tracks.size,
      portfolioDayRows: portfolioDays.length,
      positionDayRows: positionDays.length,
      positionDaysBySource: storedBySource(positionDaysBySource, (count) => count === 0),
      issues: countIssues(issues),
      splitCheck: {
        matched: splitCheck.matched.length,
        missingInLedger: splitCheck.missingInLedger.length,
        missingInMarketData: splitCheck.missingInMarketData.length
      },
      instrumentsWithoutLink,
      ...(recordedLinks > 0 ? { transferLinks: { recorded: recordedLinks, applied: transfers.length } } : {}),
      latestDay
    },
    closing
  };
}
