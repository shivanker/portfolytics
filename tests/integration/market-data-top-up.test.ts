/**
 * The page-open price top-up against Postgres (WP30; docs/PLAN.md "WP30"). The real Yahoo adapter
 * answers from an in-memory synthetic exchange through a recording `fetch` (spark and chart
 * requests alike, with the provider's session rule), so parsing, the fallback rules, the shared
 * gap, the per-listing fetch, the FX fill, and the valuation rebuild after are exercised together.
 * All tickers, prices, and dates are synthetic.
 */
import { MarketDataFetchOutcome, MarketLinkStatus, Prisma, PrismaClient, TransactionSource, TransactionType } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import { addDays, eachDay, fromDbDate, toDbDate } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import { D } from "@/lib/decimal";
import { loadLedgerInstrumentIds, loadListingChoices } from "@/lib/ledger/loader";
import { timeBudget } from "@/lib/market-data/budget";
import { RateLimiter } from "@/lib/market-data/http";
import { mayHavePendingInstruments, refreshOnOpen } from "@/lib/market-data/jobs";
import { fetchListingsNow } from "@/lib/market-data/refresh";
import { lastFullFetchFrom } from "@/lib/market-data/store";
import type { FxProvider, MarketDataProviders } from "@/lib/market-data/providers/types";
import { createYahooProvider } from "@/lib/market-data/providers/yahoo";
import { openRefreshScope, refreshStatus, topUpListings, TOP_UP_MIN_GAP_MS } from "@/lib/market-data/top-up";
import { runScheduledMarketData } from "@/lib/market-data/jobs";
import { marketDataVersion } from "@/lib/valuation/fingerprint";
import { getValuationState, rebuildValuation } from "@/lib/valuation/persist";
import { decodeAllRows } from "@/lib/valuation/snapshot";
import { readSnapshotBlobs } from "@/lib/valuation/snapshot-store";
import { saveListingChoice } from "@/lib/vault/repos/listing-choices";
import { seedAccount, seedTransaction } from "./helpers/ledger-seed";
import { resetReferenceData } from "./helpers/reference-data";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl || !isTestDatabase(new URL(testDatabaseUrl).pathname.replace(/^\//, ""))) {
  throw new Error("TEST_DATABASE_URL must point to the portfolytics_test database");
}
const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

const BASE = "https://prices.example.invalid";
/** London sessions (UTC in December): 08:00 to 16:30. */
const OPEN = "08:00:00";
const CLOSE = "16:30:00";
/** Stored history runs to Wednesday 2 Dec; Thursday 3 Dec is the session the top-up may add. */
const STORED_TO: LocalDate = "2026-12-02";
const THURSDAY: LocalDate = "2026-12-03";
const at = (iso: string) => new Date(iso);

function weekdays(from: LocalDate, to: LocalDate): LocalDate[] {
  return [...eachDay(from, to)].filter((day) => ![0, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay()));
}
const seconds = (iso: string) => Math.floor(Date.parse(iso) / 1_000);

/** A held answer: computed when its request arrives, returned only when the test releases it. */
type Hold = { arrived: Promise<void>; release: () => void };

type Series = { closes: Map<LocalDate, string>; splits: Array<{ exDate: LocalDate; numerator: string; denominator: string }>; currency: string };

/** A synthetic exchange in Yahoo's shapes, answering at the test's clock. */
class SyntheticExchange {
  readonly series = new Map<string, Series>();
  readonly calls: string[] = [];
  /** Symbols the spark answer leaves out (the chart still knows them). */
  readonly sparkOmits = new Set<string>();
  /** Euro pairs the spark answer knows (WP31): pair symbol → units per euro; others are left out. */
  readonly pairs = new Map<string, string>();
  /** Fields laid over one symbol's spark metadata (a malformed answer for that symbol alone). */
  readonly sparkMeta = new Map<string, Record<string, unknown>>();
  sparkStatus: number | null = null;
  /** Answers without `currentTradingPeriod` (the session's end unknown), spark and chart alike. */
  noTradingPeriod = false;
  clock = at("2026-12-03T17:00:00Z");
  private readonly holds = new Map<"spark" | "chart", { arrive: () => void; released: Promise<void> }>();

  /** Holds the next spark or chart answer, built from the series as they are when its request arrives. */
  hold(kind: "spark" | "chart"): Hold {
    let arrive!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>((resolve) => (arrive = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    this.holds.set(kind, { arrive, released });
    return { arrived, release };
  }

  private async held(kind: "spark" | "chart", response: Response): Promise<Response> {
    const hold = this.holds.get(kind);
    if (!hold) return response;
    this.holds.delete(kind);
    hold.arrive();
    await hold.released;
    return response;
  }

  set(symbol: string, closes: Record<LocalDate, string>, options: Partial<Omit<Series, "closes">> = {}) {
    this.series.set(symbol, { closes: new Map(Object.entries(closes)), splits: options.splits ?? [], currency: options.currency ?? "GBP" });
  }

  private today(): LocalDate {
    return this.clock.toISOString().slice(0, 10);
  }

  private session(): { start: number; end: number } {
    const day = weekdays(addDays(this.today(), -6), this.today()).pop()!;
    return { start: seconds(`${day}T${OPEN}Z`), end: seconds(`${day}T${CLOSE}Z`) };
  }

  /** One chart result: the series' bars on `days` (adjusted for later splits up to today) and its metadata. */
  private result(symbol: string, days: LocalDate[], withEvents: boolean) {
    const series = this.series.get(symbol)!;
    const today = this.today();
    const shown = days.filter((day) => series.closes.has(day) && day <= today);
    const adjusted = shown.map((day) => {
      let factor = D(1);
      for (const split of series.splits) if (split.exDate > day && split.exDate <= today) factor = factor.mul(D(split.numerator).div(split.denominator));
      return Number(D(series.closes.get(day)!).div(factor).toFixed());
    });
    const session = this.session();
    const last = shown.length ? series.closes.get(shown[shown.length - 1])! : null;
    const meta: Record<string, unknown> = {
      currency: series.currency,
      symbol,
      exchangeName: "LSE",
      instrumentType: "EQUITY",
      exchangeTimezoneName: "Europe/London",
      priceHint: 2,
      ...(this.noTradingPeriod ? {} : { currentTradingPeriod: { regular: { start: session.start, end: session.end, timezone: "GMT", gmtoffset: 0 } } }),
      ...(last ? { regularMarketPrice: Number(last), regularMarketTime: Math.min(seconds(this.clock.toISOString()), session.end) } : {})
    };
    const result: Record<string, unknown> = { meta, timestamp: shown.map((day) => seconds(`${day}T${OPEN}Z`)), indicators: { quote: [{ close: adjusted }] } };
    if (withEvents) {
      const splits = Object.fromEntries(series.splits.filter((split) => days.includes(split.exDate)).map((split) => [seconds(`${split.exDate}T${OPEN}Z`), { date: seconds(`${split.exDate}T${OPEN}Z`), numerator: Number(split.numerator), denominator: Number(split.denominator) }]));
      result.events = { splits };
    }
    return result;
  }

  /** A pair's answer as the provider gives it: its London day, a meta symbol without the "EUR", the rate a few seconds old. */
  private pairResult(symbol: string) {
    const day = this.today();
    const rate = Number(this.pairs.get(symbol));
    const meta = {
      currency: symbol.slice(3, 6),
      symbol: symbol.slice(3),
      exchangeName: "CCY",
      instrumentType: "CURRENCY",
      exchangeTimezoneName: "Europe/London",
      priceHint: 4,
      currentTradingPeriod: { regular: { start: seconds(`${day}T00:00:00Z`), end: seconds(`${day}T23:59:00Z`), timezone: "GMT", gmtoffset: 0 } },
      regularMarketPrice: rate,
      regularMarketTime: seconds(this.clock.toISOString()) - 5
    };
    return { meta, timestamp: [seconds(`${day}T00:00:00Z`)], indicators: { quote: [{ close: [rate] }] } };
  }

  readonly fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    this.calls.push(url.toString());
    if (url.pathname === "/v7/finance/spark") {
      if (this.sparkStatus) return new Response("Too Many Requests", { status: this.sparkStatus });
      const days = weekdays(addDays(this.today(), -7), this.today()).slice(-5);
      const symbols = (url.searchParams.get("symbols") ?? "").split(",");
      const result = [
        ...symbols.filter((symbol) => this.series.has(symbol) && !this.sparkOmits.has(symbol)).map((symbol) => ({ symbol, response: [this.result(symbol, days, false)] })),
        ...symbols.filter((symbol) => this.pairs.has(symbol)).map((symbol) => ({ symbol, response: [this.pairResult(symbol)] }))
      ].map((entry) => {
        const over = this.sparkMeta.get(entry.symbol);
        const first = entry.response[0] as { meta: Record<string, unknown> };
        return over ? { ...entry, response: [{ ...first, meta: { ...first.meta, ...over } }] } : entry;
      });
      return this.held("spark", new Response(JSON.stringify({ spark: { result, error: null } }), { status: 200 }));
    }
    const symbol = decodeURIComponent(url.pathname.split("/").pop() ?? "");
    if (!url.pathname.startsWith("/v8/finance/chart/") || !this.series.has(symbol)) {
      return new Response(JSON.stringify({ chart: { result: null, error: { code: "Not Found", description: "No data found" } } }), { status: 404 });
    }
    const from = new Date(Number(url.searchParams.get("period1")) * 1_000).toISOString().slice(0, 10);
    const to = new Date(Number(url.searchParams.get("period2")) * 1_000).toISOString().slice(0, 10);
    return this.held("chart", new Response(JSON.stringify({ chart: { result: [this.result(symbol, [...eachDay(from, to)], true)], error: null } }), { status: 200 }));
  }) as typeof fetch;

  sparkCalls() {
    return this.calls.filter((call) => call.includes("/v7/finance/spark"));
  }
  chartCalls(symbol?: string) {
    return this.calls.filter((call) => call.includes(`/v8/finance/chart/${symbol ?? ""}`));
  }
}

let exchange: SyntheticExchange;
let fxCalls: number;

function providers(): MarketDataProviders {
  const prices = createYahooProvider({
    baseUrl: BASE,
    userAgent: "synthetic-agent/1.0",
    fetchImpl: exchange.fetch,
    limiter: new RateLimiter(0),
    policy: { timeoutMs: 1_000, retryDelaysMs: [], rateLimitDelaysMs: [], jitterMs: 0 },
    now: () => exchange.clock
  });
  const fx: FxProvider = {
    id: "frankfurter",
    async fetchRange(range, quotes) {
      fxCalls += 1;
      const rates = weekdays(range.from, range.to).flatMap((date) => quotes.map((quote) => ({ date, quote, rate: "0.85" })));
      return { kind: "ok", base: "EUR", rates, raw: { url: "https://fx.example.invalid/", status: 200, body: "{}", startedAt: new Date(), durationMs: 1 } };
    }
  };
  return { prices, fx, ids: { id: "openfigi", async map(jobs) { return { results: jobs.map(() => []), raw: [] }; } } };
}

/** Weekday closes from 1 Oct to `to`, rising by a penny a day from 10. */
function history(to: LocalDate = THURSDAY): Record<LocalDate, string> {
  return Object.fromEntries(weekdays("2026-10-01", to).map((day, i) => [day, D("10").add(D(i).mul("0.01")).toFixed()]));
}

/**
 * A stored listing as the cron leaves it: closes from 1 Oct to Wednesday, a recorded full fetch from
 * 1 Oct, fetched at 05:00 on Thursday, and linked to a new instrument (its need from 1 Nov).
 */
async function storedListing(symbol: string, options: { closes?: Record<LocalDate, string>; currency?: string } = {}) {
  const closes = options.closes ?? history(STORED_TO);
  const id = `mkt_${symbol.replace(/\W/g, "_")}`;
  const dates = Object.keys(closes).sort();
  await prisma.marketSymbol.create({
    data: {
      id,
      provider: "yahoo",
      symbol,
      quoteCurrency: options.currency ?? "GBP",
      providerCurrencyRaw: options.currency ?? "GBP",
      exchangeName: "LSE",
      exchangeTimezone: "Europe/London",
      historyFrom: toDbDate(dates[0]),
      historyTo: toDbDate(dates[dates.length - 1]),
      lastFetchedAt: at("2026-12-03T05:00:00Z"),
      lastSuccessAt: at("2026-12-03T05:00:00Z"),
      lastChangedAt: at("2026-12-03T05:00:00Z")
    }
  });
  await prisma.marketPrice.createMany({ data: dates.map((date) => ({ marketSymbolId: id, date: toDbDate(date), close: closes[date], fetchedAt: at("2026-12-03T05:00:00Z") })) });
  await prisma.marketDataFetch.create({
    data: { provider: "yahoo", marketSymbolId: id, requestKey: `${symbol} full`, url: `${BASE}/full`, isFullHistory: true, outcome: MarketDataFetchOutcome.OK, startedAt: at("2026-12-01T05:00:00Z"), durationMs: 1, report: { range: { from: "2026-10-01", to: STORED_TO } } }
  });
  const instrument = await prisma.instrument.create({ data: { name: `Synthetic ${symbol}`, symbol: symbol.replace(/\.L$/, ""), currency: "GBP" } });
  await prisma.instrumentMarketLink.create({ data: { instrumentId: instrument.id, marketSymbolId: id, status: MarketLinkStatus.RESOLVED, method: "manual", candidates: [], checkedAt: new Date(), neededFrom: toDbDate("2026-11-01") } });
  return { id, instrument };
}

async function closesOf(id: string) {
  const rows = await prisma.marketPrice.findMany({ where: { marketSymbolId: id }, orderBy: { date: "asc" } });
  return new Map(rows.map((row) => [fromDbDate(row.date), { close: row.close.toString(), fetchId: row.fetchId }]));
}

async function resetAll() {
  await prisma.user.deleteMany();
  // Its own broker only: other suites read the catalogue's slugs as they left them.
  await prisma.institution.deleteMany({ where: { slug: "top-up-broker" } });
  await prisma.instrument.deleteMany();
  await resetReferenceData(prisma);
}

beforeEach(async () => {
  await resetAll();
  exchange = new SyntheticExchange();
  fxCalls = 0;
});

afterAll(async () => {
  await resetAll();
  await prisma.$disconnect();
});

vi.spyOn(console, "log").mockImplementation(() => undefined);

describe.sequential("the page-open top-up", () => {
  it("appends the settled session in one request, never touching a stored close, and returns the quotes", async () => {
    const a = await storedListing("SYNA.L");
    const b = await storedListing("SYNB.L");
    exchange.set("SYNA.L", history());
    exchange.set("SYNB.L", history());
    const before = await closesOf(a.id);
    const versionBefore = await marketDataVersion(prisma);
    const now = exchange.clock;

    const report = await topUpListings({ prisma, providers: providers(), now, marketSymbolIds: [a.id, b.id] });
    expect(report).toMatchObject({ listings: 2, claimed: 2, requests: 1, appended: 2, rowsWritten: 2, current: 0, fallbacks: [], fallbackRun: null, rateLimited: false });
    expect(exchange.sparkCalls()).toEqual([`${BASE}/v7/finance/spark?symbols=SYNA.L,SYNB.L&range=5d&interval=1d`]);
    expect(exchange.chartCalls()).toEqual([]);

    const after = await closesOf(a.id);
    const audit = await prisma.marketDataFetch.findFirstOrThrow({ where: { requestKey: "spark SYNA.L,SYNB.L" } });
    expect(audit).toMatchObject({ provider: "yahoo", marketSymbolId: null, outcome: "OK", rowsWritten: 2, report: { purpose: "recent-sessions", symbols: ["SYNA.L", "SYNB.L"], outcomes: { "SYNA.L": "append:1", "SYNB.L": "append:1" } } });
    expect(after.get(THURSDAY)).toEqual({ close: D(history()[THURSDAY]).toString(), fetchId: audit.id });
    // Every stored close is as it was.
    for (const [date, row] of before) expect(after.get(date)).toEqual(row);
    const listing = await prisma.marketSymbol.findUniqueOrThrow({ where: { id: a.id } });
    expect(fromDbDate(listing.historyTo!)).toBe(THURSDAY);
    // Stamped with the database's time of the write: later than the version it read.
    expect(listing.lastChangedAt.getTime()).toBeGreaterThan(at("2026-12-03T05:00:00Z").getTime());
    expect(listing.lastTopUpAt).toEqual(now);
    // The cron's own fetch time is left alone, so tomorrow's full per-listing fetch still runs.
    expect(listing.lastFetchedAt).toEqual(at("2026-12-03T05:00:00Z"));
    expect(report.changedMarketSymbolIds).toEqual([a.id, b.id].sort());
    expect(await marketDataVersion(prisma)).not.toBe(versionBefore);
    // The quotes come back with their answer's audit row (and are stored as quotes, WP31).
    expect(report.quotes).toHaveLength(1);
    expect(report.quotes[0].fetchId).toBe(audit.id);
    expect(report.quotes[0].quotes.get(a.id)).toMatchObject({ price: String(Number(history()[THURSDAY])), currencyRaw: "GBP", exchangeTimezone: "Europe/London", sessionEnd: at(`${THURSDAY}T${CLOSE}Z`) });
  });

  it("asks for at most twenty listings per request", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 23; i += 1) {
      const symbol = `SYN${String.fromCharCode(65 + i)}.L`;
      ids.push((await storedListing(symbol)).id);
      exchange.set(symbol, history());
    }
    const report = await topUpListings({ prisma, providers: providers(), now: exchange.clock, marketSymbolIds: ids });
    expect(exchange.sparkCalls().map((call) => new URL(call).searchParams.get("symbols")!.split(",").length)).toEqual([20, 3]);
    expect(report).toMatchObject({ requests: 2, appended: 23 });
  });

  it("stores no bar for a session that has not ended and settled", async () => {
    const a = await storedListing("SYNA.L");
    exchange.set("SYNA.L", history());
    for (const [clock, appended] of [
      ["2026-12-03T15:00:00Z", 0],
      ["2026-12-03T16:49:59Z", 0],
      ["2026-12-03T16:50:00Z", 1]
    ] as const) {
      exchange.clock = at(clock);
      const report = await topUpListings({ prisma, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id], gapMs: 0 });
      expect([clock, report.appended, report.fallbacks]).toEqual([clock, appended, []]);
      expect((await closesOf(a.id)).has(THURSDAY)).toBe(appended === 1);
    }
    // The open session's answer was "current": the listing's history stayed at Wednesday until it settled.
    expect(exchange.sparkCalls()).toHaveLength(3);
  });

  it("starts no request inside the gap, whoever made the last one, and two callers at once claim a listing once", async () => {
    const a = await storedListing("SYNA.L");
    const b = await storedListing("SYNB.L");
    exchange.set("SYNA.L", history(STORED_TO));
    exchange.set("SYNB.L", history(STORED_TO));
    // Thursday 15:00: the session is open, nothing new yet.
    exchange.clock = at("2026-12-03T15:00:00Z");
    // B was fetched by the cron (or a prepare step) a quarter of an hour ago.
    await prisma.marketSymbol.update({ where: { id: b.id }, data: { lastFetchedAt: at("2026-12-03T14:45:00Z") } });
    const [first, second] = await Promise.all([
      topUpListings({ prisma, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id, b.id] }),
      topUpListings({ prisma, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id, b.id] })
    ]);
    expect(first.claimed + second.claimed).toBe(1);
    expect(exchange.sparkCalls()).toEqual([`${BASE}/v7/finance/spark?symbols=SYNA.L&range=5d&interval=1d`]);

    // Half an hour later another user opens a page holding both: nothing is due.
    const later = new Date(exchange.clock.getTime() + 30 * 60_000);
    const third = await topUpListings({ prisma, providers: providers(), now: later, marketSymbolIds: [a.id, b.id] });
    expect(third).toMatchObject({ claimed: 0, requests: 0, skipped: 2 });
    expect(exchange.sparkCalls()).toHaveLength(1);

    // Once the gap has passed for both (A was claimed at 15:00), one request asks for both.
    const afterGap = new Date(at("2026-12-03T15:00:00Z").getTime() + TOP_UP_MIN_GAP_MS + 1);
    await topUpListings({ prisma, providers: providers(), now: afterGap, marketSymbolIds: [a.id, b.id] });
    expect(exchange.sparkCalls()[1]).toContain("symbols=SYNA.L,SYNB.L&");
  });

  it("sends nothing for a listing that already holds the last session at a weekend", async () => {
    const a = await storedListing("SYNA.L", { closes: history("2026-12-04") });
    exchange.set("SYNA.L", history("2026-12-04"));
    const report = await topUpListings({ prisma, providers: providers(), now: at("2026-12-06T12:00:00Z"), marketSymbolIds: [a.id] });
    expect(report).toMatchObject({ skipped: 1, claimed: 0, requests: 0 });
    expect(exchange.calls).toEqual([]);
  });

  it("falls back to the per-listing fetch on a revised close, which then decides; the others are appended", async () => {
    const a = await storedListing("SYNA.L");
    const b = await storedListing("SYNB.L");
    const revised = { ...history(), [STORED_TO]: "12.5" };
    exchange.set("SYNA.L", revised);
    exchange.set("SYNB.L", history());
    const report = await topUpListings({ prisma, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id, b.id] });
    expect(report.fallbacks).toEqual([{ symbol: "SYNA.L", reason: "overlap_mismatch" }]);
    expect(report.appended).toBe(1);
    expect(exchange.chartCalls("SYNA.L")).toHaveLength(2); // the incremental fetch saw the revision and refetched in full
    expect(exchange.chartCalls("SYNB.L")).toHaveLength(0);
    const closes = await closesOf(a.id);
    expect(closes.get(STORED_TO)?.close).toBe(D("12.5").toString());
    expect(closes.get(THURSDAY)?.close).toBe(D(history()[THURSDAY]).toString());
    // The fast path wrote nothing for it: its closes come from the chart fetches.
    const audit = await prisma.marketDataFetch.findFirstOrThrow({ where: { requestKey: { startsWith: "spark " } } });
    expect(closes.get(THURSDAY)?.fetchId).not.toBe(audit.id);
    expect(audit.report).toMatchObject({ outcomes: { "SYNA.L": "fallback:overlap_mismatch", "SYNB.L": "append:1" } });
    expect(report.fallbackRun).toMatchObject({ listingsFetched: 2, fullRefetches: ["SYNA.L"] });
    expect(report.changedMarketSymbolIds).toEqual([a.id, b.id].sort());
  });

  it("falls back on a split, a currency change, and a listing the answer leaves out", async () => {
    const split = await storedListing("SYNS.L");
    const currency = await storedListing("SYNC.L");
    const omitted = await storedListing("SYNO.L");
    // A 2-for-1 split on Thursday: the provider adjusts Wednesday's close, so it no longer agrees.
    const splitCloses = { ...history(STORED_TO), [THURSDAY]: "5.2" };
    exchange.set("SYNS.L", splitCloses, { splits: [{ exDate: THURSDAY, numerator: "2", denominator: "1" }] });
    exchange.set("SYNC.L", history(), { currency: "GBp" });
    exchange.set("SYNO.L", history());
    exchange.sparkOmits.add("SYNO.L");
    const report = await topUpListings({ prisma, providers: providers(), now: exchange.clock, marketSymbolIds: [split.id, currency.id, omitted.id] });
    expect(new Map(report.fallbacks.map((entry) => [entry.symbol, entry.reason]))).toEqual(
      new Map([
        ["SYNS.L", "overlap_mismatch"],
        ["SYNC.L", "currency_differs"],
        ["SYNO.L", "not_in_answer"]
      ])
    );
    expect(report.appended).toBe(0);
    // The per-listing fetch stored the split and the un-adjusted closes.
    const splits = await prisma.marketSplit.findMany({ where: { marketSymbolId: split.id } });
    expect(splits.map((row) => [fromDbDate(row.exDate), row.numerator.toString(), row.denominator.toString()])).toEqual([[THURSDAY, "2", "1"]]);
    const splitStored = await closesOf(split.id);
    expect(splitStored.get(STORED_TO)?.close).toBe(D(history(STORED_TO)[STORED_TO]).toString());
    expect(splitStored.get(THURSDAY)?.close).toBe(D("5.2").toString());
    // It wrote the currency the provider now states.
    expect(await prisma.marketSymbol.findUniqueOrThrow({ where: { id: currency.id }, select: { providerCurrencyRaw: true } })).toEqual({ providerCurrencyRaw: "GBp" });
    expect((await closesOf(omitted.id)).has(THURSDAY)).toBe(true);
  });

  it("stops at a rate limit, writes no close, and leaves the listings claimed for the gap", async () => {
    const a = await storedListing("SYNA.L");
    exchange.set("SYNA.L", history());
    exchange.sparkStatus = 429;
    const report = await topUpListings({ prisma, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id] });
    expect(report).toMatchObject({ rateLimited: true, appended: 0, fx: null, fallbacks: [] });
    expect(exchange.chartCalls()).toEqual([]);
    expect(fxCalls).toBe(0);
    expect((await closesOf(a.id)).has(THURSDAY)).toBe(false);
    expect(await prisma.marketDataFetch.count({ where: { requestKey: "spark SYNA.L", outcome: MarketDataFetchOutcome.RATE_LIMITED } })).toBe(1);
    expect((await prisma.marketSymbol.findUniqueOrThrow({ where: { id: a.id } })).lastTopUpAt).toEqual(exchange.clock);
  });

  it("fills FX once per gap, whoever filled it", async () => {
    const a = await storedListing("SYNA.L");
    exchange.set("SYNA.L", history());
    const first = await topUpListings({ prisma, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id] });
    expect(fxCalls).toBe(1);
    expect(first.fx?.rowsWritten).toBeGreaterThan(0);
    const soon = new Date(exchange.clock.getTime() + 10 * 60_000);
    const second = await topUpListings({ prisma, providers: providers(), now: soon, marketSymbolIds: [a.id] });
    expect(fxCalls).toBe(1);
    expect(second.fx).toBeNull();
    const later = new Date(exchange.clock.getTime() + TOP_UP_MIN_GAP_MS + 1);
    await topUpListings({ prisma, providers: providers(), now: later, marketSymbolIds: [a.id] });
    expect(fxCalls).toBe(2);
  });
});

describe.sequential("what the review found (WP30)", () => {
  const changedAt = async (id: string) => (await prisma.marketSymbol.findUniqueOrThrow({ where: { id } })).lastChangedAt;

  it("stores no bar of an unfinished session through the fallback when the answer names no trading period", async () => {
    const a = await storedListing("SYNA.L");
    exchange.set("SYNA.L", history());
    exchange.noTradingPeriod = true;
    // Thursday 15:00 in London: Thursday's bar is the session in progress.
    exchange.clock = at("2026-12-03T15:00:00Z");
    const open = await topUpListings({ prisma, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id], gapMs: 0, fx: false });
    expect(open.fallbacks).toEqual([{ symbol: "SYNA.L", reason: "session_unknown" }]);
    expect(exchange.chartCalls("SYNA.L")).toHaveLength(1);
    expect(open.fallbackRun).toMatchObject({ listingsFetched: 1, rowsWritten: 0, fullRefetches: [] });
    expect((await closesOf(a.id)).has(THURSDAY)).toBe(false);
    expect(fromDbDate((await prisma.marketSymbol.findUniqueOrThrow({ where: { id: a.id } })).historyTo!)).toBe(STORED_TO);

    // Thursday has ended in London, but nothing says how long its session was: the bar (stamped
    // 08:00) is finished only a day and the settle time after its own instant.
    exchange.clock = at("2026-12-04T00:20:00Z");
    await topUpListings({ prisma, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id], gapMs: 0, fx: false });
    expect((await closesOf(a.id)).has(THURSDAY)).toBe(false);
    exchange.clock = at("2026-12-04T08:19:59Z");
    await topUpListings({ prisma, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id], gapMs: 0, fx: false });
    expect((await closesOf(a.id)).has(THURSDAY)).toBe(false);
    exchange.clock = at("2026-12-04T08:20:00Z");
    await topUpListings({ prisma, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id], gapMs: 0, fx: false });
    expect((await closesOf(a.id)).get(THURSDAY)?.close).toBe(D(history()[THURSDAY]).toString());
  });

  it("a full fetch whose request started before a top-up published is discarded, and the newer close stays", async () => {
    const a = await storedListing("SYNA.L");
    exchange.set("SYNA.L", history());
    const hold = exchange.hold("chart");
    const full = fetchListingsNow({ prisma, providers: providers(), now: exchange.clock, ids: [a.id], transactions: { timeout: 30_000, maxWait: 5_000 } });
    await hold.arrived;
    // While its answer is on the way, the provider revises Thursday and a top-up publishes it.
    exchange.set("SYNA.L", { ...history(), [THURSDAY]: "10.6" });
    const top = await topUpListings({ prisma, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id], gapMs: 0, fx: false });
    expect(top).toMatchObject({ appended: 1, fallbacks: [] });
    const published = await changedAt(a.id);
    hold.release();
    const run = await full;
    expect(run).toMatchObject({ superseded: ["SYNA.L"], rowsWritten: 0, changedMarketSymbolIds: [] });
    const closes = await closesOf(a.id);
    const spark = await prisma.marketDataFetch.findFirstOrThrow({ where: { requestKey: { startsWith: "spark " } } });
    expect(closes.get(THURSDAY)).toEqual({ close: D("10.6").toString(), fetchId: spark.id });
    // The version never goes back: the discarded answer wrote nothing to the listing.
    expect(await changedAt(a.id)).toEqual(published);
    const audit = await prisma.marketDataFetch.findFirstOrThrow({ where: { marketSymbolId: a.id, startedAt: { gte: at("2026-12-02T00:00:00Z") } } });
    expect(audit).toMatchObject({ rowsWritten: 0, report: { action: "superseded: another writer published since this request started" } });
    // It stays due: the next full fetch finds Thursday as the top-up stored it.
    expect((await prisma.marketSymbol.findUniqueOrThrow({ where: { id: a.id } })).lastFetchedAt).toEqual(at("2026-12-03T05:00:00Z"));
  });

  // The full fetch here also moves `historyTo`, which the top-up compared before WP30's review, so
  // this test does not reach the version comparison; the next test does (a revision that leaves
  // `historyTo` where it was).
  it("a top-up whose request started before a full fetch published is discarded, and the newer close stays", async () => {
    const a = await storedListing("SYNA.L");
    exchange.set("SYNA.L", history());
    const hold = exchange.hold("spark");
    const top = topUpListings({ prisma, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id], gapMs: 0, fx: false });
    await hold.arrived;
    exchange.set("SYNA.L", { ...history(), [THURSDAY]: "10.6" });
    const run = await fetchListingsNow({ prisma, providers: providers(), now: exchange.clock, ids: [a.id] });
    expect(run).toMatchObject({ superseded: [], rowsWritten: 1 });
    const published = await changedAt(a.id);
    hold.release();
    const report = await top;
    expect(report).toMatchObject({ appended: 0, rowsWritten: 0, changedMarketSymbolIds: [] });
    const spark = await prisma.marketDataFetch.findFirstOrThrow({ where: { requestKey: { startsWith: "spark " } } });
    expect(spark).toMatchObject({ rowsWritten: 0, report: { outcomes: { "SYNA.L": "superseded" } } });
    const closes = await closesOf(a.id);
    expect(closes.get(THURSDAY)?.close).toBe(D("10.6").toString());
    expect(closes.get(THURSDAY)?.fetchId).not.toBe(spark.id);
    expect(await changedAt(a.id)).toEqual(published);
  });

  it("a revision published between the top-up's read of the stored closes and its lock supersedes the answer", async () => {
    const a = await storedListing("SYNA.L");
    exchange.set("SYNA.L", history());
    // Just after the top-up reads the stored closes its decision compares, a full fetch publishes a
    // revised Wednesday. The listing's history still ends on Wednesday: only the version moved.
    let revised = false;
    const revisedMeanwhile = new Proxy(prisma, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (key !== "marketPrice") return typeof value === "function" ? (value as (...rest: unknown[]) => unknown).bind(target) : value;
        return new Proxy(value as object, {
          get(model, method) {
            const fn = Reflect.get(model, method) as unknown;
            if (method !== "findMany" || typeof fn !== "function") return typeof fn === "function" ? (fn as (...rest: unknown[]) => unknown).bind(model) : fn;
            return async (...args: unknown[]) => {
              const rows = await (fn as (...rest: unknown[]) => Promise<unknown>).apply(model, args);
              if (!revised) {
                revised = true;
                exchange.set("SYNA.L", { ...history(STORED_TO), [STORED_TO]: "10.9" });
                const run = await fetchListingsNow({ prisma, providers: providers(), now: exchange.clock, ids: [a.id] });
                expect(run).toMatchObject({ fullRefetches: ["SYNA.L"], superseded: [] });
              }
              return rows;
            };
          }
        });
      }
    });
    const report = await topUpListings({ prisma: revisedMeanwhile, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id], gapMs: 0, fx: false });
    expect(revised).toBe(true);
    expect(report).toMatchObject({ appended: 0, rowsWritten: 0, fallbacks: [] });
    const spark = await prisma.marketDataFetch.findFirstOrThrow({ where: { requestKey: { startsWith: "spark " } } });
    expect(spark.report).toMatchObject({ outcomes: { "SYNA.L": "superseded" } });
    // Thursday was not appended onto a Wednesday the answer no longer agrees with.
    const closes = await closesOf(a.id);
    expect(closes.get(STORED_TO)?.close).toBe(D("10.9").toString());
    expect(closes.has(THURSDAY)).toBe(false);
  });

  it("the claim skips a listing another writer holds instead of waiting for it", async () => {
    const a = await storedListing("SYNA.L");
    const b = await storedListing("SYNB.L");
    exchange.set("SYNA.L", history());
    exchange.set("SYNB.L", history());
    let held!: () => void;
    let finish!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const done = new Promise<void>((resolve) => (finish = resolve));
    // Another writer's transaction holds A's row (as a fetch's publication does).
    const writer = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw(Prisma.sql`SELECT id FROM "MarketSymbol" WHERE id = ${a.id} FOR UPDATE`);
        held();
        await done;
      },
      { timeout: 60_000, maxWait: 5_000 }
    );
    await holding;
    const started = Date.now();
    const report = await topUpListings({ prisma, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id, b.id], gapMs: 0, fx: false });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(report).toMatchObject({ claimed: 1, appended: 1 });
    expect(exchange.sparkCalls()).toEqual([`${BASE}/v7/finance/spark?symbols=SYNB.L&range=5d&interval=1d`]);
    finish();
    await writer;
    // A was left as the other writer leaves it: unclaimed, due at the next open.
    expect((await prisma.marketSymbol.findUniqueOrThrow({ where: { id: a.id } })).lastTopUpAt).toBeNull();
  });

  it("starts no request when the claim used up the budget, and gives the claims back", async () => {
    const a = await storedListing("SYNA.L");
    const b = await storedListing("SYNB.L");
    exchange.set("SYNA.L", history());
    exchange.set("SYNB.L", history());
    let clockMs = 0;
    const budget = timeBudget(20_000, { reserveMs: 4_000, now: () => clockMs });
    // The claim statement takes two minutes (a slow pool, a slow database).
    const slowClaims = new Proxy(prisma, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (key !== "$queryRaw" || typeof value !== "function") return typeof value === "function" ? (value as (...rest: unknown[]) => unknown).bind(target) : value;
        return async (...args: unknown[]) => {
          const result = await (value as (...rest: unknown[]) => Promise<unknown>).apply(target, args);
          if (/SET "lastTopUpAt" = /.test((args[0] as { sql?: string }).sql ?? "")) clockMs += 120_000;
          return result;
        };
      }
    });
    const report = await topUpListings({ prisma: slowClaims, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id, b.id], budget });
    expect(report).toMatchObject({ claimed: 2, requests: 0, appended: 0, budgetExhausted: true, fx: null });
    expect(exchange.calls).toEqual([]);
    expect(fxCalls).toBe(0);
    for (const id of [a.id, b.id]) expect((await prisma.marketSymbol.findUniqueOrThrow({ where: { id } })).lastTopUpAt).toBeNull();
  });
});

describe.sequential("what the second reading found (WP30)", () => {
  /** The test client, with every interactive transaction's audit inserts held at a barrier until `parties` have arrived or `waitMs` passed. */
  function auditInsertsMeet(parties: number, waitMs: number): PrismaClient {
    let arrived = 0;
    let all!: () => void;
    const met = new Promise<void>((resolve) => (all = resolve));
    const arrive = async () => {
      arrived += 1;
      if (arrived >= parties) all();
      await Promise.race([met, new Promise((resolve) => setTimeout(resolve, waitMs))]);
    };
    const bind = (target: object, value: unknown) => (typeof value === "function" ? (value as (...rest: unknown[]) => unknown).bind(target) : value);
    const wrapTx = (tx: object) =>
      new Proxy(tx, {
        get(target, key) {
          const value = Reflect.get(target, key) as unknown;
          if (key !== "marketDataFetch") return bind(target, value);
          return new Proxy(value as object, {
            get(model, method) {
              const fn = Reflect.get(model, method) as unknown;
              if (method !== "create") return bind(model, fn);
              return async (...args: unknown[]) => {
                const row = await (fn as (...rest: unknown[]) => Promise<unknown>).apply(model, args);
                await arrive();
                return row;
              };
            }
          });
        }
      });
    return new Proxy(prisma, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (key !== "$transaction") return bind(target, value);
        return (arg: unknown, options?: unknown) =>
          typeof arg === "function"
            ? (target.$transaction as (...rest: unknown[]) => unknown)((tx: object) => (arg as (tx: object) => unknown)(wrapTx(tx)), options)
            : (target.$transaction as (...rest: unknown[]) => unknown)(arg, options);
      }
    });
  }

  it("a historical backfill that loses publication to a top-up gets no coverage, and stays pending", async () => {
    const a = await storedListing("SYNA.L");
    // The listing's history starts in October; a holder now needs it from June.
    const early = Object.fromEntries(weekdays("2026-05-01", "2026-09-30").map((day) => [day, "9.5"]));
    exchange.set("SYNA.L", { ...early, ...history() });
    await prisma.instrumentMarketLink.update({ where: { instrumentId: a.instrument.id }, data: { neededFrom: toDbDate("2026-06-01") } });
    const periodStart = (call: string) => new Date(Number(new URL(call).searchParams.get("period1")) * 1_000).toISOString().slice(0, 10);

    const hold = exchange.hold("chart");
    const backfill = fetchListingsNow({ prisma, providers: providers(), now: exchange.clock, ids: [a.id], transactions: { timeout: 30_000, maxWait: 5_000 } });
    await hold.arrived;
    expect(periodStart(exchange.chartCalls("SYNA.L")[0]) < "2026-06-01").toBe(true);
    // While the backfill's answer is on the way, a top-up publishes Thursday.
    expect(await topUpListings({ prisma, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id], gapMs: 0, fx: false })).toMatchObject({ appended: 1 });
    hold.release();
    expect(await backfill).toMatchObject({ superseded: ["SYNA.L"], rowsWritten: 0 });

    // Its audit row is kept, and claims no history: the latest full fetch is still October's.
    const audits = await prisma.marketDataFetch.findMany({ where: { marketSymbolId: a.id, startedAt: { gte: at("2026-12-02T00:00:00Z") } } });
    expect(audits.map((row) => [row.outcome, row.isFullHistory, (row.report as { superseded?: boolean }).superseded])).toEqual([[MarketDataFetchOutcome.OK, false, true]]);
    expect(await lastFullFetchFrom(prisma, a.id)).toBe("2026-10-01");
    expect([...(await closesOf(a.id)).keys()][0]).toBe("2026-10-01");

    // The next fetch still backfills from before June.
    const next = await fetchListingsNow({ prisma, providers: providers(), now: exchange.clock, ids: [a.id] });
    expect(next).toMatchObject({ superseded: [] });
    expect(periodStart(exchange.chartCalls("SYNA.L")[1]) < "2026-06-01").toBe(true);
    expect([...(await closesOf(a.id)).keys()][0] < "2026-06-01").toBe(true);
    expect((await lastFullFetchFrom(prisma, a.id))! < "2026-06-01").toBe(true);
  });

  it("two fetches of one listing publishing at once do not deadlock: one publishes, the other is superseded", async () => {
    const a = await storedListing("SYNA.L");
    exchange.set("SYNA.L", history());
    // Each fetch's transaction waits after inserting its audit row until the other's has too (or
    // 1.5 s): with the publication lock taken after that insert, both would hold the foreign
    // key's KEY SHARE lock and then each wait for the other's.
    const client = auditInsertsMeet(2, 1_500);
    const runs = await Promise.all([1, 2].map(() => fetchListingsNow({ prisma: client, providers: providers(), now: exchange.clock, ids: [a.id] })));
    expect(runs.flatMap((run) => run.failures)).toEqual([]);
    expect(runs.flatMap((run) => run.superseded)).toEqual(["SYNA.L"]);
    expect(runs.reduce((sum, run) => sum + run.rowsWritten, 0)).toBe(1);
    expect((await closesOf(a.id)).get(THURSDAY)?.close).toBe(D(history()[THURSDAY]).toString());
  });

  it("sends no FX request when FX planning used up the budget", async () => {
    const a = await storedListing("SYNA.L");
    exchange.set("SYNA.L", history());
    let clockMs = 0;
    const budget = timeBudget(20_000, { reserveMs: 4_000, now: () => clockMs });
    // FX planning's reads take two minutes; the budget had time when FX started.
    const slowPlanning = new Proxy(prisma, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        const bound = typeof value === "function" ? (value as (...rest: unknown[]) => unknown).bind(target) : value;
        if (key !== "fxRate") return bound;
        return new Proxy(value as object, {
          get(model, method) {
            const fn = Reflect.get(model, method) as unknown;
            if (method !== "groupBy" || typeof fn !== "function") return typeof fn === "function" ? (fn as (...rest: unknown[]) => unknown).bind(model) : fn;
            return async (...args: unknown[]) => {
              const rows = await (fn as (...rest: unknown[]) => Promise<unknown>).apply(model, args);
              clockMs += 120_000;
              return rows;
            };
          }
        });
      }
    });
    const report = await topUpListings({ prisma: slowPlanning, providers: providers(), now: exchange.clock, marketSymbolIds: [], budget });
    expect(fxCalls).toBe(0);
    expect(report).toMatchObject({ budgetExhausted: true, fx: { budgetExhausted: true, rowsWritten: 0 } });
    expect(a.id).toBeTruthy();
  });
});

describe.sequential("the refresh a user's page opens", () => {
  it("tops up exactly the user's listings, leaves the valuation stale, and the rebuild prices the new session", async () => {
    const { user, vault } = await createVaultUser(prisma, { email: "top-up-owner@example.test" });
    const institution = await prisma.institution.upsert({ where: { slug: "top-up-broker" }, create: { slug: "top-up-broker", name: "Top-up Broker" }, update: {} });
    const account = await seedAccount(prisma, vault, { institutionSlug: institution.slug, name: "Synthetic ISA", currency: "GBP", durableKey: "top-up" });
    const held = await storedListing("SYNA.L");
    const chosenFor = await storedListing("SYNB.L");
    const chosen = await storedListing("SYNC.L");
    const other = await storedListing("SYND.L");
    for (const symbol of ["SYNA.L", "SYNB.L", "SYNC.L", "SYND.L"]) exchange.set(symbol, history());
    await seedTransaction(prisma, vault, { accountId: account.id, source: TransactionSource.MANUAL, type: TransactionType.DEPOSIT, tradeDate: at("2026-11-02T09:00:00Z"), currency: "GBP", amount: "1000", dedupKey: "top-up-0" });
    for (const [n, instrument] of [held.instrument, chosenFor.instrument].entries()) {
      await seedTransaction(prisma, vault, { accountId: account.id, instrumentId: instrument.id, source: TransactionSource.MANUAL, type: TransactionType.BUY, tradeDate: at("2026-11-03T10:00:00Z"), currency: "GBP", quantity: "10", price: "10.2", amount: "-102", dedupKey: `top-up-${n + 1}` });
    }
    // The user prices SYNB's instrument from SYNC.L instead of its shared link.
    await saveListingChoice(prisma, vault, { instrumentId: chosenFor.instrument.id, choice: { kind: "LISTING", provider: "yahoo", symbol: "SYNC.L" }, origin: "LOOKUP", checkAtChoice: "PASSED", chosenAt: new Date(), expectedRevision: null });

    const instrumentIds = await loadLedgerInstrumentIds(prisma, vault);
    expect(instrumentIds).toEqual([held.instrument.id, chosenFor.instrument.id].sort());
    const scope = await openRefreshScope(prisma, instrumentIds, await loadListingChoices(prisma, vault, instrumentIds));
    const benchmarks = (await prisma.benchmark.findMany({ select: { marketSymbolId: true } })).map((row) => row.marketSymbolId);
    expect(scope).toEqual([held.id, chosenFor.id, chosen.id, ...benchmarks].sort());
    expect(scope).not.toContain(other.id);
    expect(await mayHavePendingInstruments(prisma, instrumentIds, exchange.clock)).toBe(false);

    const built = await rebuildValuation(prisma, vault, { now: exchange.clock });
    expect(built.status).toBe("BUILT");
    expect((await getValuationState(prisma, vault, { now: exchange.clock })).isCurrent).toBe(true);

    const run = await refreshOnOpen({ prisma, providers: providers(), now: () => exchange.clock, clock: () => 0 }, scope);
    expect(run.status).toBe("COMPLETE");
    if (!("report" in run)) throw new Error("expected a report");
    // The benchmarks have no history here: a backfill is the prepare step's, not the top-up's.
    expect(run.report).toMatchObject({ listings: scope.length, claimed: 3, appended: 3, skipped: benchmarks.length });
    expect((await closesOf(other.id)).has(THURSDAY)).toBe(false);
    expect((await getValuationState(prisma, vault, { now: exchange.clock })).isCurrent).toBe(false);

    const rebuilt = await rebuildValuation(prisma, vault, { now: exchange.clock });
    expect(rebuilt.status).toBe("BUILT");
    const blobs = await readSnapshotBlobs(prisma, vault, rebuilt.runId!);
    const thursday = decodeAllRows(blobs!).positionDays.filter((row) => row.date === THURSDAY && row.instrumentId === held.instrument.id);
    expect(thursday).toHaveLength(1);
    expect(thursday[0].priceSource).toBe("MARKET");
    expect(thursday[0].price?.toString()).toBe(D(history()[THURSDAY]).toString());
    expect(user.id).toBeTruthy();
  });
});

describe.sequential("live quotes and rates in the top-up (WP31)", () => {
  /** Thursday 15:00: London's session is open, the quote is Thursday's latest trade. */
  const OPEN_SESSION = at("2026-12-03T15:00:00Z");
  const sparkSymbols = (i: number) => new URL(exchange.sparkCalls()[i]).searchParams.get("symbols")!.split(",");

  it("asks for every needed pair beside the listings, stores the quote and the live rates, and asks nothing more inside the gap", async () => {
    const a = await storedListing("SYNA.L");
    exchange.set("SYNA.L", history());
    exchange.pairs.set("EURGBP=X", "0.8512");
    // A currency some other user's ledger needs: asked too, so the request says nothing about this user.
    await prisma.fxCurrencyNeed.create({ data: { currency: "USD", neededFrom: toDbDate("2026-11-01") } });
    exchange.clock = OPEN_SESSION;

    const report = await topUpListings({ prisma, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id], trigger: "open" });
    // Pairs first, then listings, in one request.
    expect(sparkSymbols(0)).toEqual(["EURGBP=X", "EURUSD=X", "SYNA.L"]);
    expect(report).toMatchObject({ claimed: 1, requests: 1, pairs: 2, pairsClaimed: 2, quotesStored: 1, quotesChanged: 1, ratesStored: 1, ratesChanged: 1, appended: 0 });
    expect(refreshStatus(report)).toBe("UPDATED");
    const quote = await prisma.marketQuote.findUniqueOrThrow({ where: { marketSymbolId: a.id } });
    expect(quote.price.toString()).toBe(D(history()[THURSDAY]).toString());
    expect(quote).toMatchObject({ currencyRaw: "GBP", quotedAt: OPEN_SESSION, sessionEnd: at(`${THURSDAY}T${CLOSE}Z`), delayed: false });
    expect(fromDbDate(quote.sessionDate)).toBe(THURSDAY);
    const gbp = await prisma.liveFxRate.findUniqueOrThrow({ where: { quote: "GBP" } });
    expect(gbp.rate.toString()).toBe("0.8512");
    // Neither reaches the closes or the daily rates.
    expect((await closesOf(a.id)).has(THURSDAY)).toBe(false);
    expect(await prisma.fxRate.count({ where: { date: toDbDate(THURSDAY), quote: "GBP", rate: "0.8512" } })).toBe(0);

    // Two minutes later: inside the page-open gap nothing is asked; a press of refresh asks again.
    const twoMinutes = new Date(OPEN_SESSION.getTime() + 120_000);
    const inside = await topUpListings({ prisma, providers: providers(), now: twoMinutes, marketSymbolIds: [a.id], trigger: "open" });
    expect(inside).toMatchObject({ requests: 0, claimed: 0, pairsClaimed: 0 });
    expect(refreshStatus(inside)).toBe("NOTHING_NEW");
    exchange.clock = twoMinutes;
    const pressed = await topUpListings({ prisma, providers: providers(), now: twoMinutes, marketSymbolIds: [a.id], trigger: "manual" });
    expect(pressed).toMatchObject({ requests: 1, claimed: 1 });
    // The unknown USD pair rides along with the listing; GBP answered and is asked again after its minute.
    expect(sparkSymbols(1)).toEqual(["EURGBP=X", "EURUSD=X", "SYNA.L"]);
    const again = await topUpListings({ prisma, providers: providers(), now: new Date(twoMinutes.getTime() + 30_000), marketSymbolIds: [a.id], trigger: "manual" });
    expect(again).toMatchObject({ requests: 0 });
    expect(refreshStatus(again)).toBe("NOTHING_NEW");
    expect(exchange.sparkCalls()).toHaveLength(2);
  });

  it("asks every pair once with twenty or more needed currencies and no stored pair rows, each beside a listing", async () => {
    const a = await storedListing("SYNA.L");
    const b = await storedListing("SYNB.L");
    exchange.set("SYNA.L", history());
    exchange.set("SYNB.L", history());
    // GBP and 21 other currencies some ledger needs: 22 pairs, none stored yet.
    const others = Array.from({ length: 21 }, (_, i) => `Q${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`);
    await prisma.fxCurrencyNeed.createMany({ data: others.map((currency) => ({ currency, neededFrom: toDbDate("2026-11-01") })) });
    const needed = ["GBP", ...others].sort();
    for (const currency of needed) exchange.pairs.set(`EUR${currency}=X`, "1.25");
    exchange.clock = OPEN_SESSION;

    const report = await topUpListings({ prisma, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id, b.id], trigger: "open" });
    const calls = exchange.sparkCalls().map((_, i) => sparkSymbols(i));
    expect(calls.length).toBe(2);
    for (const symbols of calls) {
      expect(symbols.length).toBeLessThanOrEqual(20);
      expect(symbols.some((symbol) => symbol.endsWith(".L"))).toBe(true);
    }
    expect(calls.flat().filter((symbol) => symbol.endsWith("=X")).sort()).toEqual(needed.map((currency) => `EUR${currency}=X`));
    expect(report).toMatchObject({ claimed: 2, pairs: 22, pairsClaimed: 22, ratesStored: 22 });
    expect((await prisma.liveFxRate.findMany({ select: { quote: true } })).map((row) => row.quote).sort()).toEqual(needed);
  });

  it("stores the valid quotes, rates, and closes of an answer in which one quote and one rate have an out-of-range time", async () => {
    const a = await storedListing("SYNA.L");
    const b = await storedListing("SYNB.L");
    exchange.set("SYNA.L", history());
    exchange.set("SYNB.L", history());
    await prisma.fxCurrencyNeed.create({ data: { currency: "USD", neededFrom: toDbDate("2026-11-01") } });
    exchange.pairs.set("EURGBP=X", "0.8512");
    exchange.pairs.set("EURUSD=X", "1.0563");
    // Finite, but past JavaScript's date range: an invalid Date that would throw when stored.
    exchange.sparkMeta.set("SYNB.L", { regularMarketTime: 1e20 });
    exchange.sparkMeta.set("EURUSD=X", { regularMarketTime: 1e20, currentTradingPeriod: { regular: { start: -1e20, end: 1e20 } } });
    // Thursday 17:00: Thursday's session has settled, so its close is appended.
    exchange.clock = at("2026-12-03T17:00:00Z");

    const report = await topUpListings({ prisma, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id, b.id], trigger: "open" });
    expect(report).toMatchObject({ requests: 1, appended: 2, quotesStored: 1, ratesStored: 1 });
    expect((await closesOf(a.id)).get(THURSDAY)?.close).toBe(D(history()[THURSDAY]).toString());
    expect((await closesOf(b.id)).get(THURSDAY)?.close).toBe(D(history()[THURSDAY]).toString());
    expect(await prisma.marketQuote.findUnique({ where: { marketSymbolId: a.id } })).not.toBeNull();
    expect(await prisma.marketQuote.findUnique({ where: { marketSymbolId: b.id } })).toBeNull();
    expect((await prisma.liveFxRate.findUniqueOrThrow({ where: { quote: "GBP" } })).rate.toString()).toBe("0.8512");
    expect(await prisma.liveFxRate.findUnique({ where: { quote: "USD" } })).toBeNull();
  });

  it("stores the valid closes, quotes, and rates of an answer in which one close is too large for its column, and sends that listing to its full fetch", async () => {
    const a = await storedListing("SYNA.L");
    // Fourteen integer digits fit numeric(24,10); the next close, 1e14, does not, though it moves under the suspect ratio.
    const large = Object.fromEntries(Object.keys(history(STORED_TO)).map((day) => [day, "90000000000000"]));
    const b = await storedListing("SYNB.L", { closes: large });
    exchange.set("SYNA.L", history());
    exchange.set("SYNB.L", { ...large, [THURSDAY]: "100000000000000" });
    exchange.pairs.set("EURGBP=X", "0.8512");
    exchange.clock = at("2026-12-03T17:00:00Z");

    const report = await topUpListings({ prisma, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id, b.id], trigger: "open" });
    expect(report).toMatchObject({ requests: 1, appended: 1, quotesStored: 1, ratesStored: 1 });
    expect(report.fallbacks).toEqual([{ symbol: "SYNB.L", reason: "missing_close" }]);
    expect(report.quoteDrops.BAD_PRICE).toBe(1);
    expect((await closesOf(a.id)).get(THURSDAY)?.close).toBe(D(history()[THURSDAY]).toString());
    expect(await prisma.marketQuote.findUnique({ where: { marketSymbolId: a.id } })).not.toBeNull();
    expect((await prisma.liveFxRate.findUniqueOrThrow({ where: { quote: "GBP" } })).rate.toString()).toBe("0.8512");
    // The full fetch stores nothing it cannot hold, and fails on nothing: B keeps its stored history.
    expect(report.fallbackRun).toMatchObject({ listingsFetched: 1, failures: [] });
    expect((await closesOf(b.id)).has(THURSDAY)).toBe(false);
    expect(fromDbDate((await prisma.marketSymbol.findUniqueOrThrow({ where: { id: b.id } })).historyTo!)).toBe(STORED_TO);
  });

  it("reaches a row-less pair past the first nineteen in a later refresh when only one listing can be claimed", async () => {
    const a = await storedListing("SYNA.L");
    exchange.set("SYNA.L", history());
    // GBP and 20 other currencies, none of which the provider knows: no pair ever gets a row.
    const others = Array.from({ length: 20 }, (_, i) => `Q${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`);
    await prisma.fxCurrencyNeed.createMany({ data: others.map((currency) => ({ currency, neededFrom: toDbDate("2026-11-01") })) });
    const needed = ["GBP", ...others].sort().map((currency) => `EUR${currency}=X`);
    exchange.clock = OPEN_SESSION;

    await topUpListings({ prisma, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id], trigger: "manual" });
    // After the manual gap, the listing is claimed again; the spare places go to the pairs after the last ones.
    exchange.clock = new Date(OPEN_SESSION.getTime() + 61_000);
    await topUpListings({ prisma, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id], trigger: "manual" });
    const first = sparkSymbols(0).filter((symbol) => symbol.endsWith("=X"));
    const second = sparkSymbols(1).filter((symbol) => symbol.endsWith("=X"));
    expect(first).toHaveLength(19);
    expect(second).toHaveLength(19);
    expect(new Set([...first, ...second])).toEqual(new Set(needed));
    expect(await prisma.liveFxRate.count()).toBe(0);
  });

  it("never asks for a pair the provider does not know on its own", async () => {
    const a = await storedListing("SYNA.L");
    exchange.set("SYNA.L", history());
    exchange.clock = OPEN_SESSION;
    await topUpListings({ prisma, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id], trigger: "manual" });
    expect(exchange.sparkCalls()).toHaveLength(1);
    // A minute later the listing is in its gap only for page opens; with the listing claimed by another
    // request just now, a press asks for nothing, though the GBP pair has no row.
    await prisma.marketSymbol.update({ where: { id: a.id }, data: { lastTopUpAt: new Date(OPEN_SESSION.getTime() + 50_000) } });
    const report = await topUpListings({ prisma, providers: providers(), now: new Date(OPEN_SESSION.getTime() + 60_000), marketSymbolIds: [a.id], trigger: "manual" });
    expect(report).toMatchObject({ requests: 0, pairsClaimed: 0 });
    expect(exchange.sparkCalls()).toHaveLength(1);
  });

  it("gives the pairs' claims back when the claims used up the budget, never waiting for a pair another writer holds", async () => {
    const a = await storedListing("SYNA.L");
    exchange.set("SYNA.L", history());
    exchange.clock = OPEN_SESSION;
    await prisma.fxCurrencyNeed.create({ data: { currency: "USD", neededFrom: toDbDate("2026-11-01") } });
    const asked = new Date(OPEN_SESSION.getTime() - 10 * 60_000);
    for (const [quote, rate] of [["GBP", "0.85"], ["USD", "1.06"]] as const) {
      await prisma.liveFxRate.create({ data: { quote, rate, quotedAt: asked, sessionEnd: at(`${THURSDAY}T23:59:00Z`), fetchedAt: asked } });
    }
    let clockMs = 0;
    const budget = timeBudget(20_000, { reserveMs: 4_000, now: () => clockMs });
    // After the pairs' claim another refresh's transaction holds the USD row, and the claim took two minutes.
    let releaseHold!: () => void;
    const held = new Promise<void>((resolve) => (releaseHold = resolve));
    let holding: Promise<unknown> | null = null;
    const slowClaims = new Proxy(prisma, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (key !== "$queryRaw" || typeof value !== "function") return typeof value === "function" ? (value as (...rest: unknown[]) => unknown).bind(target) : value;
        return async (...args: unknown[]) => {
          const result = await (value as (...rest: unknown[]) => Promise<unknown>).apply(target, args);
          if (/UPDATE "LiveFxRate" AS r SET "fetchedAt" = /.test((args[0] as { sql?: string }).sql ?? "")) {
            clockMs += 120_000;
            let locked!: () => void;
            const lockTaken = new Promise<void>((resolve) => (locked = resolve));
            holding = prisma.$transaction(async (tx) => {
              await tx.$queryRaw`SELECT 1 FROM "LiveFxRate" WHERE "quote" = 'USD' FOR UPDATE`;
              locked();
              await held;
            }, { timeout: 60_000 });
            await lockTaken;
          }
          return result;
        };
      }
    });
    try {
      const report = await topUpListings({ prisma: slowClaims, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id], trigger: "open", budget });
      expect(report).toMatchObject({ claimed: 1, requests: 0, pairsClaimed: 0, budgetExhausted: true });
    } finally {
      releaseHold();
      await holding;
    }
    expect(exchange.sparkCalls()).toEqual([]);
    expect((await prisma.marketSymbol.findUniqueOrThrow({ where: { id: a.id } })).lastTopUpAt).toBeNull();
    // GBP is given back; USD, held by the other writer, keeps its claim for the gap.
    expect((await prisma.liveFxRate.findUniqueOrThrow({ where: { quote: "GBP" } })).fetchedAt).toEqual(asked);
    expect((await prisma.liveFxRate.findUniqueOrThrow({ where: { quote: "USD" } })).fetchedAt).toEqual(OPEN_SESSION);
  });

  it("reports a rate limit as RATE_LIMITED and stores nothing", async () => {
    const a = await storedListing("SYNA.L");
    exchange.set("SYNA.L", history());
    exchange.pairs.set("EURGBP=X", "0.8512");
    exchange.clock = OPEN_SESSION;
    exchange.sparkStatus = 429;
    const report = await topUpListings({ prisma, providers: providers(), now: exchange.clock, marketSymbolIds: [a.id], trigger: "manual" });
    expect(refreshStatus(report)).toBe("RATE_LIMITED");
    expect(await prisma.marketQuote.count()).toBe(0);
    expect(await prisma.liveFxRate.count()).toBe(0);
  });

  it("the scheduled refresh writes neither quotes nor live rates", async () => {
    const a = await storedListing("SYNA.L");
    exchange.set("SYNA.L", history());
    exchange.pairs.set("EURGBP=X", "0.8512");
    exchange.clock = at("2026-12-04T05:00:00Z");
    await runScheduledMarketData({ prisma, providers: providers(), now: () => exchange.clock, clock: () => 0 });
    expect((await closesOf(a.id)).has(THURSDAY)).toBe(true);
    expect(exchange.sparkCalls()).toEqual([]);
    expect(await prisma.marketQuote.count()).toBe(0);
    expect(await prisma.liveFxRate.count()).toBe(0);
  });
});
