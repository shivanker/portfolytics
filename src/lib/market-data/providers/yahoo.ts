/**
 * Yahoo Finance chart adapter (TECH_PLAN 2.2). Daily split-adjusted closes and split events
 * for one listing. No cookies, crumb, or auth; the request carries the ticker, two unix
 * timestamps, fixed flags, and a desktop browser User-Agent (Yahoo answers 429 otherwise).
 *
 * `searchIsin` asks Yahoo's search for the listings it files under an ISIN (an unlisted fund's
 * only route to a price). That request carries the ISIN, fixed flags, and the same headers;
 * nothing that is not a well-formed ISIN is sent. It follows no redirect (a 3xx is a failed
 * search), reads at most `SEARCH_MAX_BODY_BYTES` of the answer, and considers only its first
 * `SEARCH_QUOTES_COUNT` entries.
 *
 * `fetchRecentSessions` (WP30) asks the spark endpoint for the last five sessions of up to
 * `SPARK_MAX_SYMBOLS` listings in one request (and, for WP31's live rates, euro currency pairs). Each entry of its answer is a chart result without
 * split events, read by exactly the chart's rules (`interpretChartResult`): the request carries
 * the symbols, a fixed range, and the same headers; at most `SPARK_MAX_BODY_BYTES` are read.
 *
 * Every string either answer gives that can be stored (shared tables are plaintext) is checked
 * for its shape first: a search symbol must be a ticker and its quote type one of a fixed set;
 * a chart's symbol, currency, exchange code, and instrument type are dropped when they are not
 * of their shape.
 */
import { parse as parseLossless } from "lossless-json";
import { addDays, isLocalDate, toDbDate, toLocalDate } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import { D, type Decimal } from "@/lib/decimal";
import { httpExchange, type Clock, type HttpPolicy, type RateLimiter, DEFAULT_HTTP_POLICY } from "@/lib/market-data/http";
import { fitsMarketNumeric, MARKET_NUMERIC_LIMIT } from "@/lib/market-data/numeric";
import { isIsin, isTickerSymbol } from "@/lib/ledger/identifiers";
import type {
  DailyBar,
  DailyBarsMeta,
  DailyBarsResult,
  DailyPriceProvider,
  IsinMatch,
  IsinSearchResult,
  ProviderQuote,
  ProviderSplit,
  RawExchange,
  RecentSessions,
  RecentSessionsResult
} from "@/lib/market-data/providers/types";

/** A bar for the exchange's current session is kept only this long after the session ends. */
export const SESSION_SETTLE_MS = 20 * 60 * 1_000;
/**
 * The zone in which every calendar date ends last (UTC-12; IANA names it with the sign reversed).
 * A date that has ended here, plus the settle time, has ended and settled everywhere.
 */
export const LATEST_ZONE = "Etc/GMT+12";

/**
 * The first date whose bar may still be an unfinished session, for an answer that names no regular
 * session end: the exchange's local date `SESSION_SETTLE_MS` ago, or with no usable exchange zone,
 * that date in `LATEST_ZONE`. A bar on or after it is not kept (`interpretChartResult`), nor one
 * whose own instant is less than `MAX_SESSION_MS` plus the settle time old.
 */
/** No session is longer than a day: a bar this long (plus the settle time) after its instant is finished. */
export const MAX_SESSION_MS = 24 * 60 * 60 * 1_000;

/** The first instant a provider time may name: 0001-01-01T00:00:00Z (epoch ms). */
export const FIRST_PROVIDER_INSTANT_MS = -62_135_596_800_000;
/** The first instant past what a provider time may name: 10000-01-01T00:00:00Z (epoch ms). */
export const END_PROVIDER_INSTANT_MS = 253_402_300_800_000;

/**
 * A provider's time (epoch ms) as a usable instant, or null. A finite number is not enough: one
 * outside JavaScript's date range (1e20 seconds) makes an invalid Date, whose comparisons are all
 * false and whose formatting throws, and one past year 9999 formats as an extended year the
 * database does not read. Years 1 to 9999 only.
 */
export function providerInstant(ms: number): Date | null {
  if (!Number.isFinite(ms) || ms < FIRST_PROVIDER_INSTANT_MS || ms >= END_PROVIDER_INSTANT_MS) return null;
  return new Date(ms);
}

/** Whether a Date is one `providerInstant` would give (a usable instant). */
export function isProviderInstant(date: Date | null | undefined): date is Date {
  return date instanceof Date && providerInstant(date.getTime()) !== null;
}

/**
 * The start of the regular trading period an answer names (epoch ms): its stated start when that is
 * a usable instant no later than its end, else `MAX_SESSION_MS` before the end. The parser holds back every
 * bar from this instant until the period has ended and settled, and names that session by this
 * instant's local date; a live quote is for this session too (WP31).
 */
export function regularPeriodStart(startText: string | null, regularSessionEnd: Date): number {
  const statedStart = startText === null ? null : providerInstant(Number(startText) * 1_000);
  return statedStart !== null && statedStart.getTime() <= regularSessionEnd.getTime() ? statedStart.getTime() : regularSessionEnd.getTime() - MAX_SESSION_MS;
}

export function firstUnsettledDate(exchangeTimezone: string | null, now: Date): LocalDate {
  return toLocalDate(new Date(now.getTime() - SESSION_SETTLE_MS), exchangeTimezone ?? LATEST_ZONE);
}

export type YahooProviderOptions = {
  baseUrl: string;
  userAgent: string;
  fetchImpl: typeof fetch;
  limiter: RateLimiter;
  policy?: HttpPolicy;
  clock?: Clock;
  /** Wall clock for the current-session rule; defaults to the clock's now. */
  now?: () => Date;
};

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** lossless-json is called with a number parser that keeps the literal text. */
function asNumberText(value: unknown): string | null {
  return typeof value === "string" && /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(value) ? value : null;
}

function chartError(body: string | null): { code: string | null; description: string | null } | null {
  if (!body) return null;
  try {
    const parsed = asObject(JSON.parse(body));
    const error = asObject(asObject(parsed?.chart)?.error);
    if (!error) return null;
    return { code: asString(error.code), description: asString(error.description) };
  } catch {
    return null;
  }
}

function unixToLocalDate(text: string | null, timeZone: string): LocalDate | null {
  if (text === null) return null;
  const instant = providerInstant(Number(text) * 1_000);
  return instant ? toLocalDate(instant, timeZone) : null;
}

function validTimeZone(zone: string | null): string | null {
  if (!zone) return null;
  try {
    toLocalDate(new Date(0), zone);
    return zone;
  } catch {
    return null;
  }
}

/** A currency code as a chart reports it ("USD", "GBp"). */
const CURRENCY_SHAPE = /^[A-Za-z]{3}$/;
/** A chart's exchange code ("NMS", "LSE", "PAR"). */
const EXCHANGE_NAME_SHAPE = /^[A-Za-z0-9][A-Za-z0-9 .-]{0,31}$/;
/** A chart's instrument type ("EQUITY", "ETF", "MUTUALFUND"). */
const INSTRUMENT_TYPE_SHAPE = /^[A-Z][A-Z_]{0,31}$/;

/** The value when it has the shape, else null: provider text that is stored must look like what it claims to be. */
function shaped(value: string | null, shape: RegExp): string | null {
  return value !== null && shape.test(value) ? value : null;
}

/** Yahoo's closes are float32 values printed as float64; 7 significant digits recover the quote. */
export const FLOAT32_SIGNIFICANT_DIGITS = 7;

/**
 * Strips float32 noise from a close literal: 120.99800109863281 → 120.998. Rounds to 7
 * significant digits, and never keeps more than `max(priceHint + 4, 6)` decimal places.
 */
export function cleanClose(close: Decimal, places: number): string {
  return close.toSignificantDigits(FLOAT32_SIGNIFICANT_DIGITS).toDecimalPlaces(places).toFixed();
}

/** Whether a close, cleaned as it is kept, stays inside its column's range (`MARKET_NUMERIC_LIMIT`). */
function storableClose(close: Decimal, places: number): boolean {
  return D(cleanClose(close, places)).lt(MARKET_NUMERIC_LIMIT);
}

/**
 * Parses a 2xx chart body. Exported for tests; `now` decides whether the current session's
 * bar has settled.
 */
export function parseYahooChart(
  body: string,
  requestedSymbol: string,
  range: { from: LocalDate; to: LocalDate },
  now: Date,
  raw: RawExchange
): DailyBarsResult {
  let parsed: unknown;
  try {
    parsed = parseLossless(body, undefined, (value: string) => value);
  } catch (error) {
    return { kind: "error", retryable: false, rateLimited: false, message: `Malformed JSON: ${(error as Error).message}`, raw };
  }
  const chart = asObject(asObject(parsed)?.chart);
  const error = asObject(chart?.error);
  if (error && asString(error.code) === "Not Found") return { kind: "not_found", raw };
  const results = chart?.result;
  const result = Array.isArray(results) ? asObject(results[0]) : null;
  const meta = asObject(result?.meta);
  if (!result || !meta) {
    const detail = error ? `${asString(error.code) ?? "error"}: ${asString(error.description) ?? ""}` : "no chart result";
    return { kind: "error", retryable: false, rateLimited: false, message: `Unexpected chart body (${detail})`, raw };
  }
  return interpretChartResult(result, meta, requestedSymbol, range, now, raw).result;
}

type InterpretedChart = {
  result: DailyBarsResult;
  /** Dates in range whose close is null or not positive, and that were not filled from the quote. */
  nullCloseDates: LocalDate[];
  /** The current trading period's session while it has not ended and settled. */
  openSession: LocalDate | null;
  timeZone: string;
};

/**
 * Reads one chart result (`chart.result[0]`, or one entry of a spark answer's `response`): its
 * metadata, the bars of the requested range with the current-session rule, and its split events.
 */
function interpretChartResult(
  result: Json,
  meta: Json,
  requestedSymbol: string,
  range: { from: LocalDate; to: LocalDate },
  now: Date,
  raw: RawExchange
): InterpretedChart {
  const reportedZone = asString(meta.exchangeTimezoneName);
  const timeZone = validTimeZone(reportedZone) ?? "UTC";
  const priceHint = Number(asNumberText(meta.priceHint) ?? "2");
  const places = Math.max((Number.isInteger(priceHint) ? priceHint : 2) + 4, 6);
  const regular = asObject(asObject(meta.currentTradingPeriod)?.regular);
  const endText = asNumberText(regular?.end);
  // An end that is not a usable instant is no end: the session is then established by the bars' own instants.
  const regularSessionEnd = endText === null ? null : providerInstant(Number(endText) * 1_000);
  const startText = asNumberText(regular?.start);

  const parsedMeta: DailyBarsMeta = {
    currencyRaw: shaped(asString(meta.currency), CURRENCY_SHAPE),
    exchangeName: shaped(asString(meta.exchangeName), EXCHANGE_NAME_SHAPE),
    exchangeTimezone: validTimeZone(reportedZone),
    instrumentType: shaped(asString(meta.instrumentType), INSTRUMENT_TYPE_SHAPE),
    firstTradeDate: unixToLocalDate(asNumberText(meta.firstTradeDate), timeZone),
    regularSessionEnd
  };

  const timestamps = Array.isArray(result.timestamp) ? result.timestamp : [];
  const quote = Array.isArray(asObject(result.indicators)?.quote) ? asObject((asObject(result.indicators)!.quote as unknown[])[0]) : null;
  const closes = Array.isArray(quote?.close) ? (quote!.close as unknown[]) : [];
  const lows = Array.isArray(quote?.low) && (quote!.low as unknown[]).length === closes.length ? (quote!.low as unknown[]) : null;
  const highs = Array.isArray(quote?.high) && (quote!.high as unknown[]).length === closes.length ? (quote!.high as unknown[]) : null;
  if (timestamps.length > 0 && closes.length !== timestamps.length) {
    return {
      result: { kind: "error", retryable: false, rateLimited: false, message: "Chart close and timestamp arrays differ in length", raw },
      nullCloseDates: [],
      openSession: null,
      timeZone
    };
  }

  const nullCloseDates = new Set<LocalDate>();
  const noteNull = (date: LocalDate | null) => {
    if (date && date >= range.from && date <= range.to) nullCloseDates.add(date);
  };
  let nullCloses = 0;
  let outsideRange = 0;
  const byDate = new Map<LocalDate, DailyBar>();
  /** Each kept bar's own instant (epoch ms), which says which session it belongs to. */
  const instantOf = new Map<LocalDate, number>();
  // The newest bar when its close is null: Yahoo publishes a session's close some hours late.
  let pendingClose: { date: LocalDate; index: number } | null = null;
  timestamps.forEach((stamp, index) => {
    const closeText = asNumberText(closes[index]);
    if (closeText === null) {
      nullCloses += 1;
      noteNull(unixToLocalDate(asNumberText(stamp), timeZone));
      const nullDate = index === timestamps.length - 1 ? unixToLocalDate(asNumberText(stamp), timeZone) : null;
      if (nullDate) pendingClose = { date: nullDate, index };
      return;
    }
    const date = unixToLocalDate(asNumberText(stamp), timeZone);
    if (!date) return;
    if (date < range.from || date > range.to) {
      outsideRange += 1;
      return;
    }
    const close = D(closeText);
    // A close too large for its column (`numeric(24,10)`, `numeric.ts`) is malformed like one that
    // is not positive: never stored, and its date counts as a missing close.
    if (!close.isFinite() || close.lte(0) || !storableClose(close, places)) {
      nullCloses += 1;
      noteNull(date);
      return;
    }
    // A repeated date (the live bar after the session bar) keeps the last value.
    const bar: DailyBar = { date, adjustedClose: cleanClose(close, places) };
    const lowText = lows ? asNumberText(lows[index]) : null;
    const highText = highs ? asNumberText(highs[index]) : null;
    if (lowText !== null && highText !== null && D(lowText).gt(0) && D(highText).gte(D(lowText))) {
      bar.adjustedLow = cleanClose(D(lowText), places);
      bar.adjustedHigh = cleanClose(D(highText), places);
    }
    byDate.set(date, bar);
    instantOf.set(date, Number(asNumberText(stamp)) * 1_000);
  });

  // A bar is kept only for a session established as finished and settled, for every caller (the
  // cron's fetches, resolution, the listing routes, and the top-up), decided by the bar's own
  // instant, never by its date alone (a session can start on one local date and end on the next):
  // - with a regular trading period in the answer, until `SESSION_SETTLE_MS` after the period's end
  //   a bar is kept only when its instant is before the period's start (an earlier session); the
  //   period's session is named `openSession` by its start's local date. A period without a start
  //   is taken to start `MAX_SESSION_MS` before its end;
  // - with none, a bar is kept only when its date is before `firstUnsettledDate` (the exchange's
  //   local date `SESSION_SETTLE_MS` ago, or, with no usable exchange zone either, bars then dated
  //   in UTC, that date in UTC-12, where every date ends last) and its instant is at least
  //   `MAX_SESSION_MS` plus `SESSION_SETTLE_MS` old. Such an answer can hold a close back up to a day.
  let currentSession: LocalDate | null = null;
  let filledFromQuote: LocalDate | null = null;
  let openSession: LocalDate | null = null;
  if (!regularSessionEnd) {
    const firstUnsettled = firstUnsettledDate(parsedMeta.exchangeTimezone, now);
    const oldEnough = now.getTime() - MAX_SESSION_MS - SESSION_SETTLE_MS;
    for (const date of [...byDate.keys()].sort()) {
      const instant = instantOf.get(date);
      if (date < firstUnsettled && instant !== undefined && Number.isFinite(instant) && instant <= oldEnough) continue;
      byDate.delete(date);
      currentSession = date;
      openSession = date;
    }
  } else if (now.getTime() < regularSessionEnd.getTime() + SESSION_SETTLE_MS) {
    const periodStart = regularPeriodStart(startText, regularSessionEnd);
    openSession = toLocalDate(new Date(periodStart), timeZone);
    for (const date of [...byDate.keys()].sort()) {
      const instant = instantOf.get(date);
      if (instant !== undefined && Number.isFinite(instant) && instant < periodStart) continue;
      byDate.delete(date);
      currentSession = date;
    }
  } else if (pendingClose) {
    // The latest regular session has ended and settled, but its daily close is still null.
    // The quote's regular-market price is then that session's last regular price, which is
    // what Yahoo later publishes as the close. Without it the previous close would carry
    // for hours, and across a split the carried price would be in the wrong share units.
    const pending: { date: LocalDate; index: number } = pendingClose;
    const sessionDate = toLocalDate(regularSessionEnd, timeZone);
    const quotePrice = asNumberText(meta.regularMarketPrice);
    const quoteDate = unixToLocalDate(asNumberText(meta.regularMarketTime), timeZone);
    if (
      pending.date === sessionDate &&
      quoteDate === sessionDate &&
      quotePrice !== null &&
      !byDate.has(sessionDate) &&
      sessionDate >= range.from &&
      sessionDate <= range.to
    ) {
      const close = D(quotePrice);
      if (close.isFinite() && close.gt(0) && storableClose(close, places)) {
        const bar: DailyBar = { date: sessionDate, adjustedClose: cleanClose(close, places) };
        const lowText = lows ? asNumberText(lows[pending.index]) : null;
        const highText = highs ? asNumberText(highs[pending.index]) : null;
        if (lowText !== null && highText !== null && D(lowText).gt(0) && D(highText).gte(D(lowText))) {
          bar.adjustedLow = cleanClose(D(lowText), places);
          bar.adjustedHigh = cleanClose(D(highText), places);
        }
        byDate.set(sessionDate, bar);
        filledFromQuote = sessionDate;
        nullCloseDates.delete(sessionDate);
        nullCloses -= 1;
      }
    }
  }

  const splits: ProviderSplit[] = [];
  const splitEvents = asObject(asObject(result.events)?.splits);
  for (const event of Object.values(splitEvents ?? {})) {
    const split = asObject(event);
    const exDate = unixToLocalDate(asNumberText(split?.date), timeZone);
    const numerator = asNumberText(split?.numerator);
    const denominator = asNumberText(split?.denominator);
    if (!exDate || !isLocalDate(exDate) || numerator === null || denominator === null) continue;
    // A part that is not positive, or that its column cannot hold exactly, makes the event malformed.
    if (D(numerator).lte(0) || D(denominator).lte(0) || !fitsMarketNumeric(D(numerator)) || !fitsMarketNumeric(D(denominator))) continue;
    splits.push({ exDate, numerator: D(numerator).toFixed(), denominator: D(denominator).toFixed() });
  }
  splits.sort((a, b) => a.exDate.localeCompare(b.exDate));

  const bars = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  const reportedSymbol = asString(meta.symbol)?.trim();
  return {
    result: {
      kind: "ok",
      symbol: reportedSymbol && isTickerSymbol(reportedSymbol) ? reportedSymbol : requestedSymbol,
      meta: parsedMeta,
      bars,
      splits,
      raw,
      skipped: { nullCloses, currentSession, outsideRange, filledFromQuote }
    },
    nullCloseDates: [...nullCloseDates].sort(),
    openSession,
    timeZone
  };
}

/**
 * The latest regular-market quote a chart result's metadata reports (`ProviderQuote`), or null
 * without a positive price and a usable time (`providerInstant`). Kept apart from the closes: a
 * quote is stored only as a quote or a live rate (WP31). A period start that is not a usable instant
 * is no start (`sessionStart` null).
 */
export function parseProviderQuote(meta: Json, parsed: Pick<DailyBarsMeta, "currencyRaw" | "exchangeTimezone" | "regularSessionEnd">): ProviderQuote | null {
  const priceText = asNumberText(meta.regularMarketPrice);
  const timeText = asNumberText(meta.regularMarketTime);
  if (priceText === null || timeText === null) return null;
  const price = D(priceText);
  const seconds = Number(timeText);
  const quotedAt = seconds > 0 ? providerInstant(seconds * 1_000) : null;
  if (!price.isFinite() || price.lte(0) || quotedAt === null) return null;
  const hint = Number(asNumberText(meta.priceHint) ?? Number.NaN);
  const end = parsed.regularSessionEnd;
  const startText = asNumberText(asObject(asObject(meta.currentTradingPeriod)?.regular)?.start);
  return {
    price: priceText,
    priceHint: Number.isInteger(hint) && hint >= 0 && hint <= 12 ? hint : null,
    currencyRaw: parsed.currencyRaw,
    quotedAt,
    sessionStart: isProviderInstant(end) ? providerInstant(regularPeriodStart(startText, end)) : null,
    sessionEnd: isProviderInstant(end) ? end : null,
    exchangeTimezone: parsed.exchangeTimezone
  };
}

/**
 * A currency pair against the euro (`EUR<CCY>=X`, WP31's live rates). The spark request accepts it
 * beside ticker-shaped symbols; `isTickerSymbol` refuses `=`, so a pair is checked against this shape
 * instead. Its answer is keyed by the result-level symbol only: the provider's own `meta.symbol` for
 * a pair can differ from the one asked for.
 */
export const FX_PAIR_SHAPE = /^EUR[A-Z]{3}=X$/;

/** A symbol the spark request may carry: a ticker, or a euro currency pair. */
export function isSparkSymbol(symbol: string): boolean {
  return isTickerSymbol(symbol) || FX_PAIR_SHAPE.test(symbol);
}

/** Listings one spark request may name (the provider answers 400 above it; measured 2026-12-06). */
export const SPARK_MAX_SYMBOLS = 20;
/** Sessions a spark request asks for: enough to overlap the newest stored close of a listing fetched within the week. */
export const SPARK_RANGE = "5d";
/** Days before today (UTC) that a spark answer's bars are read from: wider than `SPARK_RANGE` over a long weekend. */
export const SPARK_READ_DAYS = 14;
/** The most of a spark answer read: twenty listings of five sessions are about 25 KB (measured). */
export const SPARK_MAX_BODY_BYTES = 1024 * 1024;

export function yahooSparkUrl(baseUrl: string, symbols: readonly string[]): string {
  const list = symbols.map((symbol) => encodeURIComponent(symbol)).join(",");
  return `${baseUrl.replace(/\/+$/, "")}/v7/finance/spark?symbols=${list}&range=${SPARK_RANGE}&interval=1d`;
}

/**
 * Parses a 2xx (or 404) spark body: `{ spark: { result: [{ symbol, response: [chartResult] }], error } }`.
 * Each requested symbol's entry is read with the chart's rules; an entry for a symbol that was not
 * requested, a second entry for one, or one that cannot be read is left out, and the symbol is
 * reported `missing`. "Not Found" (no requested symbol known) is an answer with every symbol missing.
 */
export function parseYahooSpark(body: string, requested: readonly string[], range: { from: LocalDate; to: LocalDate }, now: Date, raw: RawExchange): RecentSessionsResult {
  let parsed: unknown;
  try {
    parsed = parseLossless(body, undefined, (value: string) => value);
  } catch (error) {
    return { kind: "error", retryable: false, rateLimited: false, message: `Malformed JSON: ${(error as Error).message}`, raw };
  }
  const spark = asObject(asObject(parsed)?.spark);
  const error = asObject(spark?.error);
  if (error && asString(error.code) === "Not Found") return { kind: "ok", listings: new Map(), missing: [...requested], raw };
  if (!spark || !Array.isArray(spark.result)) {
    const detail = error ? `${asString(error.code) ?? "error"}: ${asString(error.description) ?? ""}` : "no spark result";
    return { kind: "error", retryable: false, rateLimited: false, message: `Unexpected spark body (${detail})`, raw };
  }
  const wanted = new Map(requested.map((symbol) => [symbol.toUpperCase(), symbol]));
  const listings = new Map<string, RecentSessions>();
  const repeated = new Set<string>();
  for (const item of spark.result as unknown[]) {
    const entry = asObject(item);
    const symbol = wanted.get(asString(entry?.symbol)?.trim().toUpperCase() ?? "");
    if (!symbol) continue;
    if (listings.has(symbol) || repeated.has(symbol)) {
      // Two entries for one symbol: neither is trusted.
      listings.delete(symbol);
      repeated.add(symbol);
      continue;
    }
    const response = Array.isArray(entry?.response) ? asObject((entry!.response as unknown[])[0]) : null;
    const meta = asObject(response?.meta);
    if (!response || !meta) continue;
    const reported = asString(meta.symbol)?.trim();
    // A pair is keyed by the result-level symbol alone (its `meta.symbol` can name it differently).
    if (reported && !FX_PAIR_SHAPE.test(symbol) && reported.toUpperCase() !== symbol.toUpperCase()) continue;
    const interpreted = interpretChartResult(response, meta, symbol, range, now, raw);
    if (interpreted.result.kind !== "ok") continue;
    const ok = interpreted.result;
    listings.set(symbol, {
      symbol,
      meta: ok.meta,
      bars: ok.bars,
      nullCloseDates: interpreted.nullCloseDates,
      openSession: interpreted.openSession,
      quote: parseProviderQuote(meta, ok.meta)
    });
  }
  return { kind: "ok", listings, missing: requested.filter((symbol) => !listings.has(symbol)), raw };
}

export function yahooChartUrl(baseUrl: string, symbol: string, range: { from: LocalDate; to: LocalDate }): string {
  // One day of margin each side: session timestamps are exchange-local opens, filtered after parsing.
  const period1 = Math.floor(toDbDate(addDays(range.from, -1)).getTime() / 1_000);
  const period2 = Math.floor(toDbDate(addDays(range.to, 2)).getTime() / 1_000);
  const base = baseUrl.replace(/\/+$/, "");
  return `${base}/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${period1}&period2=${period2}&interval=1d&events=split&includeAdjustedClose=false`;
}

/** Quote types whose listings carry daily prices; everything else in a search answer is dropped. */
const SEARCHABLE_QUOTE_TYPES = new Set(["MUTUALFUND", "ETF", "EQUITY"]);

/** How many quotes the search asks for, and how many entries of its answer are considered. */
export const SEARCH_QUOTES_COUNT = 6;
/** The most of a search answer read: six quotes and no news are a few kilobytes. */
export const SEARCH_MAX_BODY_BYTES = 256 * 1024;

export function yahooSearchUrl(baseUrl: string, isin: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/v1/finance/search?q=${encodeURIComponent(isin)}&quotesCount=${SEARCH_QUOTES_COUNT}&newsCount=0`;
}

/**
 * The symbols in a Yahoo search answer that can carry daily prices, in Yahoo's order, once each,
 * from its first `SEARCH_QUOTES_COUNT` entries. A symbol not of a ticker's shape is dropped.
 * Null when the body is not a search answer.
 */
export function parseYahooSearch(body: string): IsinMatch[] | null {
  let parsed: Json | null;
  try {
    parsed = asObject(JSON.parse(body));
  } catch {
    return null;
  }
  if (!parsed || !Array.isArray(parsed.quotes)) return null;
  const matches: IsinMatch[] = [];
  const seen = new Set<string>();
  for (const entry of parsed.quotes.slice(0, SEARCH_QUOTES_COUNT)) {
    const quote = asObject(entry);
    const symbol = asString(quote?.symbol)?.trim();
    const quoteType = asString(quote?.quoteType);
    if (!symbol || !isTickerSymbol(symbol) || !quoteType || !SEARCHABLE_QUOTE_TYPES.has(quoteType) || seen.has(symbol)) continue;
    seen.add(symbol);
    matches.push({ symbol, fund: quoteType === "MUTUALFUND" });
  }
  return matches;
}

export function createYahooProvider(options: YahooProviderOptions): DailyPriceProvider {
  const policy = options.policy ?? DEFAULT_HTTP_POLICY;
  const now = options.now ?? (() => new Date(options.clock?.now() ?? Date.now()));
  const headers = { "User-Agent": options.userAgent, Accept: "application/json", "Accept-Language": "en-GB,en;q=0.9" };
  return {
    id: "yahoo",
    maxSymbolsPerRequest: SPARK_MAX_SYMBOLS,
    async fetchRecentSessions(symbols): Promise<RecentSessionsResult> {
      // Only ticker-shaped symbols and euro currency pairs are sent, at most the provider's limit; the caller chunks.
      if (symbols.length === 0 || symbols.length > SPARK_MAX_SYMBOLS || !symbols.every((symbol) => isSparkSymbol(symbol))) {
        return { kind: "error", retryable: false, rateLimited: false, message: "Symbols not sent: none, too many, or not ticker-shaped", raw: null };
      }
      const raw = await httpExchange(
        { fetchImpl: options.fetchImpl, limiter: options.limiter, policy, clock: options.clock },
        yahooSparkUrl(options.baseUrl, symbols),
        { method: "GET", redirect: "manual", headers },
        { maxBodyBytes: SPARK_MAX_BODY_BYTES }
      );
      if (raw.status === null) return { kind: "error", retryable: true, rateLimited: false, message: `Network error: ${raw.networkError ?? "unknown"}`, raw };
      if (raw.status === 429) return { kind: "error", retryable: true, rateLimited: true, message: "HTTP 429 Too Many Requests", raw };
      if (raw.status === 0 || (raw.status >= 300 && raw.status < 400)) {
        return { kind: "error", retryable: false, rateLimited: false, message: `Redirect refused (HTTP ${raw.status})`, raw };
      }
      if (raw.bodyTooLarge) return { kind: "error", retryable: false, rateLimited: false, message: `Spark answer exceeds ${SPARK_MAX_BODY_BYTES} bytes`, raw };
      if (raw.status >= 500) return { kind: "error", retryable: true, rateLimited: false, message: `HTTP ${raw.status}`, raw };
      // 404 carries the "Not Found" body when no requested symbol is known.
      if ((raw.status < 200 || raw.status >= 300) && raw.status !== 404) return { kind: "error", retryable: false, rateLimited: false, message: `HTTP ${raw.status}`, raw };
      const instant = now();
      const to = toLocalDate(instant, "UTC");
      return parseYahooSpark(raw.body ?? "", symbols, { from: addDays(to, -SPARK_READ_DAYS), to }, instant, raw);
    },
    async searchIsin(isin): Promise<IsinSearchResult> {
      const text = isin.trim().toUpperCase();
      // Only a well-formed ISIN is sent: the search box would take any text.
      if (!isIsin(text)) return { kind: "ok", matches: [], raw: null };
      const raw = await httpExchange(
        { fetchImpl: options.fetchImpl, limiter: options.limiter, policy, clock: options.clock },
        yahooSearchUrl(options.baseUrl, text),
        // A redirect is not followed: the answer comes from the configured host or not at all.
        { method: "GET", redirect: "manual", headers: { "User-Agent": options.userAgent, Accept: "application/json", "Accept-Language": "en-GB,en;q=0.9" } },
        { maxBodyBytes: SEARCH_MAX_BODY_BYTES }
      );
      if (raw.status === null) {
        return { kind: "error", retryable: true, rateLimited: false, message: `Network error: ${raw.networkError ?? "unknown"}`, raw };
      }
      if (raw.status === 429) return { kind: "error", retryable: true, rateLimited: true, message: "HTTP 429 Too Many Requests", raw };
      // An opaque redirect (status 0) is how a runtime that hides the location reports one.
      if (raw.status === 0 || (raw.status >= 300 && raw.status < 400)) {
        return { kind: "error", retryable: false, rateLimited: false, message: `Redirect refused (HTTP ${raw.status})`, raw };
      }
      if (raw.bodyTooLarge) return { kind: "error", retryable: false, rateLimited: false, message: `Search answer exceeds ${SEARCH_MAX_BODY_BYTES} bytes`, raw };
      if (raw.status < 200 || raw.status >= 300) {
        return { kind: "error", retryable: raw.status >= 500, rateLimited: false, message: `HTTP ${raw.status}`, raw };
      }
      const matches = parseYahooSearch(raw.body ?? "");
      if (!matches) return { kind: "error", retryable: false, rateLimited: false, message: "Unexpected search body", raw };
      return { kind: "ok", matches, raw };
    },
    async fetchDaily(symbol, range) {
      const url = yahooChartUrl(options.baseUrl, symbol, range);
      const raw = await httpExchange(
        { fetchImpl: options.fetchImpl, limiter: options.limiter, policy, clock: options.clock },
        url,
        {
          method: "GET",
          headers: {
            "User-Agent": options.userAgent,
            Accept: "application/json",
            "Accept-Language": "en-GB,en;q=0.9"
          }
        }
      );
      if (raw.status === null) {
        return { kind: "error", retryable: true, rateLimited: false, message: `Network error: ${raw.networkError ?? "unknown"}`, raw };
      }
      if (raw.status === 429) return { kind: "error", retryable: true, rateLimited: true, message: "HTTP 429 Too Many Requests", raw };
      const apiError = chartError(raw.body);
      if (raw.status === 404 || apiError?.code === "Not Found") return { kind: "not_found", raw };
      // A known symbol with nothing in the requested window (delisted before it) answers 400.
      if (raw.status === 400 && apiError?.description?.startsWith("Data doesn't exist")) return { kind: "not_found", raw };
      if (raw.status >= 500) return { kind: "error", retryable: true, rateLimited: false, message: `HTTP ${raw.status}`, raw };
      if (raw.status < 200 || raw.status >= 300) {
        const detail = apiError ? ` ${apiError.code ?? ""}: ${apiError.description ?? ""}` : "";
        return { kind: "error", retryable: false, rateLimited: false, message: `HTTP ${raw.status}${detail}`, raw };
      }
      return parseYahooChart(raw.body ?? "", symbol, range, now(), raw);
    }
  };
}
