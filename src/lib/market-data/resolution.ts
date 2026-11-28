/**
 * Symbol resolution (TECH_PLAN 2.4): finds the Yahoo listing that prices each instrument.
 * Candidates are tried in order (ledger symbol, exchange suffix, OpenFIGI by FIGI, OpenFIGI by
 * ISIN) and the first that fetches, has a quote currency, and agrees with the ledger's own
 * trade prices wins. Each instrument's link records every attempt and the cross-check.
 */
import { MarketDataFetchOutcome, MarketLinkStatus, Prisma, type PrismaClient } from "@prisma/client";
import { addDays, daysBetween, toLocalDate, todayIn } from "@/lib/analytics/dates";
import type { LocalDate, ProviderHints } from "@/lib/analytics/types";
import { D, type Decimal } from "@/lib/decimal";
import { majorCurrency, minorDivisor, normalizeQuoteCurrency, resolveQuoteCurrency } from "@/lib/market-data/currency";
import { exchangeSuffixCandidates, figiCandidates, listingsMatchingInstrument, yahooSymbolForFigiListing } from "@/lib/market-data/exchanges";
import { hasTimeFor, type TimeBudget } from "@/lib/market-data/budget";
import { BACKFILL_LEAD_DAYS, createEcbLookup, loadEcbRows, writeFxRates, type EcbLookup } from "@/lib/market-data/fx";
import { RateLimitedAbort } from "@/lib/market-data/http";
import type { InstrumentFacts, PricedTrade } from "@/lib/market-data/facts";
import type { DailyBarsResult, FigiJob, FigiListing, MarketDataProviders } from "@/lib/market-data/providers/types";
import {
  YAHOO,
  fetchOutcome,
  processDailyBars,
  recordFetch,
  requestKey,
  TRANSACTION_OPTIONS,
  writeListingFetch,
  type OkBars,
  type ProcessedBars
} from "@/lib/market-data/store";

export type CandidateMethod = "ledger_symbol" | "exchange_suffix" | "openfigi_figi" | "openfigi_isin" | "manual";
export type CandidateOutcome =
  | "passed"
  | "unverified"
  | "not_found"
  | "error"
  | "no_bars_in_range"
  | "no_currency"
  | "price_check_failed";
export type CandidateRecord = { symbol: string; method: CandidateMethod; outcome: CandidateOutcome; detail: string | null };

/**
 * The cross-check's figures, from one user's trades: returned in the response of the request
 * that ran it and never stored. A shared link keeps only whether it passed
 * (`InstrumentMarketLink.priceCheckPassed`; docs/PRIVACY_MODEL.md "Three classes of data").
 */
export type PriceCheck = {
  anchors: number;
  withinBand: number;
  medianRatio: string | null;
  medianDeviation: string | null;
  maxDeviation: string | null;
  currencyPath: string;
  passed: boolean | null;
  skipped: { noClose: number; noFx: number };
};

export const CROSS_CHECK_MAX_MEDIAN_DEVIATION = D("0.05");
export const CROSS_CHECK_BAND = D("0.15");
export const CROSS_CHECK_MIN_IN_BAND = 0.7;
/** A trade on a day with no session close is compared with the previous close at most this old. */
export const CROSS_CHECK_CLOSE_CARRY_DAYS = 4;
export const RETRY_UNRESOLVED_DAYS = 7;
export const RETRY_AFTER_TRANSIENT_DAYS = 1;

/**
 * The day a link is retried: `days` after `now`, rounded up to the next UTC midnight. Stored as
 * a date (the link is shared, and a resolution runs in one user's request, so an exact time
 * could be matched with that user's import).
 */
export function retryDay(now: Date, days: number): Date {
  const at = now.getTime() + days * 86_400_000;
  return new Date(Math.ceil(at / 86_400_000) * 86_400_000);
}
/** Margin around the ledger date range when deciding whether a listing covers it. */
const LEDGER_RANGE_MARGIN_DAYS = 3;

/**
 * The candidate detail a shared link may store: fixed text, or what the provider said (its
 * error, the span of closes a listing has). Never the resolving user's trade dates, prices,
 * currencies, counts, or ratios; those stay in the full record the request returns.
 */
const SHARED_DETAIL: Partial<Record<CandidateOutcome, string>> = {
  passed: "price check passed",
  unverified: "no priced trades to check against",
  price_check_failed: "price check failed",
  no_currency: "provider gave no quote currency"
};

/** The record as a shared link stores it (see `SHARED_DETAIL`). */
export function sharedCandidateRecord(record: CandidateRecord, providerDetail: string | null = null): CandidateRecord {
  const fixed = SHARED_DETAIL[record.outcome];
  if (fixed !== undefined) return { ...record, detail: fixed };
  if (record.outcome === "no_bars_in_range") return { ...record, detail: providerDetail };
  return record;
}

function median(values: Decimal[]): Decimal {
  const sorted = [...values].sort((a, b) => a.comparedTo(b));
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : sorted[mid - 1].add(sorted[mid]).div(2);
}

/** A trade price in the listing's quote units, or null when the FX it needs is missing. */
export function convertTradePrice(
  price: Decimal,
  tradeCurrency: string,
  quoteCurrency: string,
  date: LocalDate,
  fx: EcbLookup | null | undefined
): { value: Decimal; path: string } | null {
  const from = normalizeQuoteCurrency(tradeCurrency) ?? tradeCurrency;
  const to = normalizeQuoteCurrency(quoteCurrency) ?? quoteCurrency;
  const fromMajor = majorCurrency(from);
  const toMajor = majorCurrency(to);
  const fromDivisor = minorDivisor(from);
  const toDivisor = minorDivisor(to);
  if (fromMajor === toMajor) {
    const value = price.div(fromDivisor).mul(toDivisor);
    const factor = toDivisor / fromDivisor;
    const path = from === to ? `${from}→${to}` : `${from}→${to} ${factor >= 1 ? `×${factor}` : `÷${1 / factor}`}`;
    return { value, path };
  }
  const rate = fx?.(fromMajor, toMajor, date) ?? null;
  if (!rate) return null;
  return { value: price.div(fromDivisor).mul(rate).mul(toDivisor), path: `${from}→${to} via ECB` };
}

function closeOnOrBefore(dates: LocalDate[], closes: Map<LocalDate, Decimal>, date: LocalDate): Decimal | null {
  const exact = closes.get(date);
  if (exact) return exact;
  let lo = 0;
  let hi = dates.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (dates[mid] <= date) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (found < 0 || daysBetween(dates[found], date) > CROSS_CHECK_CLOSE_CARRY_DAYS) return null;
  return closes.get(dates[found]) ?? null;
}

/**
 * Trade-price cross-check: each priced BUY/SELL against the un-adjusted session for its
 * exchange-local date. An anchor's deviation is its distance outside that session's low–high
 * range when the provider reports one (the exact form of the plan's intraday allowance), and
 * |price / close − 1| otherwise. Passes when the median deviation is ≤ 5% and at least 70% of
 * anchors deviate by ≤ 15%. `passed` is null with no anchors (RESOLVED_UNVERIFIED).
 */
export function crossCheckTrades(params: {
  trades: PricedTrade[];
  closes: Array<{ date: LocalDate; close: Decimal }>;
  /** Un-adjusted session lows and highs; optional. */
  ranges?: Array<{ date: LocalDate; low: Decimal; high: Decimal }>;
  quoteCurrency: string;
  timeZone: string;
  fx?: EcbLookup | null;
}): PriceCheck {
  const closeByDate = new Map(params.closes.map((row) => [row.date, row.close]));
  const rangeByDate = new Map((params.ranges ?? []).map((row) => [row.date, row]));
  const dates = [...closeByDate.keys()].sort();
  const ratios: Decimal[] = [];
  const deviations: Decimal[] = [];
  const paths = new Set<string>();
  const skipped = { noClose: 0, noFx: 0 };
  for (const trade of params.trades) {
    const date = toLocalDate(trade.tradeDate, params.timeZone);
    const close = closeOnOrBefore(dates, closeByDate, date);
    if (!close || close.lte(0)) {
      skipped.noClose += 1;
      continue;
    }
    const converted = convertTradePrice(D(trade.price), trade.currency, params.quoteCurrency, date, params.fx);
    if (!converted) {
      skipped.noFx += 1;
      continue;
    }
    paths.add(converted.path);
    const ratio = converted.value.div(close);
    ratios.push(ratio);
    const range = closeByDate.has(date) ? rangeByDate.get(date) : undefined;
    if (range && range.low.gt(0) && range.high.gte(range.low)) {
      const price = converted.value;
      deviations.push(price.lt(range.low) ? range.low.sub(price).div(range.low) : price.gt(range.high) ? price.sub(range.high).div(range.high) : D(0));
    } else {
      deviations.push(ratio.sub(1).abs());
    }
  }
  const currencyPath = [...paths].sort().join(", ") || `→${params.quoteCurrency}`;
  if (ratios.length === 0) {
    return { anchors: 0, withinBand: 0, medianRatio: null, medianDeviation: null, maxDeviation: null, currencyPath, passed: null, skipped };
  }
  const medianDeviation = median(deviations);
  const withinBand = deviations.filter((deviation) => deviation.lte(CROSS_CHECK_BAND)).length;
  const maxDeviation = deviations.reduce((max, value) => (value.gt(max) ? value : max), D(0));
  return {
    anchors: ratios.length,
    withinBand,
    medianRatio: median(ratios).toDecimalPlaces(6).toFixed(),
    medianDeviation: medianDeviation.toDecimalPlaces(6).toFixed(),
    maxDeviation: maxDeviation.toDecimalPlaces(6).toFixed(),
    currencyPath,
    passed: medianDeviation.lte(CROSS_CHECK_MAX_MEDIAN_DEVIATION) && withinBand / ratios.length >= CROSS_CHECK_MIN_IN_BAND,
    skipped
  };
}

export function describePriceCheck(check: PriceCheck): string {
  if (check.anchors === 0) {
    return `no trade anchors (${check.skipped.noClose} without a close, ${check.skipped.noFx} without FX)`;
  }
  return `${check.withinBand}/${check.anchors} anchors within 15%, median deviation ${check.medianDeviation}, max deviation ${check.maxDeviation}, median ratio to close ${check.medianRatio} (${check.currencyPath})`;
}

/** Ordered candidates for an instrument, skipping duplicates. */
export function candidateSymbols(
  instrument: InstrumentFacts["instrument"],
  figiListings: FigiListing[] | null | undefined
): Array<{ symbol: string; method: CandidateMethod }> {
  const out: Array<{ symbol: string; method: CandidateMethod }> = [];
  const push = (symbol: string | null | undefined, method: CandidateMethod) => {
    const trimmed = symbol?.trim();
    if (trimmed && !out.some((entry) => entry.symbol === trimmed)) out.push({ symbol: trimmed, method });
  };
  push(instrument.symbol, "ledger_symbol");
  for (const symbol of exchangeSuffixCandidates(instrument)) push(symbol, "exchange_suffix");
  if (figiListings && figiListings.length > 0) {
    if (instrument.figi) {
      for (const symbol of figiCandidates(figiListings, instrument)) push(symbol, "openfigi_figi");
    } else if (instrument.isin) {
      for (const symbol of figiCandidates(listingsMatchingInstrument(figiListings, instrument), instrument)) push(symbol, "openfigi_isin");
    }
  }
  return out;
}

/** The identifier OpenFIGI is asked about: the FIGI, or the ISIN when there is no FIGI. */
export function figiJobFor(instrument: InstrumentFacts["instrument"]): FigiJob | null {
  if (instrument.figi?.trim()) return { idType: "ID_BB_GLOBAL", idValue: instrument.figi.trim() };
  if (instrument.isin?.trim()) return { idType: "ID_ISIN", idValue: instrument.isin.trim() };
  return null;
}

export function figiHints(listings: FigiListing[] | null | undefined, instrument: InstrumentFacts["instrument"]): ProviderHints | null {
  if (!listings || listings.length === 0) return null;
  const preferredSymbol = figiCandidates(listings, instrument, 1)[0];
  const primary = listings.find((listing) => preferredSymbol !== undefined && yahooSymbolForFigiListing(listing) === preferredSymbol) ?? listings[0];
  return {
    figiSecurityType: primary.securityType,
    figiMarketSector: primary.marketSector,
    figiExchCode: primary.exchCode,
    figiName: primary.name
  };
}

/**
 * The window a candidate is fetched for: 30 days before the instrument's need (1 January of
 * the earliest trade year) to today, so an accepted listing's history already covers what the
 * refresh plans for it.
 */
export function candidateRange(facts: Pick<InstrumentFacts, "neededFrom">, now: Date): { from: LocalDate; to: LocalDate } {
  return { from: addDays(todayIn("UTC", facts.neededFrom), -BACKFILL_LEAD_DAYS), to: todayIn("UTC", now) };
}

type CachedFetch = { range: { from: LocalDate; to: LocalDate }; result: DailyBarsResult; fetchId: string | null };

export type ResolutionContext = {
  prisma: PrismaClient;
  providers: MarketDataProviders;
  now: Date;
  dryRun: boolean;
  cache: Map<string, CachedFetch>;
  fx: { rows: Array<{ date: LocalDate; quote: string; rate: Decimal }>; quotes: Set<string>; from: LocalDate | null; fetched: boolean };
  requests: { yahoo: number; openfigi: number; frankfurter: number };
};

export function createResolutionContext(p: { prisma: PrismaClient; providers: MarketDataProviders; now: Date; dryRun?: boolean }): ResolutionContext {
  return {
    prisma: p.prisma,
    providers: p.providers,
    now: p.now,
    dryRun: p.dryRun === true,
    cache: new Map(),
    fx: { rows: [], quotes: new Set(), from: null, fetched: false },
    requests: { yahoo: 0, openfigi: 0, frankfurter: 0 }
  };
}

async function fetchCandidate(ctx: ResolutionContext, symbol: string, range: { from: LocalDate; to: LocalDate }): Promise<CachedFetch> {
  const cached = ctx.cache.get(symbol);
  if (cached && cached.range.from <= range.from && cached.range.to >= range.to) return cached;
  const result = await ctx.providers.prices.fetchDaily(symbol, range);
  ctx.requests.yahoo += 1;
  let fetchId: string | null = null;
  if (!ctx.dryRun) {
    const existing = await ctx.prisma.marketSymbol.findUnique({ where: { provider_symbol: { provider: YAHOO, symbol } }, select: { id: true } });
    const raw = result.raw;
    const fetch = await recordFetch(ctx.prisma, {
      provider: "yahoo",
      marketSymbolId: existing?.id ?? null,
      requestKey: requestKey(symbol, range),
      raw,
      outcome: fetchOutcome(result, raw),
      report: { range, purpose: "resolution" },
      errorMessage: result.kind === "error" ? result.message.slice(0, 500) : null
    });
    fetchId = fetch.id;
  }
  const entry = { range, result, fetchId };
  ctx.cache.set(symbol, entry);
  return entry;
}

/** EUR-based rates for the cross-check, from the database or (when absent) one Frankfurter request. */
async function fxLookupFor(ctx: ResolutionContext, quotes: string[], from: LocalDate): Promise<EcbLookup> {
  const wanted = quotes.filter((quote) => quote !== "EUR");
  const covered = wanted.every((quote) => ctx.fx.quotes.has(quote)) && ctx.fx.from !== null && ctx.fx.from <= from;
  if (!covered) {
    const allQuotes = [...new Set([...ctx.fx.quotes, ...wanted])].sort();
    const start = ctx.fx.from && ctx.fx.from < from ? ctx.fx.from : from;
    let rows = await loadEcbRows(ctx.prisma, allQuotes, start);
    const lacking = allQuotes.filter((quote) => !rows.some((row) => row.quote === quote && row.date <= addDays(start, 7)));
    if (lacking.length > 0 && !ctx.fx.fetched) {
      ctx.fx.fetched = true;
      const range = { from: addDays(start, -7), to: todayIn("UTC", ctx.now) };
      const result = await ctx.providers.fx.fetchRange(range, allQuotes);
      ctx.requests.frankfurter += 1;
      if (result.kind === "ok") {
        if (!ctx.dryRun) {
          await ctx.prisma.$transaction(async (tx) => {
            const fetch = await recordFetch(tx, {
              provider: "frankfurter",
              requestKey: `EUR->${allQuotes.join(",")} ${range.from}..${range.to}`,
              raw: result.raw,
              outcome: MarketDataFetchOutcome.OK,
              report: { range, missingQuotes: result.missingQuotes ?? [], purpose: "resolution" }
            });
            const written = await writeFxRates(tx, result.rates, fetch.id, ctx.now);
            await tx.marketDataFetch.update({ where: { id: fetch.id }, data: { rowsWritten: written.inserted + written.changed } });
          }, TRANSACTION_OPTIONS);
          rows = await loadEcbRows(ctx.prisma, allQuotes, start);
        } else {
          rows = [...rows, ...result.rates.map((row) => ({ date: row.date, quote: row.quote, rate: D(row.rate) }))];
        }
      } else if (!ctx.dryRun) {
        await recordFetch(ctx.prisma, {
          provider: "frankfurter",
          requestKey: `EUR->${allQuotes.join(",")} ${range.from}..${range.to}`,
          raw: result.raw,
          outcome: fetchOutcome({ kind: "error", rateLimited: result.rateLimited }, result.raw),
          errorMessage: result.message.slice(0, 500)
        });
      }
    }
    ctx.fx = { ...ctx.fx, rows, quotes: new Set(allQuotes), from: start };
  }
  return createEcbLookup(ctx.fx.rows);
}

export type CandidateEvaluation =
  | {
      accepted: true;
      status: "RESOLVED" | "RESOLVED_UNVERIFIED";
      record: CandidateRecord;
      /** The record a shared link stores (`sharedCandidateRecord`). */
      sharedRecord: CandidateRecord;
      result: OkBars;
      processed: ProcessedBars;
      range: { from: LocalDate; to: LocalDate };
      fetchId: string | null;
      quoteCurrency: string;
      currencyInferred: boolean;
      priceCheck: PriceCheck;
    }
  | {
      accepted: false;
      record: CandidateRecord;
      sharedRecord: CandidateRecord;
      failure: "not_found" | "transient" | "error" | "data" | "price_check";
      priceCheck: PriceCheck | null;
      /** Present when the listing fetched (a currency or cross-check failure). */
      fetched?: { result: OkBars; processed: ProcessedBars; range: { from: LocalDate; to: LocalDate }; fetchId: string | null; quoteCurrency: string | null; currencyInferred: boolean };
    };

/** Fetches and validates one candidate listing for an instrument. Throws RateLimitedAbort on 429. */
export async function evaluateCandidate(
  ctx: ResolutionContext,
  facts: InstrumentFacts,
  symbol: string,
  method: CandidateMethod
): Promise<CandidateEvaluation> {
  const range = candidateRange(facts, ctx.now);
  const { result, fetchId, range: fetchedRange } = await fetchCandidate(ctx, symbol, range);
  if (result.kind === "error" && result.rateLimited) throw new RateLimitedAbort("yahoo");
  if (result.kind === "not_found") {
    const record: CandidateRecord = { symbol, method, outcome: "not_found", detail: "provider has no data for this symbol" };
    return { accepted: false, failure: "not_found", priceCheck: null, record, sharedRecord: record };
  }
  if (result.kind === "error") {
    const record: CandidateRecord = { symbol, method, outcome: "error", detail: result.message.slice(0, 300) };
    return { accepted: false, failure: result.retryable ? "transient" : "error", priceCheck: null, record, sharedRecord: record };
  }

  const processed = processDailyBars(result);
  const today = todayIn("UTC", ctx.now);
  const ledgerFrom = addDays(todayIn("UTC", facts.firstTransaction), -LEDGER_RANGE_MARGIN_DAYS);
  const ledgerTo = facts.held ? today : addDays(todayIn("UTC", facts.lastTransaction), LEDGER_RANGE_MARGIN_DAYS);
  const inRange = processed.closes.filter((row) => row.date >= ledgerFrom && row.date <= ledgerTo);
  const currency = resolveQuoteCurrency(result.meta.currencyRaw, facts.trades.map((trade) => trade.currency));
  const fetched = {
    result,
    processed,
    range: fetchedRange,
    fetchId,
    quoteCurrency: currency.ok ? currency.currency : null,
    currencyInferred: currency.ok ? currency.inferred : false
  };
  if (inRange.length === 0) {
    const span = processed.closes.length ? `listing has closes ${processed.closes[0].date}..${processed.closes[processed.closes.length - 1].date}` : "listing returned no closes";
    const record: CandidateRecord = { symbol, method, outcome: "no_bars_in_range", detail: `${span}; ledger activity ${ledgerFrom}..${ledgerTo}` };
    return { accepted: false, failure: "data", priceCheck: null, fetched, record, sharedRecord: sharedCandidateRecord(record, span) };
  }
  if (!currency.ok) {
    const detail = currency.reason === "mixed_trade_currencies" ? `provider currency null; ledger trades mix ${currency.currencies.join(", ")}` : "provider currency null and no priced trades to infer it from";
    const record: CandidateRecord = { symbol, method, outcome: "no_currency", detail };
    return { accepted: false, failure: "data", priceCheck: null, fetched, record, sharedRecord: sharedCandidateRecord(record) };
  }

  const quoteMajor = majorCurrency(currency.currency);
  const foreign = [...new Set(facts.trades.map((trade) => majorCurrency(normalizeQuoteCurrency(trade.currency) ?? trade.currency)))].filter(
    (code) => code !== quoteMajor
  );
  // Rates from the instrument's need (1 January of the first trade year), less the price
  // fetch's lead, never from a trade's own date: the request and its audit are shared.
  const fx = foreign.length > 0 && facts.trades.length > 0
    ? await fxLookupFor(ctx, [...foreign, quoteMajor], range.from)
    : null;
  const priceCheck = crossCheckTrades({
    trades: facts.trades,
    closes: processed.closes,
    ranges: processed.ranges,
    quoteCurrency: currency.currency,
    timeZone: result.meta.exchangeTimezone ?? "UTC",
    fx
  });
  const currencyNote = currency.inferred ? `; currency ${currency.currency} inferred from ledger trades` : "";
  if (priceCheck.anchors === 0) {
    const record: CandidateRecord = { symbol, method, outcome: "unverified", detail: `${describePriceCheck(priceCheck)}${currencyNote}` };
    return {
      accepted: true,
      status: "RESOLVED_UNVERIFIED",
      record,
      sharedRecord: sharedCandidateRecord(record),
      result,
      processed,
      range: fetchedRange,
      fetchId,
      quoteCurrency: currency.currency,
      currencyInferred: currency.inferred,
      priceCheck
    };
  }
  if (priceCheck.passed) {
    const record: CandidateRecord = { symbol, method, outcome: "passed", detail: `${describePriceCheck(priceCheck)}${currencyNote}` };
    return {
      accepted: true,
      status: "RESOLVED",
      record,
      sharedRecord: sharedCandidateRecord(record),
      result,
      processed,
      range: fetchedRange,
      fetchId,
      quoteCurrency: currency.currency,
      currencyInferred: currency.inferred,
      priceCheck
    };
  }
  const record: CandidateRecord = { symbol, method, outcome: "price_check_failed", detail: `${describePriceCheck(priceCheck)}${currencyNote}` };
  return { accepted: false, failure: "price_check", priceCheck, fetched, record, sharedRecord: sharedCandidateRecord(record) };
}

/**
 * Stores an accepted listing for an instrument: the listing row, its closes and splits from the
 * candidate's fetch (recorded as a full-history fetch), and nothing else. Returns the listing
 * id and whether its stored data changed. Call inside a transaction.
 */
export async function storeAcceptedListing(
  tx: Prisma.TransactionClient,
  params: {
    symbol: string;
    result: OkBars;
    processed: ProcessedBars;
    range: { from: LocalDate; to: LocalDate };
    fetchId: string | null;
    quoteCurrency: string;
    currencyInferred: boolean;
    now: Date;
  }
): Promise<{ marketSymbolId: string; listingChanged: boolean }> {
  const symbol = params.result.symbol || params.symbol;
  const listing = await tx.marketSymbol.upsert({
    where: { provider_symbol: { provider: YAHOO, symbol } },
    update: {},
    create: { provider: YAHOO, symbol }
  });
  let fetchId = params.fetchId;
  if (!fetchId) {
    const fetch = await recordFetch(tx, {
      provider: "yahoo",
      marketSymbolId: listing.id,
      requestKey: requestKey(symbol, params.range),
      raw: params.result.raw,
      outcome: MarketDataFetchOutcome.OK,
      isFullHistory: true,
      report: { range: params.range }
    });
    fetchId = fetch.id;
  }
  const written = await writeListingFetch(tx, {
    listing,
    result: params.result,
    processed: params.processed,
    range: params.range,
    fetchId,
    now: params.now,
    isFullHistory: true,
    inferredCurrency: params.currencyInferred ? params.quoteCurrency : null
  });
  await tx.marketDataFetch.update({
    where: { id: fetchId },
    data: {
      marketSymbolId: listing.id,
      isFullHistory: true,
      rowsWritten: { increment: written.inserted + written.changed + written.splitsInserted + written.splitsChanged },
      report: {
        range: params.range,
        purpose: "resolution",
        bars: params.processed.closes.length,
        droppedGlitches: params.processed.dropped,
        skipped: params.result.skipped ?? null,
        splits: params.processed.splits.length,
        inserted: written.inserted,
        changed: written.changed,
        splitsMissingFromProvider: written.splitsMissingFromProvider,
        currencyChange: written.currencyChange
      } as Prisma.InputJsonValue
    }
  });
  return { marketSymbolId: listing.id, listingChanged: written.listingChanged };
}

export type LinkResolutionResult = {
  instrumentId: string;
  name: string;
  ledgerSymbol: string | null;
  exchange: string | null;
  held: boolean;
  previousStatus: MarketLinkStatus | null;
  status: MarketLinkStatus;
  method: CandidateMethod | null;
  symbol: string | null;
  quoteCurrency: string | null;
  currencyInferred: boolean;
  /** Every attempt with its full detail (this request's response only; the link stores less). */
  candidates: CandidateRecord[];
  /** The cross-check's figures (this request's response only; the link stores pass or fail). */
  priceCheck: PriceCheck | null;
  providerHints: ProviderHints;
  /** False when the existing link was kept (a transient failure while re-checking a good link). */
  written: boolean;
};

export type LinkResolutionReport = {
  considered: number;
  resolved: number;
  unverified: number;
  unresolved: number;
  priceCheckFailed: number;
  rateLimited: boolean;
  requests: { yahoo: number; openfigi: number; frankfurter: number };
  figiUnavailable: string | null;
  results: LinkResolutionResult[];
  changedInstrumentIds: string[];
  changedMarketSymbolIds: string[];
  /** A time budget ran out; `deferred` due instruments were left for the next run. */
  budgetExhausted: boolean;
  deferred: number;
};

const USABLE: MarketLinkStatus[] = [MarketLinkStatus.RESOLVED, MarketLinkStatus.RESOLVED_UNVERIFIED, MarketLinkStatus.MANUAL];

/**
 * Resolves links for the instruments in `facts` (one user's ledger, loaded in that user's
 * request) that have none, plus their UNRESOLVED and PRICE_CHECK_FAILED links due for the
 * weekly retry. `instrumentIds` or `all` also re-check RESOLVED links. MANUAL and
 * NO_MARKET_DATA links are never touched. `dryRun` fetches but writes nothing. Candidates are
 * cross-checked against that user's trades only, and a written link's need (`neededFrom`) is
 * lowered to cover that user's first trade year. The shared link stores the outcome only (its
 * status, method, listing, provider hints, whether the cross-check passed, and candidate
 * details without the user's figures); the full figures are in the returned report.
 */
export async function resolveInstrumentLinks(p: {
  prisma: PrismaClient;
  providers: MarketDataProviders;
  now: Date;
  dryRun?: boolean;
  instrumentIds?: string[];
  all?: boolean;
  /** The requesting user's instrument facts (`src/lib/ledger/instrument-facts.ts`). */
  facts: Map<string, InstrumentFacts>;
  /**
   * Stops before the next instrument once the budget runs out (see `budget.ts`). With a
   * budget, instruments never checked before go first, so a new import is priced first.
   */
  budget?: TimeBudget;
}): Promise<LinkResolutionReport> {
  const { prisma, now } = p;
  const ctx = createResolutionContext(p);
  const report: LinkResolutionReport = {
    considered: 0,
    resolved: 0,
    unverified: 0,
    unresolved: 0,
    priceCheckFailed: 0,
    rateLimited: false,
    requests: ctx.requests,
    figiUnavailable: null,
    results: [],
    changedInstrumentIds: [],
    changedMarketSymbolIds: [],
    budgetExhausted: false,
    deferred: 0
  };

  const wanted = p.instrumentIds ? new Set(p.instrumentIds) : null;
  const links = new Map(
    (await prisma.instrumentMarketLink.findMany({ where: { instrumentId: { in: [...p.facts.keys()].filter((id) => !wanted || wanted.has(id)) } } })).map((link) => [link.instrumentId, link])
  );
  // Each instrument's need covers this user's first trade year and any earlier one recorded.
  const facts = new Map<string, InstrumentFacts>();
  for (const [id, entry] of p.facts) {
    if (wanted && !wanted.has(id)) continue;
    const recorded = links.get(id)?.neededFrom ?? null;
    facts.set(id, recorded && recorded < entry.neededFrom ? { ...entry, neededFrom: recorded } : entry);
  }
  const explicit = p.all === true || (p.instrumentIds?.length ?? 0) > 0;
  const due = [...facts.values()]
    .filter((entry) => {
      const link = links.get(entry.instrument.id);
      if (!link) return true;
      if (link.status === MarketLinkStatus.MANUAL || link.status === MarketLinkStatus.NO_MARKET_DATA) return false;
      if (explicit) return true;
      if (link.status === MarketLinkStatus.UNRESOLVED || link.status === MarketLinkStatus.PRICE_CHECK_FAILED) {
        return !link.nextAttemptAt || link.nextAttemptAt <= now;
      }
      return false;
    })
    .sort((a, b) => a.firstTransaction.getTime() - b.firstTransaction.getTime() || a.instrument.id.localeCompare(b.instrument.id));
  if (p.budget) due.sort((a, b) => Number(links.has(a.instrument.id)) - Number(links.has(b.instrument.id)));
  report.considered = due.length;
  if (due.length === 0) return report;
  if (!hasTimeFor(p.budget)) {
    report.budgetExhausted = true;
    report.deferred = due.length;
    return report;
  }

  // One batched OpenFIGI pass for every due instrument: candidates 3 and 4, and the hints
  // classification reads (TECH_PLAN 2.4: stored whatever the outcome).
  const figiByInstrument = new Map<string, FigiListing[] | null>();
  const jobs = due.map((entry) => ({ entry, job: figiJobFor(entry.instrument) })).filter((item) => item.job !== null);
  if (jobs.length > 0) {
    const mapped = await p.providers.ids.map(jobs.map((item) => item.job!));
    ctx.requests.openfigi += mapped.raw.length;
    jobs.forEach((item, index) => figiByInstrument.set(item.entry.instrument.id, mapped.results[index] ?? null));
    if (mapped.error) report.figiUnavailable = mapped.error;
    if (!ctx.dryRun) {
      for (const raw of mapped.raw) {
        const ok = raw.status !== null && raw.status >= 200 && raw.status < 300;
        await recordFetch(prisma, {
          provider: "openfigi",
          requestKey: `openfigi mapping x${jobs.length}`,
          raw,
          outcome: ok ? MarketDataFetchOutcome.OK : fetchOutcome({ kind: "error", rateLimited: raw.status === 429 }, raw)
        });
      }
    }
  }

  for (const [index, entry] of due.entries()) {
    if (!hasTimeFor(p.budget)) {
      report.budgetExhausted = true;
      report.deferred = due.length - index;
      break;
    }
    const instrument = entry.instrument;
    const link = links.get(instrument.id) ?? null;
    const figiListings = figiByInstrument.get(instrument.id);
    const candidates = candidateSymbols(instrument, figiListings);
    const records: CandidateRecord[] = [];
    const sharedRecords: CandidateRecord[] = [];
    let accepted: Extract<CandidateEvaluation, { accepted: true }> | null = null;
    let firstFailedCheck: PriceCheck | null = null;
    let sawTransient = false;
    let yahooInstrumentType: string | null = null;
    try {
      for (const candidate of candidates) {
        const evaluation = await evaluateCandidate(ctx, entry, candidate.symbol, candidate.method);
        records.push(evaluation.record);
        sharedRecords.push(evaluation.sharedRecord);
        if (evaluation.accepted) {
          accepted = evaluation;
          yahooInstrumentType = evaluation.result.meta.instrumentType;
          break;
        }
        if (evaluation.failure === "price_check" && !firstFailedCheck) firstFailedCheck = evaluation.priceCheck;
        if (evaluation.failure === "transient") sawTransient = true;
      }
    } catch (error) {
      if (error instanceof RateLimitedAbort) {
        report.rateLimited = true;
        break;
      }
      throw error;
    }

    const previousHints = (link?.providerHints ?? {}) as ProviderHints;
    const hints: ProviderHints = {
      ...previousHints,
      ...(figiHints(figiListings, instrument) ?? {}),
      ...(yahooInstrumentType ? { yahooInstrumentType } : {})
    };
    const status: MarketLinkStatus = accepted
      ? accepted.status === "RESOLVED"
        ? MarketLinkStatus.RESOLVED
        : MarketLinkStatus.RESOLVED_UNVERIFIED
      : firstFailedCheck
        ? MarketLinkStatus.PRICE_CHECK_FAILED
        : MarketLinkStatus.UNRESOLVED;
    const keepExisting = !accepted && sawTransient && link !== null && USABLE.includes(link.status);
    const result: LinkResolutionResult = {
      instrumentId: instrument.id,
      name: instrument.name,
      ledgerSymbol: instrument.symbol,
      exchange: instrument.exchange,
      held: entry.held,
      previousStatus: link?.status ?? null,
      status: keepExisting ? link!.status : status,
      method: accepted ? accepted.record.method : null,
      symbol: accepted ? accepted.result.symbol || accepted.record.symbol : null,
      quoteCurrency: accepted?.quoteCurrency ?? null,
      currencyInferred: accepted?.currencyInferred ?? false,
      candidates: records,
      priceCheck: accepted?.priceCheck ?? firstFailedCheck,
      providerHints: hints,
      written: false
    };
    if (accepted?.status === "RESOLVED") report.resolved += 1;
    else if (accepted) report.unverified += 1;
    else if (status === MarketLinkStatus.PRICE_CHECK_FAILED) report.priceCheckFailed += 1;
    else report.unresolved += 1;

    if (!ctx.dryRun && !keepExisting) {
      const retryDays = sawTransient && !firstFailedCheck ? RETRY_AFTER_TRANSIENT_DAYS : RETRY_UNRESOLVED_DAYS;
      let marketSymbolId: string | null = null;
      await prisma.$transaction(async (tx) => {
        if (accepted) {
          const stored = await storeAcceptedListing(tx, {
            symbol: accepted.record.symbol,
            result: accepted.result,
            processed: accepted.processed,
            range: accepted.range,
            fetchId: accepted.fetchId,
            quoteCurrency: accepted.quoteCurrency,
            currencyInferred: accepted.currencyInferred,
            now
          });
          marketSymbolId = stored.marketSymbolId;
          if (stored.listingChanged) report.changedMarketSymbolIds.push(stored.marketSymbolId);
        }
        const data = {
          marketSymbolId,
          status,
          method: accepted ? accepted.record.method : null,
          candidates: sharedRecords as unknown as Prisma.InputJsonValue,
          priceCheckPassed: result.priceCheck?.passed ?? null,
          providerHints: hints as Prisma.InputJsonValue,
          checkedAt: now,
          nextAttemptAt: accepted ? null : retryDay(now, retryDays),
          neededFrom: entry.neededFrom
        };
        await tx.instrumentMarketLink.upsert({
          where: { instrumentId: instrument.id },
          update: data,
          create: { instrumentId: instrument.id, ...data }
        });
      }, TRANSACTION_OPTIONS);
      result.written = true;
      if (!link || link.status !== status || link.marketSymbolId !== marketSymbolId) {
        report.changedInstrumentIds.push(instrument.id);
      }
    }
    report.results.push(result);
  }
  report.changedMarketSymbolIds = [...new Set(report.changedMarketSymbolIds)];
  report.changedInstrumentIds = [...new Set(report.changedInstrumentIds)];
  return report;
}
