/**
 * The recent-sessions request (WP30): Yahoo's `/v7/finance/spark`, read entry by entry with the
 * chart's rules. Every answer is synthetic, in the shape the provider answered on 2026-12-06.
 */
import { describe, expect, it } from "vitest";
import { RateLimiter, type HttpPolicy } from "@/lib/market-data/http";
import {
  createYahooProvider,
  END_PROVIDER_INSTANT_MS,
  FIRST_PROVIDER_INSTANT_MS,
  parseYahooSpark,
  providerInstant,
  regularPeriodStart,
  SPARK_MAX_BODY_BYTES,
  SPARK_MAX_SYMBOLS,
  yahooSparkUrl
} from "@/lib/market-data/providers/yahoo";
import { quoteRow } from "@/lib/market-data/quotes";
import { decideTopUp } from "@/lib/market-data/top-up";
import { D } from "@/lib/decimal";
import { fakeFetch, rawExchange, sparkBody, sparkEntry, virtualClock, type SparkListing } from "../../__tests__/fixture-helpers";

const UA = "synthetic-agent/1.0";
const NO_WAIT: HttpPolicy = { timeoutMs: 1_000, retryDelaysMs: [], rateLimitDelaysMs: [], jitterMs: 0 };
/** Friday 2026-12-04's New York session ends at 21:00 UTC. */
const SESSION = { start: "2026-12-04T14:30:00Z", end: "2026-12-04T21:00:00Z" };
const WEEK = ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"];
const SYNA: SparkListing = { symbol: "SYNA", days: WEEK, closes: [10.5, 10.75, 10.25, 11.0000002, 11.25], session: SESSION, price: 11.25, priceTime: "2026-12-04T21:00:01Z", priceHint: 2 };

function provider(responses: Parameters<typeof fakeFetch>[0], now = new Date("2026-12-05T12:00:00Z")) {
  const fetch = fakeFetch(responses);
  const clock = virtualClock();
  const yahoo = createYahooProvider({ baseUrl: "https://prices.example.invalid/", userAgent: UA, fetchImpl: fetch.impl, limiter: new RateLimiter(0, clock), policy: NO_WAIT, clock, now: () => now });
  return { yahoo, calls: fetch.calls };
}

describe("the recent-sessions request", () => {
  it("asks for the symbols, five daily sessions, and nothing else, with the chart's headers and no redirect", async () => {
    const { yahoo, calls } = provider([{ status: 200, body: sparkBody([SYNA]) }]);
    await yahoo.fetchRecentSessions!(["SYNA", "SYNB.L"]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://prices.example.invalid/v7/finance/spark?symbols=SYNA,SYNB.L&range=5d&interval=1d");
    expect(calls[0].url).toBe(yahooSparkUrl("https://prices.example.invalid", ["SYNA", "SYNB.L"]));
    expect(calls[0].init?.method).toBe("GET");
    expect(calls[0].init?.redirect).toBe("manual");
    expect(calls[0].init?.body).toBeUndefined();
    expect(calls[0].init?.headers).toEqual({ "User-Agent": UA, Accept: "application/json", "Accept-Language": "en-GB,en;q=0.9" });
    expect(yahoo.maxSymbolsPerRequest).toBe(SPARK_MAX_SYMBOLS);
  });

  it("sends nothing for no symbols, more than twenty, or one that is not ticker-shaped", async () => {
    const { yahoo, calls } = provider([]);
    const many = Array.from({ length: SPARK_MAX_SYMBOLS + 1 }, (_, i) => `SYN${i}`);
    for (const symbols of [[], many, ["SYNA", "^SYNX"], ["SYNA,SYNB"]]) {
      const result = await yahoo.fetchRecentSessions!(symbols);
      expect(result).toMatchObject({ kind: "error", retryable: false, rateLimited: false, raw: null });
    }
    expect(calls).toHaveLength(0);
  });

  it("reads each entry by the chart's rules: exchange-zone dates, cleaned closes, metadata, and the quote apart", async () => {
    const { yahoo } = provider([{ status: 200, body: sparkBody([SYNA]) }]);
    const result = await yahoo.fetchRecentSessions!(["SYNA"]);
    if (result.kind !== "ok") throw new Error("expected an answer");
    expect(result.missing).toEqual([]);
    const entry = result.listings.get("SYNA")!;
    expect(entry.bars).toEqual(WEEK.map((date, i) => ({ date, adjustedClose: ["10.5", "10.75", "10.25", "11", "11.25"][i] })));
    expect(entry.meta).toMatchObject({ currencyRaw: "USD", exchangeTimezone: "America/New_York", instrumentType: "EQUITY", regularSessionEnd: new Date(SESSION.end) });
    expect(entry.nullCloseDates).toEqual([]);
    expect(entry.openSession).toBeNull();
    // The quote is the provider's literal, typed for WP31, and not a bar.
    expect(entry.quote).toEqual({
      price: "11.25",
      priceHint: 2,
      currencyRaw: "USD",
      quotedAt: new Date("2026-12-04T21:00:01Z"),
      sessionStart: new Date(SESSION.start),
      sessionEnd: new Date(SESSION.end),
      exchangeTimezone: "America/New_York"
    });
  });

  it("decides an overnight session by the bar's own instant, in the chart and the spark answer alike (WP30 second reading)", async () => {
    // A session from 23:00 on 3 December to 01:00 on 4 December (London, UTC in December): its
    // bar is dated 3 December, the day before its end's date.
    const days = ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03"];
    const night: SparkListing = { symbol: "SYNN.L", timeZone: "Europe/London", days, closes: [20, 20.5, 21, 21.5], openUtc: "23:00:00", session: { start: "2026-12-03T23:00:00Z", end: "2026-12-04T01:00:00Z" }, price: 21.5, priceTime: "2026-12-04T00:29:00Z" };
    const stored = new Map(days.slice(0, 3).map((day, i) => [day, D([20, 20.5, 21][i])]));
    const listing = { historyTo: "2026-12-02", providerCurrencyRaw: "USD", exchangeTimezone: "Europe/London" };
    const read = async (entry: SparkListing, now: string) => {
      const { yahoo } = provider(
        [
          { status: 200, body: sparkBody([entry]) },
          { status: 200, body: JSON.stringify({ chart: { result: [(sparkEntry(entry).response as unknown[])[0]], error: null } }) }
        ],
        new Date(now)
      );
      const spark = await yahoo.fetchRecentSessions!([entry.symbol]);
      const chart = await yahoo.fetchDaily(entry.symbol, { from: "2026-11-30", to: "2026-12-05" });
      if (spark.kind !== "ok" || chart.kind !== "ok") throw new Error("expected answers");
      const sessions = spark.listings.get(entry.symbol)!;
      return { sessions, sparkLast: sessions.bars.at(-1)?.date, chartLast: chart.bars.at(-1)?.date };
    };
    // At 00:30 the session is open: its 3 December bar is kept by neither, and nothing is appended.
    const open = await read(night, "2026-12-04T00:30:00Z");
    expect([open.sparkLast, open.chartLast, open.sessions.openSession]).toEqual(["2026-12-02", "2026-12-02", "2026-12-03"]);
    expect(decideTopUp(listing, stored, open.sessions)).toEqual({ kind: "current" });
    // Its live quote is for the session the parser holds back, named by the same date (WP31), so
    // once the 3 December close is stored the quote is not newer than it.
    const quote = quoteRow({ marketSymbolId: "mkt-n", quote: open.sessions.quote!, fetchedAt: new Date("2026-12-04T00:30:00Z"), fetchId: null }, null);
    expect(quote).toMatchObject({ row: { sessionDate: open.sessions.openSession } });
    // Twenty minutes after its end it is finished, and appended.
    const settled = await read(night, "2026-12-04T01:20:00Z");
    expect([settled.sparkLast, settled.chartLast]).toEqual(["2026-12-03", "2026-12-03"]);
    expect(decideTopUp(listing, stored, settled.sessions)).toMatchObject({ kind: "append" });
    // With no trading period, the bar is held back until a day and the settle time after its own
    // instant, though its local date ended at midnight.
    const unnamed = { ...night, session: null };
    for (const [now, last] of [
      ["2026-12-04T00:40:00Z", "2026-12-02"],
      ["2026-12-04T23:19:59Z", "2026-12-02"],
      ["2026-12-04T23:20:00Z", "2026-12-03"]
    ] as const) {
      const at = await read(unnamed, now);
      expect([now, at.sparkLast, at.chartLast]).toEqual([now, last, last]);
    }
  });

  it("drops the open session's bar until twenty minutes after its end, and names that session", async () => {
    const live: SparkListing = { ...SYNA, closes: [10.5, 10.75, 10.25, 11, 11.4], price: 11.4, priceTime: "2026-12-04T20:10:00Z" };
    for (const [now, kept] of [
      ["2026-12-04T20:15:00Z", false],
      ["2026-12-04T21:19:59Z", false],
      ["2026-12-04T21:20:00Z", true]
    ] as const) {
      const { yahoo } = provider([{ status: 200, body: sparkBody([live]) }], new Date(now));
      const result = await yahoo.fetchRecentSessions!(["SYNA"]);
      if (result.kind !== "ok") throw new Error("expected an answer");
      const entry = result.listings.get("SYNA")!;
      expect(entry.bars.some((bar) => bar.date === "2026-12-04")).toBe(kept);
      expect(entry.openSession).toBe(kept ? null : "2026-12-04");
      expect(entry.quote?.price).toBe("11.4");
    }
  });

  it("names sessions with no close, except the settled latest one whose close the quote gives", () => {
    const body = sparkBody([{ ...SYNA, closes: [10.5, null, 10.25, 11, null], price: 11.3, priceTime: "2026-12-04T21:00:00Z" }]);
    const result = parseYahooSpark(body, ["SYNA"], { from: "2026-11-20", to: "2026-12-05" }, new Date("2026-12-05T12:00:00Z"), rawExchange(body));
    if (result.kind !== "ok") throw new Error("expected an answer");
    const entry = result.listings.get("SYNA")!;
    expect(entry.nullCloseDates).toEqual(["2026-12-01"]);
    expect(entry.bars.find((bar) => bar.date === "2026-12-04")?.adjustedClose).toBe("11.3");
  });

  it("reports symbols the answer leaves out, ignores unrequested ones, and trusts neither of two entries for one symbol", () => {
    const body = JSON.stringify({
      spark: {
        result: [sparkEntry(SYNA), sparkEntry({ ...SYNA, symbol: "SYNZ" }), sparkEntry({ ...SYNA, symbol: "SYNC" }), sparkEntry({ ...SYNA, symbol: "SYNC", closes: [1, 1, 1, 1, 1] })],
        error: null
      }
    });
    const result = parseYahooSpark(body, ["SYNA", "SYNB", "SYNC"], { from: "2026-11-20", to: "2026-12-05" }, new Date("2026-12-05T12:00:00Z"), rawExchange(body));
    if (result.kind !== "ok") throw new Error("expected an answer");
    expect([...result.listings.keys()]).toEqual(["SYNA"]);
    expect(result.missing).toEqual(["SYNB", "SYNC"]);
  });

  it("leaves out an entry whose own symbol differs or that has no metadata", () => {
    const wrong = sparkEntry(SYNA);
    ((wrong.response as Array<{ meta: Record<string, unknown> }>)[0].meta).symbol = "SYNQ";
    const body = JSON.stringify({ spark: { result: [wrong, { symbol: "SYNB", response: [{ timestamp: [], indicators: {} }] }], error: null } });
    const result = parseYahooSpark(body, ["SYNA", "SYNB"], { from: "2026-11-20", to: "2026-12-05" }, new Date(), rawExchange(body));
    expect(result).toMatchObject({ kind: "ok", missing: ["SYNA", "SYNB"] });
  });

  it("reads 'Not Found' (no requested symbol known) as every symbol missing", async () => {
    const { yahoo } = provider([{ status: 404, body: JSON.stringify({ spark: { result: null, error: { code: "Not Found", description: "No data found for spark symbols" } } }) }]);
    const result = await yahoo.fetchRecentSessions!(["SYNA", "SYNB"]);
    expect(result).toMatchObject({ kind: "ok", missing: ["SYNA", "SYNB"] });
  });

  it("maps 429, 5xx, a refused size, a redirect, other statuses, and malformed bodies to errors", async () => {
    const cases: Array<[{ status: number; body: string }, { retryable: boolean; rateLimited: boolean }]> = [
      [{ status: 429, body: "" }, { retryable: true, rateLimited: true }],
      [{ status: 503, body: "" }, { retryable: true, rateLimited: false }],
      [{ status: 400, body: JSON.stringify({ spark: { result: null, error: { code: "Bad Request", description: "Number of symbols needs to be less than or equal to 20" } } }) }, { retryable: false, rateLimited: false }],
      [{ status: 302, body: "" }, { retryable: false, rateLimited: false }],
      [{ status: 200, body: "{not json" }, { retryable: false, rateLimited: false }],
      [{ status: 200, body: JSON.stringify({ chart: {} }) }, { retryable: false, rateLimited: false }],
      [{ status: 200, body: "x".repeat(SPARK_MAX_BODY_BYTES + 1) }, { retryable: false, rateLimited: false }]
    ];
    for (const [response, expected] of cases) {
      const { yahoo } = provider([response]);
      expect(await yahoo.fetchRecentSessions!(["SYNA"])).toMatchObject({ kind: "error", ...expected });
    }
    const { yahoo } = provider([new Error("connection reset")]);
    expect(await yahoo.fetchRecentSessions!(["SYNA"])).toMatchObject({ kind: "error", retryable: true, rateLimited: false });
  });
});

describe("euro pairs in the recent-sessions request (WP31)", () => {
  /** A pair's trading day in London, as the provider described it on 2026-12-06. */
  const DAY = { start: "2026-12-07T00:00:00Z", end: "2026-12-07T23:59:00Z" };
  const pair = (symbol: string, currency: string | null, price: number): Record<string, unknown> => {
    const entry = sparkEntry({ symbol, currency, timeZone: "Europe/London", days: ["2026-12-04", "2026-12-07"], closes: [price, price], session: DAY, price, priceTime: "2026-12-07T15:41:59Z", priceHint: 4, openUtc: "00:00:00" });
    // The provider's own meta symbol for a pair can differ from the requested one.
    const meta = (entry.response as Array<{ meta: Record<string, unknown> }>)[0].meta;
    meta.symbol = symbol.replace(/^EUR/, "");
    meta.instrumentType = "CURRENCY";
    return entry;
  };

  it("asks for pairs beside tickers, encoded, and sends nothing for a pair-like symbol of another shape", async () => {
    const { yahoo, calls } = provider([{ status: 200, body: JSON.stringify({ spark: { result: [sparkEntry(SYNA), pair("EURUSD=X", "USD", 1.0563)], error: null } }) }]);
    await yahoo.fetchRecentSessions!(["SYNA", "EURUSD=X"]);
    expect(calls[0].url).toBe("https://prices.example.invalid/v7/finance/spark?symbols=SYNA,EURUSD%3DX&range=5d&interval=1d");
    for (const bad of [["USD=X"], ["EURUSDX=X"], ["EURusd=X"], ["GBPUSD=X"]]) {
      expect(await yahoo.fetchRecentSessions!(bad)).toMatchObject({ kind: "error", retryable: false });
    }
    expect(calls).toHaveLength(1);
  });

  it("keys each pair by the result's own symbol, not its meta symbol, with the live rate as its quote", async () => {
    const { yahoo } = provider([{ status: 200, body: JSON.stringify({ spark: { result: [pair("EURUSD=X", "USD", 1.0563), pair("EURGBX=X", null, 84.12)], error: null } }) }], new Date("2026-12-07T15:42:30Z"));
    const result = await yahoo.fetchRecentSessions!(["EURUSD=X", "EURGBX=X", "EURCHF=X"]);
    if (result.kind !== "ok") throw new Error("expected an answer");
    // An unknown symbol is left out of the answer silently.
    expect(result.missing).toEqual(["EURCHF=X"]);
    expect(result.listings.get("EURUSD=X")?.quote).toEqual({
      price: "1.0563",
      priceHint: 4,
      currencyRaw: "USD",
      quotedAt: new Date("2026-12-07T15:41:59Z"),
      sessionStart: new Date(DAY.start),
      sessionEnd: new Date(DAY.end),
      exchangeTimezone: "Europe/London"
    });
    // A pence pair states no currency; the live-rate rules drop it (`WRONG_CURRENCY`).
    expect(result.listings.get("EURGBX=X")?.quote?.currencyRaw).toBeNull();
  });

  it("still refuses a ticker's entry whose meta symbol names another listing", async () => {
    const other = sparkEntry({ ...SYNA, symbol: "SYNA" });
    (other.response as Array<{ meta: Record<string, unknown> }>)[0].meta.symbol = "SYNZ";
    const { yahoo } = provider([{ status: 200, body: JSON.stringify({ spark: { result: [other], error: null } }) }]);
    const result = await yahoo.fetchRecentSessions!(["SYNA"]);
    expect(result).toMatchObject({ kind: "ok", missing: ["SYNA"] });
  });
});

describe("provider times outside the usable range (WP31)", () => {
  it("reads years 1 to 9999 as instants and nothing else", () => {
    expect(new Date(FIRST_PROVIDER_INSTANT_MS).toISOString()).toBe("0001-01-01T00:00:00.000Z");
    expect(new Date(END_PROVIDER_INSTANT_MS).toISOString()).toBe("+010000-01-01T00:00:00.000Z");
    expect(providerInstant(Date.parse("2026-12-07T15:42:10Z"))).toEqual(new Date("2026-12-07T15:42:10Z"));
    expect(providerInstant(-1e9 * 1_000)).toEqual(new Date(-1e12)); // a first trade in 1938
    for (const bad of [1e20 * 1_000, -1e20 * 1_000, END_PROVIDER_INSTANT_MS, FIRST_PROVIDER_INSTANT_MS - 1, Number.NaN, Number.POSITIVE_INFINITY]) expect(providerInstant(bad), String(bad)).toBeNull();
    const end = new Date("2026-12-07T21:00:00Z");
    expect(regularPeriodStart(String(-1e20), end)).toBe(end.getTime() - 24 * 60 * 60 * 1_000);
  });

  it("reads one entry's out-of-range quote time as no quote and its out-of-range period as none, keeping the other entries", async () => {
    const bad = sparkEntry({ ...SYNA, symbol: "SYNB" });
    const meta = (bad.response as Array<{ meta: Record<string, unknown> }>)[0].meta;
    meta.regularMarketTime = 1e20;
    const period = sparkEntry({ ...SYNA, symbol: "SYNC" });
    (period.response as Array<{ meta: Record<string, unknown> }>)[0].meta.currentTradingPeriod = { regular: { start: -1e20, end: 1e20 } };
    const { yahoo } = provider([{ status: 200, body: JSON.stringify({ spark: { result: [sparkEntry(SYNA), bad, period], error: null } }) }]);
    const result = await yahoo.fetchRecentSessions!(["SYNA", "SYNB", "SYNC"]);
    if (result.kind !== "ok") throw new Error("expected an answer");
    expect(result.listings.get("SYNA")?.quote).toMatchObject({ price: "11.25", quotedAt: new Date(SYNA.priceTime!) });
    expect(result.listings.get("SYNB")?.quote).toBeNull();
    expect(result.listings.get("SYNB")?.bars.length).toBe(result.listings.get("SYNA")?.bars.length);
    const sync = result.listings.get("SYNC")!;
    expect(sync.quote).toMatchObject({ sessionStart: null, sessionEnd: null });
    expect(quoteRow({ marketSymbolId: "mkt-sync", quote: sync.quote!, fetchedAt: new Date("2026-12-05T12:00:00Z"), fetchId: null }, null)).toEqual({ dropped: "NO_SESSION" });
  });
});
