/**
 * The page-open price top-up against Postgres (WP30; docs/PLAN.md "WP30"). The real Yahoo adapter
 * answers from an in-memory synthetic exchange through a recording `fetch` (spark and chart
 * requests alike, with the provider's session rule), so parsing, the fallback rules, the shared
 * gap, the per-listing fetch, the FX fill, and the valuation rebuild after are exercised together.
 * All tickers, prices, and dates are synthetic.
 */
import { MarketDataFetchOutcome, MarketLinkStatus, PrismaClient, TransactionSource, TransactionType } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { addDays, eachDay, fromDbDate, toDbDate } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import { D } from "@/lib/decimal";
import { loadLedgerInstrumentIds, loadListingChoices } from "@/lib/ledger/loader";
import { RateLimiter } from "@/lib/market-data/http";
import { mayHavePendingInstruments, refreshOnOpen } from "@/lib/market-data/jobs";
import type { FxProvider, MarketDataProviders } from "@/lib/market-data/providers/types";
import { createYahooProvider } from "@/lib/market-data/providers/yahoo";
import { openRefreshScope, topUpListings, TOP_UP_MIN_GAP_MS } from "@/lib/market-data/top-up";
import { marketDataVersion } from "@/lib/valuation/fingerprint";
import { getValuationState, rebuildValuation } from "@/lib/valuation/persist";
import { decodeAllRows } from "@/lib/valuation/snapshot";
import { readSnapshotBlobs } from "@/lib/valuation/snapshot-store";
import { saveListingChoice } from "@/lib/vault/repos/listing-choices";
import { seedAccount, seedTransaction } from "./helpers/ledger-seed";
import { resetReferenceData } from "./helpers/reference-data";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl || new URL(testDatabaseUrl).pathname.replace(/^\//, "") !== "portfolytics_test") {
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

type Series = { closes: Map<LocalDate, string>; splits: Array<{ exDate: LocalDate; numerator: string; denominator: string }>; currency: string };

/** A synthetic exchange in Yahoo's shapes, answering at the test's clock. */
class SyntheticExchange {
  readonly series = new Map<string, Series>();
  readonly calls: string[] = [];
  /** Symbols the spark answer leaves out (the chart still knows them). */
  readonly sparkOmits = new Set<string>();
  sparkStatus: number | null = null;
  clock = at("2026-12-03T17:00:00Z");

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
      currentTradingPeriod: { regular: { start: session.start, end: session.end, timezone: "GMT", gmtoffset: 0 } },
      ...(last ? { regularMarketPrice: Number(last), regularMarketTime: Math.min(seconds(this.clock.toISOString()), session.end) } : {})
    };
    const result: Record<string, unknown> = { meta, timestamp: shown.map((day) => seconds(`${day}T${OPEN}Z`)), indicators: { quote: [{ close: adjusted }] } };
    if (withEvents) {
      const splits = Object.fromEntries(series.splits.filter((split) => days.includes(split.exDate)).map((split) => [seconds(`${split.exDate}T${OPEN}Z`), { date: seconds(`${split.exDate}T${OPEN}Z`), numerator: Number(split.numerator), denominator: Number(split.denominator) }]));
      result.events = { splits };
    }
    return result;
  }

  readonly fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    this.calls.push(url.toString());
    if (url.pathname === "/v7/finance/spark") {
      if (this.sparkStatus) return new Response("Too Many Requests", { status: this.sparkStatus });
      const days = weekdays(addDays(this.today(), -7), this.today()).slice(-5);
      const symbols = (url.searchParams.get("symbols") ?? "").split(",");
      const result = symbols.filter((symbol) => this.series.has(symbol) && !this.sparkOmits.has(symbol)).map((symbol) => ({ symbol, response: [this.result(symbol, days, false)] }));
      return new Response(JSON.stringify({ spark: { result, error: null } }), { status: 200 });
    }
    const symbol = decodeURIComponent(url.pathname.split("/").pop() ?? "");
    if (!url.pathname.startsWith("/v8/finance/chart/") || !this.series.has(symbol)) {
      return new Response(JSON.stringify({ chart: { result: null, error: { code: "Not Found", description: "No data found" } } }), { status: 404 });
    }
    const from = new Date(Number(url.searchParams.get("period1")) * 1_000).toISOString().slice(0, 10);
    const to = new Date(Number(url.searchParams.get("period2")) * 1_000).toISOString().slice(0, 10);
    return new Response(JSON.stringify({ chart: { result: [this.result(symbol, [...eachDay(from, to)], true)], error: null } }), { status: 200 });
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
    expect(listing.lastChangedAt).toEqual(now);
    expect(listing.lastTopUpAt).toEqual(now);
    // The cron's own fetch time is left alone, so tomorrow's full per-listing fetch still runs.
    expect(listing.lastFetchedAt).toEqual(at("2026-12-03T05:00:00Z"));
    expect(report.changedMarketSymbolIds).toEqual([a.id, b.id].sort());
    expect(await marketDataVersion(prisma)).not.toBe(versionBefore);
    // The quotes come back with their answer's audit row; none is stored.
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

describe.sequential("the refresh a user's page opens", () => {
  it("tops up exactly the user's listings, leaves the valuation stale, and the rebuild prices the new session", async () => {
    const { user, vault } = await createVaultUser(prisma, { email: "top-up-owner@example.test" });
    const institution = await prisma.institution.upsert({ where: { slug: "trading212" }, create: { slug: "trading212", name: "Trading 212" }, update: {} });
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
