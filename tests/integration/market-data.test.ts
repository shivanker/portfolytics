import { gunzipSync } from "node:zlib";
import { MarketDataFetchOutcome, MarketLinkStatus, MarketSymbolStatus, PrismaClient, TransactionSource, TransactionType, UserRole } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import { addDays, eachDay, fromDbDate, toDbDate } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import { D } from "@/lib/decimal";
import { loadUserInstrumentFacts } from "@/lib/ledger/instrument-facts";
import { fxFillPending, refreshFx } from "@/lib/market-data/fx";
import { addNeeds, emptyNeeds, recordMarketDataNeeds } from "@/lib/market-data/needs";
import { MarketLinkError, setManualMarketLink } from "@/lib/market-data/links";
import type {
  DailyBarsResult,
  DailyPriceProvider,
  FigiJob,
  FigiListing,
  FxProvider,
  FxResult,
  IdentifierProvider,
  IsinMatch,
  IsinSearchResult,
  MarketDataProviders,
  ProviderSplit,
  RawExchange
} from "@/lib/market-data/providers/types";
import { pruneMarketDataFetches } from "@/lib/market-data/prune";
import { refreshMarketData } from "@/lib/market-data/refresh";
import { REQUEST_TRANSACTION_OPTIONS, TRANSACTION_OPTIONS } from "@/lib/market-data/store";
import { MAX_SUGGESTED_CANDIDATES, resolveInstrumentLinks } from "@/lib/market-data/resolution";
import type { SuggestedListing, SuggestionAnswer, SuggestionSource } from "@/lib/market-data/suggestion-source";
import { resolveInstrument } from "@/lib/ledger/instruments";
import { backfillNewInstruments, BUDGET_RESERVE_MS, pendingInstruments, prepareMarketData, runScheduledMarketData } from "@/lib/market-data/jobs";
import { resetReferenceData, SEEDED_BENCHMARKS } from "./helpers/reference-data";
import type { VaultContext } from "@/lib/vault/context";
import { seedAccount, seedTransaction } from "./helpers/ledger-seed";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) {
  throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
}
const databaseName = new URL(testDatabaseUrl).pathname.replace(/^\//, "");
if (!isTestDatabase(databaseName)) {
  throw new Error(`Refusing to run integration tests against database '${databaseName}'`);
}

const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

// ---------------------------------------------------------------------------
// Fake providers: deterministic, no network.
// ---------------------------------------------------------------------------

function raw(status: number | null, body: string | null, url = "https://fake.test/"): RawExchange {
  return { url, status, body, startedAt: new Date(), durationMs: 1, attempts: 1 };
}

function weekdays(from: LocalDate, to: LocalDate): LocalDate[] {
  return [...eachDay(from, to)].filter((day) => {
    const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
    return weekday !== 0 && weekday !== 6;
  });
}

type FakeSeries = {
  /** Raw (un-adjusted) closes; the fake serves them split-adjusted, as Yahoo does. */
  closes: Map<LocalDate, string>;
  splits: ProviderSplit[];
  currency: string | null;
  timeZone: string;
};

class FakeYahoo implements DailyPriceProvider {
  readonly id = "yahoo" as const;
  readonly series = new Map<string, FakeSeries>();
  readonly calls: Array<{ symbol: string; from: LocalDate; to: LocalDate }> = [];
  rateLimitSymbols = new Set<string>();
  /** Symbols whose fetch fails as a provider outage would (retryable). */
  transientSymbols = new Set<string>();
  /** What the ISIN search answers, by ISIN (nothing found for any other). */
  readonly isinMatches = new Map<string, IsinMatch[]>();
  readonly searchCalls: string[] = [];
  searchFailure: "unavailable" | "rate_limited" | null = null;
  /** Runs before a chart is served: something another request does while the provider answers. */
  onFetch: ((symbol: string) => Promise<void>) | null = null;

  async searchIsin(isin: string): Promise<IsinSearchResult> {
    this.searchCalls.push(isin);
    const url = `https://fake.test/search?q=${isin}`;
    if (this.searchFailure === "rate_limited") return { kind: "error", retryable: true, rateLimited: true, message: "HTTP 429 Too Many Requests", raw: raw(429, "Too Many Requests", url) };
    if (this.searchFailure === "unavailable") return { kind: "error", retryable: true, rateLimited: false, message: "HTTP 503", raw: raw(503, "unavailable", url) };
    const matches = this.isinMatches.get(isin) ?? [];
    return { kind: "ok", matches, raw: raw(200, JSON.stringify({ quotes: matches.map((m) => ({ symbol: m.symbol, quoteType: m.fund ? "MUTUALFUND" : "EQUITY" })) }), url) };
  }

  set(symbol: string, closes: Record<LocalDate, string> | Map<LocalDate, string>, options: Partial<Omit<FakeSeries, "closes">> = {}) {
    this.series.set(symbol, {
      closes: closes instanceof Map ? closes : new Map(Object.entries(closes)),
      splits: options.splits ?? [],
      currency: options.currency === undefined ? "USD" : options.currency,
      timeZone: options.timeZone ?? "America/New_York"
    });
  }

  async fetchDaily(symbol: string, range: { from: LocalDate; to: LocalDate }): Promise<DailyBarsResult> {
    this.calls.push({ symbol, ...range });
    if (this.onFetch) await this.onFetch(symbol);
    if (this.rateLimitSymbols.has(symbol)) {
      return { kind: "error", retryable: true, rateLimited: true, message: "HTTP 429 Too Many Requests", raw: raw(429, "Too Many Requests") };
    }
    if (this.transientSymbols.has(symbol)) {
      return { kind: "error", retryable: true, rateLimited: false, message: "HTTP 503", raw: raw(503, "unavailable") };
    }
    const series = this.series.get(symbol);
    if (!series) {
      return { kind: "not_found", raw: raw(404, '{"chart":{"result":null,"error":{"code":"Not Found","description":"No data found, symbol may be delisted"}}}') };
    }
    const bars = [...series.closes.entries()]
      .filter(([date]) => date >= range.from && date <= range.to)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, close]) => {
        let factor = D(1);
        for (const split of series.splits) if (split.exDate > date && split.exDate <= range.to) factor = factor.mul(D(split.numerator).div(split.denominator));
        return { date, adjustedClose: D(close).div(factor).toFixed() };
      });
    const splits = series.splits.filter((split) => split.exDate >= range.from && split.exDate <= range.to);
    return {
      kind: "ok",
      symbol,
      meta: {
        currencyRaw: series.currency,
        exchangeName: "FAKE",
        exchangeTimezone: series.timeZone,
        instrumentType: "EQUITY",
        firstTradeDate: null,
        regularSessionEnd: null
      },
      bars,
      splits,
      raw: raw(200, JSON.stringify({ symbol, range, bars, splits }), `https://fake.test/chart/${symbol}`)
    };
  }
}

class FakeFx implements FxProvider {
  readonly id = "frankfurter" as const;
  readonly calls: Array<{ from: LocalDate; to: LocalDate; quotes: string[] }> = [];
  rates = new Map<string, string>([
    ["GBP", "0.85"],
    ["USD", "1.0625"],
    ["CHF", "0.95"]
  ]);
  /** The first day the provider publishes a currency (none earlier); every day when absent. */
  readonly startsOn = new Map<string, LocalDate>();
  async fetchRange(range: { from: LocalDate; to: LocalDate }, quotes: string[]): Promise<FxResult> {
    this.calls.push({ ...range, quotes });
    const rates = weekdays(range.from, range.to).flatMap((date) =>
      quotes
        .filter((quote) => this.rates.has(quote) && date >= (this.startsOn.get(quote) ?? date))
        .map((quote) => ({ date, quote, rate: this.rates.get(quote)! }))
    );
    return { kind: "ok", base: "EUR", rates, raw: raw(200, JSON.stringify({ range, quotes })), missingQuotes: quotes.filter((quote) => !this.rates.has(quote)) };
  }
}

class FakeIds implements IdentifierProvider {
  readonly id = "openfigi" as const;
  readonly listings = new Map<string, FigiListing[]>();
  readonly calls: FigiJob[][] = [];
  async map(jobs: FigiJob[]) {
    this.calls.push(jobs);
    return { results: jobs.map((job) => this.listings.get(job.idValue) ?? []), raw: [raw(200, JSON.stringify(jobs))] };
  }
}

function fakeProviders() {
  const prices = new FakeYahoo();
  const fx = new FakeFx();
  const ids = new FakeIds();
  // Benchmarks quote in pence over the whole test window.
  const benchmarkCloses = new Map(weekdays("2023-10-01", "2024-03-31").map((date) => [date, "1000"]));
  for (const benchmark of SEEDED_BENCHMARKS) prices.set(benchmark.symbol, benchmarkCloses, { currency: "GBp", timeZone: "Europe/London" });
  const providers: MarketDataProviders = { prices, fx, ids };
  return { prices, fx, ids, providers };
}

// ---------------------------------------------------------------------------
// Ledger fixtures (synthetic).
// ---------------------------------------------------------------------------

async function resetDatabase() {
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
  await prisma.institution.deleteMany();
  await resetReferenceData(prisma);
}

async function createContext(email = "market-data@example.test", role: UserRole = UserRole.USER) {
  const created = await createVaultUser(prisma, { email, role });
  const user = Object.assign(created.user, { vault: created.vault });
  const institution = await prisma.institution.upsert({
    where: { slug: "market-data-test" },
    update: {},
    create: { slug: "market-data-test", name: "Market Data Test" }
  });
  const account = await seedAccount(prisma, user.vault, { institutionSlug: institution.slug, name: "Test account", currency: "GBP", durableKey: `market-data-test:${email}` });
  return { user, account };
}

async function createInstrument(data: { symbol: string; exchange?: string | null; currency?: string; figi?: string | null; isin?: string | null }) {
  return prisma.instrument.create({
    data: { name: `${data.symbol} test instrument`, symbol: data.symbol, exchange: data.exchange ?? null, currency: data.currency ?? "USD", figi: data.figi ?? null, isin: data.isin ?? null }
  });
}

/** What an import commit records for a row it inserts (the shared market-data needs). */
async function recordNeeds(row: { instrumentId: string | null; tradeDate: Date; currency: string }) {
  const needs = emptyNeeds();
  addNeeds(needs, { instrumentId: row.instrumentId, tradeDate: row.tradeDate, currencies: [row.currency, "GBP", "GBP"] });
  await recordMarketDataNeeds(prisma, needs);
}

/** The user's instrument facts, as the user's own request loads them. */
function factsOf(context: { user: { vault: VaultContext } }) {
  return loadUserInstrumentFacts(prisma, context.user.vault);
}

let tradeCounter = 0;
async function trade(context: { user: { vault: VaultContext }; account: { id: string } }, instrumentId: string, date: LocalDate, side: "BUY" | "SELL", quantity: string, price: string, currency = "USD") {
  tradeCounter += 1;
  const signed = side === "BUY" ? D(quantity) : D(quantity).neg();
  await recordNeeds({ instrumentId, tradeDate: new Date(`${date}T15:00:00Z`), currency });
  await seedTransaction(prisma, context.user.vault, {
    accountId: context.account.id,
    instrumentId,
    source: TransactionSource.MANUAL,
    type: side === "BUY" ? TransactionType.BUY : TransactionType.SELL,
    tradeDate: new Date(`${date}T15:00:00Z`),
    currency,
    quantity: signed.toFixed(),
    price,
    amount: signed.mul(price).neg().toFixed(),
    dedupKey: `trade-${tradeCounter}`
  });
}

/** XYZ: raw 100 until a 2:1 split on 2024-01-08, then about 50. */
function xyzCloses(): Map<LocalDate, string> {
  const closes = new Map<LocalDate, string>();
  for (const date of weekdays("2023-12-01", "2024-01-10")) closes.set(date, date < "2024-01-08" ? "100" : "50");
  return closes;
}
const XYZ_SPLIT: ProviderSplit = { exDate: "2024-01-08", numerator: "2", denominator: "1" };

async function setupXyz(fake: FakeYahoo) {
  const context = await createContext();
  const instrument = await createInstrument({ symbol: "XYZ", exchange: "NASDAQ" });
  await trade(context, instrument.id, "2024-01-03", "BUY", "10", "100.5");
  await trade(context, instrument.id, "2024-01-09", "BUY", "10", "50.2");
  fake.set("XYZ", xyzCloses(), { splits: [XYZ_SPLIT] });
  return { context, instrument };
}

async function storedCloses(marketSymbolId: string) {
  const rows = await prisma.marketPrice.findMany({ where: { marketSymbolId }, orderBy: { date: "asc" } });
  return new Map(rows.map((row) => [fromDbDate(row.date), { close: D(row.close.toString()).toFixed(), fetchId: row.fetchId }]));
}

const NOW_1 = new Date("2024-01-10T23:00:00Z");

beforeAll(async () => {
  await prisma.$connect();
});

beforeEach(async () => {
  await resetDatabase();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterAll(async () => {
  await resetDatabase();
  await prisma.$disconnect();
});

describe("market-data refresh", () => {
  it("backfill stores un-adjusted closes, splits, and a gzipped fetch body, and bumps lastChangedAt", async () => {
    const { prices, providers } = fakeProviders();
    const { context, instrument } = await setupXyz(prices);
    const report = await refreshMarketData({ prisma, providers, now: NOW_1, resolveFor: await factsOf(context) });

    expect(report.linksResolved).toBe(1);
    const link = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id }, include: { marketSymbol: true } });
    expect(link).toMatchObject({ status: MarketLinkStatus.RESOLVED, method: "ledger_symbol" });
    // The shared link keeps whether the check passed; its figures went back to the request.
    expect(link.priceCheckPassed).toBe(true);
    const listing = link.marketSymbol!;
    expect(listing).toMatchObject({ symbol: "XYZ", quoteCurrency: "USD", providerCurrencyRaw: "USD", status: MarketSymbolStatus.ACTIVE, exchangeTimezone: "America/New_York" });
    expect(fromDbDate(listing.historyFrom!)).toBe("2023-12-04");
    expect(fromDbDate(listing.historyTo!)).toBe("2024-01-10");
    // A change is stamped with the database's time of the write, never the run's (WP30 review).
    expect(listing.lastChangedAt.getTime()).toBeGreaterThan(NOW_1.getTime());

    const closes = await storedCloses(listing.id);
    expect(closes.get("2024-01-05")?.close).toBe("100");
    expect(closes.get("2024-01-08")?.close).toBe("50");
    const splits = await prisma.marketSplit.findMany({ where: { marketSymbolId: listing.id } });
    expect(splits.map((split) => [fromDbDate(split.exDate), split.numerator.toString(), split.denominator.toString()])).toEqual([["2024-01-08", "2", "1"]]);

    const fetch = await prisma.marketDataFetch.findUniqueOrThrow({ where: { id: closes.get("2024-01-05")!.fetchId! } });
    expect(fetch).toMatchObject({ provider: "yahoo", marketSymbolId: listing.id, isFullHistory: true, outcome: MarketDataFetchOutcome.OK, httpStatus: 200 });
    const body = gunzipSync(Buffer.from(fetch.responseGzip!)).toString("utf8");
    expect(JSON.parse(body).symbol).toBe("XYZ");
    expect(fetch.responseBytes).toBe(Buffer.byteLength(body));
    expect(fetch.responseSha256).toMatch(/^[0-9a-f]{64}$/);

    // The four benchmarks load in the same refresh, quoted in pence.
    const benchmarks = await prisma.marketSymbol.findMany({ where: { id: { in: SEEDED_BENCHMARKS.map((benchmark) => benchmark.marketSymbolId) } } });
    expect(benchmarks.every((row) => row.quoteCurrency === "GBX" && row.historyTo !== null)).toBe(true);
    expect(report.fx?.rowsWritten).toBeGreaterThan(0);
    // The link records how far back this user's trades need prices.
    expect(fromDbDate(link.neededFrom!)).toBe("2024-01-01");
  });

  it("an incremental refresh appends without touching history", async () => {
    const { prices, providers } = fakeProviders();
    const { context, instrument } = await setupXyz(prices);
    await refreshMarketData({ prisma, providers, now: NOW_1, resolveFor: await factsOf(context) });
    const listing = (await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id }, include: { marketSymbol: true } })).marketSymbol!;
    const before = await storedCloses(listing.id);

    const closes = xyzCloses();
    closes.set("2024-01-11", "51");
    closes.set("2024-01-12", "52");
    prices.set("XYZ", closes, { splits: [XYZ_SPLIT] });
    prices.calls.length = 0;
    const now2 = new Date("2024-01-12T23:00:00Z");
    const report = await refreshMarketData({ prisma, providers, now: now2 });

    expect(prices.calls.find((call) => call.symbol === "XYZ")).toEqual({ symbol: "XYZ", from: "2023-12-31", to: "2024-01-12" });
    expect(report.fullRefetches).toEqual([]);
    const after = await storedCloses(listing.id);
    expect(after.size).toBe(before.size + 2);
    expect(after.get("2024-01-12")?.close).toBe("52");
    for (const [date, row] of before) expect(after.get(date)).toEqual(row);
    const updated = await prisma.marketSymbol.findUniqueOrThrow({ where: { id: listing.id } });
    expect(fromDbDate(updated.historyTo!)).toBe("2024-01-12");
    expect(updated.lastChangedAt.getTime()).toBeGreaterThan(listing.lastChangedAt.getTime());
    expect(report.changedMarketSymbolIds).toContain(listing.id);
  });

  it("an overlap mismatch triggers a full refetch and is reported", async () => {
    const { prices, providers } = fakeProviders();
    const { context, instrument } = await setupXyz(prices);
    await refreshMarketData({ prisma, providers, now: NOW_1, resolveFor: await factsOf(context) });
    const listing = (await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id }, include: { marketSymbol: true } })).marketSymbol!;

    const revised = xyzCloses();
    revised.set("2024-01-05", "103");
    prices.set("XYZ", revised, { splits: [XYZ_SPLIT] });
    prices.calls.length = 0;
    const now2 = new Date("2024-01-11T23:00:00Z");
    const report = await refreshMarketData({ prisma, providers, now: now2 });

    expect(report.fullRefetches).toEqual(["XYZ"]);
    // Incremental from 10 days before the newest close, then the full history from 30 days
    // before 1 January of the earliest needed year.
    expect(prices.calls.filter((call) => call.symbol === "XYZ").map((call) => call.from)).toEqual(["2023-12-31", "2023-12-02"]);
    expect((await storedCloses(listing.id)).get("2024-01-05")?.close).toBe("103");
    const fetches = await prisma.marketDataFetch.findMany({ where: { marketSymbolId: listing.id, startedAt: { gte: new Date(0) } }, orderBy: { startedAt: "asc" } });
    const revision = fetches.find((fetch) => (fetch.report as { action?: string } | null)?.action === "history revised; full refetch");
    expect(revision?.report).toMatchObject({ overlapMismatchCount: 1, overlapMismatches: [{ date: "2024-01-05", stored: "100", fetched: "103" }] });
    const full = fetches.filter((fetch) => fetch.isFullHistory).at(-1)!;
    expect(full.report).toMatchObject({ fullRefetchReason: { overlapMismatchCount: 1 } });
    expect((await prisma.marketSymbol.findUniqueOrThrow({ where: { id: listing.id } })).lastChangedAt.getTime()).toBeGreaterThan(listing.lastChangedAt.getTime());
  });

  it("refetches the full history when a past split appears", async () => {
    const { prices, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "LAG", exchange: "NASDAQ" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "100");
    const closes = new Map(weekdays("2023-12-01", "2024-01-10").map((date) => [date, date < "2024-01-08" ? "100" : "50"]));
    // First the provider has no event (the raw tape is served unadjusted), then it adds one.
    prices.set("LAG", closes);
    await refreshMarketData({ prisma, providers, now: NOW_1, resolveFor: await factsOf(context) });
    prices.set("LAG", closes, { splits: [{ exDate: "2024-01-08", numerator: "2", denominator: "1" }] });
    const report = await refreshMarketData({ prisma, providers, now: new Date("2024-01-11T23:00:00Z") });
    expect(report.fullRefetches).toEqual(["LAG"]);
    const listing = await prisma.marketSymbol.findFirstOrThrow({ where: { symbol: "LAG" } });
    expect((await storedCloses(listing.id)).get("2024-01-05")?.close).toBe("100");
    expect(await prisma.marketSplit.count({ where: { marketSymbolId: listing.id } })).toBe(1);
  });

  it("an unchanged refresh does not bump lastChangedAt", async () => {
    const { prices, providers } = fakeProviders();
    const { context, instrument } = await setupXyz(prices);
    await refreshMarketData({ prisma, providers, now: NOW_1, resolveFor: await factsOf(context) });
    const listingId = (await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id } })).marketSymbolId!;
    const changedAt = (await prisma.marketSymbol.findUniqueOrThrow({ where: { id: listingId } })).lastChangedAt;
    const later = new Date("2024-01-10T23:30:00Z");
    const report = await refreshMarketData({ prisma, providers, now: later });
    expect(report.rowsWritten).toBe(0);
    expect(report.changedMarketSymbolIds).toEqual([]);
    const listing = await prisma.marketSymbol.findUniqueOrThrow({ where: { id: listingId } });
    expect(listing.lastChangedAt).toEqual(changedAt);
    expect(listing.lastFetchedAt?.getTime()).toBe(later.getTime());
  });

  it("a not-found symbol leaves an UNRESOLVED link retried in 7 days and skipped until then", async () => {
    const { prices, providers } = fakeProviders();
    const context = await createContext();
    const dead = await createInstrument({ symbol: "DEADQ", exchange: "OTCM" });
    await trade(context, dead.id, "2023-12-15", "BUY", "5", "3");
    await trade(context, dead.id, "2024-01-04", "SELL", "5", "2");
    await refreshMarketData({ prisma, providers, now: NOW_1, resolveFor: await factsOf(context) });
    const link = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: dead.id } });
    expect(link).toMatchObject({ status: MarketLinkStatus.UNRESOLVED, marketSymbolId: null });
    // A day, rounded up (review finding 2): NOW_1 is 2024-01-10T23:00Z.
    expect(link.nextAttemptAt?.toISOString()).toBe("2024-01-18T00:00:00.000Z");
    expect(link.candidates).toEqual([{ symbol: "DEADQ", method: "ledger_symbol", outcome: "not_found", detail: "provider has no data for this symbol" }]);

    // The retry runs in the user's own request (the cron resolves nothing).
    prices.calls.length = 0;
    await refreshMarketData({ prisma, providers, now: new Date("2024-01-12T23:00:00Z"), resolveFor: await factsOf(context) });
    expect(prices.calls.map((call) => call.symbol)).not.toContain("DEADQ");
    prices.calls.length = 0;
    await refreshMarketData({ prisma, providers, now: new Date("2024-01-18T00:00:00Z"), resolveFor: await factsOf(context) });
    expect(prices.calls.map((call) => call.symbol)).toContain("DEADQ");
  });

  it("aborts the rest of the run when the provider keeps rate limiting", async () => {
    const { prices, providers } = fakeProviders();
    const { context, instrument } = await setupXyz(prices);
    await refreshMarketData({ prisma, providers, now: NOW_1, resolveFor: await factsOf(context) });
    prices.rateLimitSymbols.add("CNX1.L");
    prices.calls.length = 0;
    const report = await refreshMarketData({ prisma, providers, now: new Date("2024-01-11T23:00:00Z") });
    expect(report.rateLimited).toBe(true);
    // Benchmarks go first, then the stalest listings; among equally stale benchmarks CNX1.L is first.
    expect(prices.calls.map((call) => call.symbol)).toEqual(["CNX1.L"]);
    expect(await prisma.marketDataFetch.count({ where: { outcome: MarketDataFetchOutcome.RATE_LIMITED } })).toBe(1);
    expect((await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id } })).status).toBe(MarketLinkStatus.RESOLVED);
  });

  it("marks a listing NOT_FOUND with back-off when it disappears", async () => {
    const { prices, providers } = fakeProviders();
    const { context, instrument } = await setupXyz(prices);
    await refreshMarketData({ prisma, providers, now: NOW_1, resolveFor: await factsOf(context) });
    prices.series.delete("XYZ");
    const now2 = new Date("2024-01-11T23:00:00Z");
    const report = await refreshMarketData({ prisma, providers, now: now2 });
    expect(report.failures).toEqual([expect.objectContaining({ symbol: "XYZ", outcome: "NOT_FOUND" })]);
    const listing = (await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id }, include: { marketSymbol: true } })).marketSymbol!;
    expect(listing).toMatchObject({ status: MarketSymbolStatus.NOT_FOUND, consecutiveFailures: 1 });
    expect(listing.nextAttemptAt?.getTime()).toBe(now2.getTime() + 86_400_000);
    // Stored history survives.
    expect((await storedCloses(listing.id)).size).toBeGreaterThan(20);
  });
});

describe("symbol resolution", () => {
  // Review finding 4: the FIGI's listing is tried before the symbol the file gave.
  it("tries OpenFIGI's listing for the FIGI before the ledger symbol and its exchange suffix", async () => {
    const { prices, ids, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "ABC", exchange: null, currency: "GBP", figi: "BBG00TESTABC" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "1234", "GBX");
    ids.listings.set("BBG00TESTABC", [{ ticker: "ABCD", exchCode: "LN", name: "ABC TEST PLC", securityType: "ETP", marketSector: "Equity" }]);
    prices.set("ABCD.L", Object.fromEntries(weekdays("2023-12-01", "2024-01-10").map((date) => [date, "1230"])), { currency: "GBp", timeZone: "Europe/London" });

    const report = await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    expect(report).toMatchObject({ considered: 1, resolved: 1 });
    const link = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id }, include: { marketSymbol: true } });
    expect(link).toMatchObject({ status: MarketLinkStatus.RESOLVED, method: "openfigi_figi" });
    expect(link.marketSymbol).toMatchObject({ symbol: "ABCD.L", quoteCurrency: "GBX" });
    expect((link.candidates as Array<{ symbol: string; outcome: string }>).map((candidate) => `${candidate.symbol}:${candidate.outcome}`)).toEqual(["ABCD.L:passed"]);
    expect(prices.calls.map((call) => call.symbol)).toEqual(["ABCD.L"]);
    expect(link.providerHints).toEqual({ figiSecurityType: "ETP", figiMarketSector: "Equity", figiExchCode: "LN", figiName: "ABC TEST PLC", yahooInstrumentType: "EQUITY" });
    // Only identifiers left the host.
    expect(ids.calls).toEqual([[{ idType: "ID_BB_GLOBAL", idValue: "BBG00TESTABC" }]]);
    // The shared catalogue row takes the identifier provider's name over the first file's (review 2, finding 3).
    expect((await prisma.instrument.findUniqueOrThrow({ where: { id: instrument.id } })).name).toBe("ABC TEST PLC");
  });

  // Review 2, remaining gap of earlier finding 4: a file pairing a real ISIN with prices near another
  // listing's closes must not make the identifier's listing lose to the file's own symbol.
  it("takes an identifier's listing from the provider's answer alone: a failing check never falls back to the file's symbol", async () => {
    const { prices, ids, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "DCOY", exchange: null, currency: "USD", isin: "US0378331005" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "12.5");
    ids.listings.set("US0378331005", [{ ticker: "REAL", exchCode: "US", name: "REAL LISTING INC", securityType: "Common Stock", marketSector: "Equity" }]);
    prices.set("REAL", Object.fromEntries(weekdays("2023-12-01", "2024-01-10").map((date) => [date, "185"])), { currency: "USD" });
    prices.set("DCOY", Object.fromEntries(weekdays("2023-12-01", "2024-01-10").map((date) => [date, "12.5"])), { currency: "USD" });

    await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    const link = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id } });
    expect(link).toMatchObject({ status: MarketLinkStatus.PRICE_CHECK_FAILED, marketSymbolId: null });
    expect((link.candidates as Array<{ symbol: string; outcome: string }>).map((c) => `${c.symbol}:${c.outcome}`)).toEqual(["REAL:price_check_failed"]);
    expect(prices.calls.map((call) => call.symbol)).toEqual(["REAL"]);
  });

  it("tries nothing, and retries after a day, when the identifier provider cannot answer for an instrument with an identifier", async () => {
    const { prices, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "DCOY", exchange: null, currency: "USD", isin: "US0378331005" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "12.5");
    prices.set("DCOY", Object.fromEntries(weekdays("2023-12-01", "2024-01-10").map((date) => [date, "12.5"])), { currency: "USD" });
    const failing: MarketDataProviders = {
      ...providers,
      ids: { id: "openfigi", async map(jobs: FigiJob[]) { return { results: jobs.map(() => null), raw: [raw(503, "unavailable")], error: "HTTP 503" }; } }
    };

    const report = await resolveInstrumentLinks({ prisma, providers: failing, now: NOW_1, facts: await factsOf(context) });
    expect(report.figiUnavailable).toBe("HTTP 503");
    const link = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id } });
    expect(link).toMatchObject({ status: MarketLinkStatus.UNRESOLVED, marketSymbolId: null });
    expect(link.nextAttemptAt?.toISOString()).toBe("2024-01-12T00:00:00.000Z");
    expect(prices.calls).toEqual([]);
  });

  // Synthetic identifiers: LU9999000011 and IE00QQ123459 are invented ISINs whose check digits agree.
  const FUND_ISIN = "LU9999000011";
  const flat = (close: string) => Object.fromEntries(weekdays("2023-12-01", "2024-01-10").map((date) => [date, close]));
  const shared = (link: { candidates: unknown }) => (link.candidates as Array<{ symbol: string; method: string; outcome: string }>).map((c) => `${c.symbol}:${c.method}:${c.outcome}`);

  it("finds an unlisted fund's listing by its ISIN, before OpenFIGI's listings and never through the file's symbol", async () => {
    const { prices, ids, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "SYNFZ", exchange: null, currency: "USD", isin: FUND_ISIN });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "12.5");
    prices.isinMatches.set(FUND_ISIN, [{ symbol: "0P0000ZZZ1", fund: true }]);
    ids.listings.set(FUND_ISIN, [{ ticker: "SYNFX", exchCode: "US", name: "SYNTHETIC FUND Z", securityType: "Open-End Fund", marketSector: "Equity" }]);
    prices.set("0P0000ZZZ1", flat("12.5"));
    prices.set("SYNFX", flat("12.5"));
    prices.set("SYNFZ", flat("12.5"));

    const report = await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    // Both pass equally: the fund match, tried first, is kept.
    expect(report).toMatchObject({ considered: 1, resolved: 1, requests: { yahoo: 3, openfigi: 1 } });
    const link = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id }, include: { marketSymbol: true } });
    expect(link).toMatchObject({ status: MarketLinkStatus.RESOLVED, method: "yahoo_isin", priceCheckPassed: true });
    expect(link.marketSymbol?.symbol).toBe("0P0000ZZZ1");
    expect(shared(link)).toEqual(["0P0000ZZZ1:yahoo_isin:passed", "SYNFX:openfigi_isin:passed"]);
    expect(prices.searchCalls).toEqual([FUND_ISIN]);
    expect(prices.calls.map((call) => call.symbol)).toEqual(["0P0000ZZZ1", "SYNFX"]);
    // The search is recorded like any provider fetch: the key holds the ISIN, the report the provider's symbols.
    const search = await prisma.marketDataFetch.findFirstOrThrow({ where: { requestKey: `search ${FUND_ISIN}` } });
    expect(search).toMatchObject({ provider: "yahoo", outcome: MarketDataFetchOutcome.OK, marketSymbolId: null, report: { purpose: "isin-search", matches: ["0P0000ZZZ1"] } });
  });

  it("still cross-checks a fund match, and tries the search's listed matches after OpenFIGI's", async () => {
    const { prices, ids, providers } = fakeProviders();
    const context = await createContext();
    const isin = "IE00QQ123459";
    const instrument = await createInstrument({ symbol: "SYNX", exchange: null, currency: "EUR", isin });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "40", "EUR");
    await trade(context, instrument.id, "2024-01-05", "BUY", "10", "41", "EUR");
    prices.isinMatches.set(isin, [{ symbol: "SYNX.F", fund: false }, { symbol: "0P0000ZZZ2", fund: true }]);
    ids.listings.set(isin, [{ ticker: "SYNX", exchCode: "GY", name: "SYNTHETIC X AG", securityType: "Common Stock", marketSector: "Equity" }]);
    prices.set("0P0000ZZZ2", flat("4000"), { currency: "EUR", timeZone: "Europe/Berlin" }); // another instrument's prices
    // OpenFIGI's listing (SYNX.DE) has no data; the search's listed match does.
    prices.set("SYNX.F", flat("40.5"), { currency: "EUR", timeZone: "Europe/Berlin" });
    prices.set("SYNX", flat("40.5"), { currency: "EUR", timeZone: "Europe/Berlin" }); // the file's symbol: never tried

    await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    const link = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id }, include: { marketSymbol: true } });
    expect(link).toMatchObject({ status: MarketLinkStatus.RESOLVED, method: "yahoo_isin" });
    expect(link.marketSymbol?.symbol).toBe("SYNX.F");
    expect(shared(link)).toEqual(["0P0000ZZZ2:yahoo_isin:price_check_failed", "SYNX.DE:openfigi_isin:not_found", "SYNX.F:yahoo_isin:passed"]);
    expect(prices.calls.map((call) => call.symbol)).toEqual(["0P0000ZZZ2", "SYNX.DE", "SYNX.F"]);
  });

  it("leaves the file's symbol untried and retries the next day when the search fails, even after a failed check", async () => {
    const { prices, ids, providers } = fakeProviders();
    const context = await createContext();
    const isin = "IE00QQ123459";
    const unresolved = await createInstrument({ symbol: "SYNFZ", exchange: null, currency: "USD", isin: FUND_ISIN });
    const failedCheck = await createInstrument({ symbol: "SYNX", exchange: null, currency: "USD", isin });
    await trade(context, unresolved.id, "2024-01-03", "BUY", "10", "12.5");
    await trade(context, failedCheck.id, "2024-01-03", "BUY", "10", "40");
    ids.listings.set(isin, [{ ticker: "SYNXX", exchCode: "US", name: "SYNTHETIC X INC", securityType: "Common Stock", marketSector: "Equity" }]);
    prices.set("SYNFZ", flat("12.5"));
    prices.set("SYNXX", flat("4000"));
    prices.searchFailure = "unavailable";

    const report = await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    expect(report.rateLimited).toBe(false);
    const first = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: unresolved.id } });
    expect(first).toMatchObject({ status: MarketLinkStatus.UNRESOLVED, marketSymbolId: null, candidates: [] });
    expect(first.nextAttemptAt?.toISOString()).toBe("2024-01-12T00:00:00.000Z");
    const second = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: failedCheck.id } });
    expect(second).toMatchObject({ status: MarketLinkStatus.PRICE_CHECK_FAILED, marketSymbolId: null });
    expect(second.nextAttemptAt?.toISOString()).toBe("2024-01-12T00:00:00.000Z");
    expect(prices.calls.map((call) => call.symbol)).toEqual(["SYNXX"]);
    const fetches = await prisma.marketDataFetch.findMany({ where: { requestKey: { startsWith: "search " } }, orderBy: { requestKey: "asc" } });
    expect(fetches.map((f) => [f.requestKey, f.outcome, f.report])).toEqual([
      [`search ${isin}`, MarketDataFetchOutcome.HTTP_ERROR, { purpose: "isin-search", matches: [] }],
      [`search ${FUND_ISIN}`, MarketDataFetchOutcome.HTTP_ERROR, { purpose: "isin-search", matches: [] }]
    ]);
  });

  it("stops the run on a rate-limited search, as on a rate-limited fetch", async () => {
    const { prices, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "SYNFZ", exchange: null, currency: "USD", isin: FUND_ISIN });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "12.5");
    prices.searchFailure = "rate_limited";
    const report = await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    expect(report).toMatchObject({ rateLimited: true, results: [] });
    expect(await prisma.instrumentMarketLink.count()).toBe(0);
    expect(await prisma.marketDataFetch.count({ where: { requestKey: `search ${FUND_ISIN}`, outcome: MarketDataFetchOutcome.RATE_LIMITED } })).toBe(1);
    expect(prices.calls).toEqual([]);
  });

  // A listing whose closes start after every trade: fetched and in range, but no trade price can
  // be compared with it (no anchor), so it is unverified.
  const late = (close: string) => Object.fromEntries(weekdays("2024-01-08", "2024-01-10").map((date) => [date, close]));
  type Link = { status: MarketLinkStatus; nextAttemptAt: Date | null };
  const day = (link: Link) => link.nextAttemptAt?.toISOString().slice(0, 10) ?? null;

  it("does not let an unverified search match end the chain: a listing a trade price confirms wins", async () => {
    const { prices, ids, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "SYNFZ", exchange: null, currency: "USD", isin: FUND_ISIN });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "12.5");
    prices.isinMatches.set(FUND_ISIN, [{ symbol: "0P0000ZZZ1", fund: true }]);
    ids.listings.set(FUND_ISIN, [{ ticker: "SYNFX", exchCode: "US", name: "SYNTHETIC FUND Z", securityType: "Open-End Fund", marketSector: "Equity" }]);
    prices.set("0P0000ZZZ1", late("12.5"));
    prices.set("SYNFX", flat("12.5"));

    const report = await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    expect(report).toMatchObject({ resolved: 1, unverified: 0 });
    const link = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id }, include: { marketSymbol: true } });
    expect(link).toMatchObject({ status: MarketLinkStatus.RESOLVED, method: "openfigi_isin", priceCheckPassed: true, nextAttemptAt: null });
    expect(link.marketSymbol?.symbol).toBe("SYNFX");
    expect(shared(link)).toEqual(["0P0000ZZZ1:yahoo_isin:unverified", "SYNFX:openfigi_isin:passed"]);
    expect(await prisma.marketSymbol.count({ where: { symbol: "0P0000ZZZ1" } })).toBe(0);
  });

  it("never stores an unverified search match as a usable link, and resolves it once a trade price confirms it", async () => {
    const { prices, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "SYNFZ", exchange: null, currency: "USD", isin: FUND_ISIN });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "12.5");
    prices.isinMatches.set(FUND_ISIN, [{ symbol: "0P0000ZZZ1", fund: true }]);
    prices.set("0P0000ZZZ1", late("12.5"));

    const report = await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    expect(report).toMatchObject({ resolved: 0, unverified: 0, unresolved: 1 });
    const link = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id } });
    expect(link).toMatchObject({ status: MarketLinkStatus.UNRESOLVED, marketSymbolId: null, method: null, priceCheckPassed: null });
    expect(shared(link)).toEqual(["0P0000ZZZ1:yahoo_isin:unverified"]);
    expect(day(link)).toBe("2024-01-18");
    expect(await pendingInstruments(prisma, await factsOf(context), new Date("2024-01-12T12:00:00Z"))).toBe(0);

    // A later trade on a day the listing has a close gives the check an anchor.
    await trade(context, instrument.id, "2024-01-09", "BUY", "10", "12.5");
    const later = new Date("2024-01-18T10:00:00Z");
    expect(await pendingInstruments(prisma, await factsOf(context), later)).toBe(1);
    await resolveInstrumentLinks({ prisma, providers, now: later, facts: await factsOf(context) });
    const resolved = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id }, include: { marketSymbol: true } });
    expect(resolved).toMatchObject({ status: MarketLinkStatus.RESOLVED, method: "yahoo_isin", priceCheckPassed: true, nextAttemptAt: null });
    expect(resolved.marketSymbol?.symbol).toBe("0P0000ZZZ1");
  });

  it("re-checks a link an earlier version stored unverified, with no retry date", async () => {
    const { prices, ids, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "SYNFZ", exchange: null, currency: "USD", isin: FUND_ISIN });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "12.5");
    const listing = await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: "0P0000ZZZ1", quoteCurrency: "USD" } });
    await prisma.instrumentMarketLink.create({
      data: {
        instrumentId: instrument.id,
        marketSymbolId: listing.id,
        status: MarketLinkStatus.RESOLVED_UNVERIFIED,
        method: "yahoo_isin",
        candidates: [{ symbol: "0P0000ZZZ1", method: "yahoo_isin", outcome: "unverified", detail: "no priced trades to check against" }],
        checkedAt: new Date("2024-01-02T00:00:00Z"),
        nextAttemptAt: null
      }
    });
    prices.isinMatches.set(FUND_ISIN, [{ symbol: "0P0000ZZZ1", fund: true }]);
    ids.listings.set(FUND_ISIN, [{ ticker: "SYNFX", exchCode: "US", name: "SYNTHETIC FUND Z", securityType: "Open-End Fund", marketSector: "Equity" }]);
    prices.set("0P0000ZZZ1", late("12.5"));
    prices.set("SYNFX", flat("12.5"));

    expect(await pendingInstruments(prisma, await factsOf(context), NOW_1)).toBe(1);
    const report = await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    expect(report.considered).toBe(1);
    const link = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id }, include: { marketSymbol: true } });
    expect(link).toMatchObject({ status: MarketLinkStatus.RESOLVED, method: "openfigi_isin", nextAttemptAt: null });
    expect(link.marketSymbol?.symbol).toBe("SYNFX");
  });

  // Synthetic identifiers: IE00SY000101, IE00SY000200, FR00SY000307, and FR00SY000406 are invented
  // ISINs whose check digits agree.
  it("tries every identifier listing before taking an unverified one, and keeps the ledger's ticker on another market", async () => {
    const { prices, ids, providers } = fakeProviders();
    const context = await createContext();
    // An ETF traded in London in dollars: the dollar market is the US, but the ledger's ticker is London's.
    const etf = await createInstrument({ symbol: "ABCD", exchange: null, currency: "USD", isin: "IE00SY000101" });
    await trade(context, etf.id, "2024-01-03", "BUY", "10", "30.1");
    await trade(context, etf.id, "2024-01-05", "BUY", "10", "30.2");
    ids.listings.set("IE00SY000101", [
      { ticker: "ABCDF", exchCode: "US", name: "SYNTHETIC ETF", securityType: "ETP", marketSector: "Equity" },
      { ticker: "ABCD", exchCode: "LN", name: "SYNTHETIC ETF", securityType: "ETP", marketSector: "Equity" }
    ]);
    prices.set("ABCDF", late("30.15")); // over the counter: a short history after every trade
    prices.set("ABCD.L", flat("30.15"), { currency: "USD", timeZone: "Europe/London" });
    // Another instrument, whose unverified listing comes first in the provider's order.
    const other = await createInstrument({ symbol: "QQZ", exchange: null, currency: "USD", isin: "IE00SY000200" });
    await trade(context, other.id, "2024-01-03", "BUY", "10", "8");
    ids.listings.set("IE00SY000200", [
      { ticker: "QQZF", exchCode: "US", name: "SYNTHETIC Q", securityType: "Common Stock", marketSector: "Equity" },
      { ticker: "QQZG", exchCode: "US", name: "SYNTHETIC Q", securityType: "Common Stock", marketSector: "Equity" }
    ]);
    prices.set("QQZF", late("8"));
    prices.set("QQZG", flat("8"));

    await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    const etfLink = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: etf.id }, include: { marketSymbol: true } });
    expect(etfLink).toMatchObject({ status: MarketLinkStatus.RESOLVED, method: "openfigi_isin" });
    expect(etfLink.marketSymbol?.symbol).toBe("ABCD.L");
    expect(shared(etfLink)).toEqual(["ABCD.L:openfigi_isin:passed", "ABCDF:openfigi_isin:unverified"]);
    const otherLink = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: other.id }, include: { marketSymbol: true } });
    expect(otherLink).toMatchObject({ status: MarketLinkStatus.RESOLVED });
    expect(otherLink.marketSymbol?.symbol).toBe("QQZG");
    expect(shared(otherLink)).toEqual(["QQZF:openfigi_isin:unverified", "QQZG:openfigi_isin:passed"]);
  });

  it("chooses the passing listing closest to the trades, and keeps the order on a tie", async () => {
    const { prices, ids, providers } = fakeProviders();
    const context = await createContext();
    const venues = (isin: string) =>
      ids.listings.set(isin, [
        { ticker: "XYZ", exchCode: "IM", name: "SYNTHETIC XYZ SA", securityType: "Common Stock", marketSector: "Equity" },
        { ticker: "XYZ", exchCode: "FP", name: "SYNTHETIC XYZ SA", securityType: "Common Stock", marketSector: "Equity" }
      ]);
    // Traded in Paris: Milan's closes are half a percent away, and also pass the check.
    const paris = await createInstrument({ symbol: "XYZ", exchange: null, currency: "EUR", isin: "FR00SY000307" });
    await trade(context, paris.id, "2024-01-03", "BUY", "10", "40", "EUR");
    await trade(context, paris.id, "2024-01-05", "BUY", "10", "40.02", "EUR");
    venues("FR00SY000307");
    prices.set("XYZ.MI", flat("40.2"), { currency: "EUR", timeZone: "Europe/Rome" });
    prices.set("XYZ.PA", flat("40"), { currency: "EUR", timeZone: "Europe/Paris" });

    await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    const link = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: paris.id }, include: { marketSymbol: true } });
    expect(link).toMatchObject({ status: MarketLinkStatus.RESOLVED, method: "openfigi_isin", priceCheckPassed: true });
    expect(link.marketSymbol?.symbol).toBe("XYZ.PA");
    expect(shared(link)).toEqual(["XYZ.MI:openfigi_isin:passed", "XYZ.PA:openfigi_isin:passed"]);

    // Equal agreement: the first in order stays.
    await resetDatabase();
    const fresh = fakeProviders();
    const again = await createContext();
    const tie = await createInstrument({ symbol: "XYZ", exchange: null, currency: "EUR", isin: "FR00SY000406" });
    await trade(again, tie.id, "2024-01-03", "BUY", "10", "40", "EUR");
    fresh.ids.listings.set("FR00SY000406", [
      { ticker: "XYZ", exchCode: "IM", name: "SYNTHETIC XYZ SA", securityType: "Common Stock", marketSector: "Equity" },
      { ticker: "XYZ", exchCode: "FP", name: "SYNTHETIC XYZ SA", securityType: "Common Stock", marketSector: "Equity" }
    ]);
    fresh.prices.set("XYZ.MI", flat("40"), { currency: "EUR", timeZone: "Europe/Rome" });
    fresh.prices.set("XYZ.PA", flat("40"), { currency: "EUR", timeZone: "Europe/Paris" });
    await resolveInstrumentLinks({ prisma, providers: fresh.providers, now: NOW_1, facts: await factsOf(again) });
    const tied = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: tie.id }, include: { marketSymbol: true } });
    expect(tied.marketSymbol?.symbol).toBe("XYZ.MI");
  });

  it("fetches at most five candidates, at most two of them the search's fund matches", async () => {
    const { prices, ids, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "SYNFZ", exchange: null, currency: "USD", isin: FUND_ISIN });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "12.5");
    prices.isinMatches.set(FUND_ISIN, [
      ...["0P0000ZZZ1", "0P0000ZZZ2", "0P0000ZZZ3", "0P0000ZZZ4"].map((symbol) => ({ symbol, fund: true })),
      { symbol: "SYNFL", fund: false }
    ]);
    ids.listings.set(FUND_ISIN, ["SYNFA", "SYNFB", "SYNFC", "SYNFD"].map((ticker) => ({ ticker, exchCode: "US", name: null, securityType: null, marketSector: null })));

    await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    expect(prices.calls.map((call) => call.symbol)).toEqual(["0P0000ZZZ1", "0P0000ZZZ2", "SYNFA", "SYNFB", "SYNFC"]);
  });

  it("schedules a retry the next day when a failed search let a lower-ranked listing resolve, and the retry can choose the search's fund", async () => {
    const { prices, ids, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "SYNFZ", exchange: null, currency: "USD", isin: FUND_ISIN });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "12.5");
    ids.listings.set(FUND_ISIN, [{ ticker: "SYNFX", exchCode: "US", name: "SYNTHETIC FUND Z", securityType: "Open-End Fund", marketSector: "Equity" }]);
    prices.set("SYNFX", flat("12.5"));
    prices.set("0P0000ZZZ1", flat("12.5"));
    prices.searchFailure = "unavailable";

    await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    const first = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id }, include: { marketSymbol: true } });
    expect(first).toMatchObject({ status: MarketLinkStatus.RESOLVED, method: "openfigi_isin" });
    expect(first.marketSymbol?.symbol).toBe("SYNFX");
    expect(day(first)).toBe("2024-01-12");
    expect(await pendingInstruments(prisma, await factsOf(context), new Date("2024-01-11T12:00:00Z"))).toBe(0);
    expect(await resolveInstrumentLinks({ prisma, providers, now: new Date("2024-01-11T12:00:00Z"), facts: await factsOf(context) })).toMatchObject({ considered: 0 });

    prices.searchFailure = null;
    prices.isinMatches.set(FUND_ISIN, [{ symbol: "0P0000ZZZ1", fund: true }]);
    const retryDay = new Date("2024-01-12T10:00:00Z");
    expect(await pendingInstruments(prisma, await factsOf(context), retryDay)).toBe(1);
    await resolveInstrumentLinks({ prisma, providers, now: retryDay, facts: await factsOf(context) });
    const second = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id }, include: { marketSymbol: true } });
    expect(second).toMatchObject({ status: MarketLinkStatus.RESOLVED, method: "yahoo_isin", nextAttemptAt: null });
    expect(second.marketSymbol?.symbol).toBe("0P0000ZZZ1");
    expect(await pendingInstruments(prisma, await factsOf(context), new Date("2024-02-01T00:00:00Z"))).toBe(0);
  });

  it("retries the next day after a candidate's transient failure, and keeps a link whose re-check cannot finish", async () => {
    const { prices, ids, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "QQZ", exchange: null, currency: "USD", figi: "BBG00TESTQQZ" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "8");
    ids.listings.set("BBG00TESTQQZ", [
      { ticker: "QQZA", exchCode: "US", name: null, securityType: null, marketSector: null },
      { ticker: "QQZB", exchCode: "US", name: null, securityType: null, marketSector: null }
    ]);
    prices.set("QQZA", flat("8"));
    prices.set("QQZB", flat("8"));
    prices.transientSymbols.add("QQZA");

    await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    const first = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id }, include: { marketSymbol: true } });
    expect(first.marketSymbol?.symbol).toBe("QQZB");
    expect(first).toMatchObject({ status: MarketLinkStatus.RESOLVED });
    expect(day(first)).toBe("2024-01-12");

    // On the retry both fail: the link stays as it was, due again the next day.
    prices.transientSymbols.add("QQZB");
    const retryDay = new Date("2024-01-12T10:00:00Z");
    const report = await resolveInstrumentLinks({ prisma, providers, now: retryDay, facts: await factsOf(context) });
    expect(report.results[0]).toMatchObject({ status: MarketLinkStatus.RESOLVED, written: false });
    const kept = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id }, include: { marketSymbol: true } });
    expect(kept.marketSymbol?.symbol).toBe("QQZB");
    expect(kept.checkedAt.toISOString().slice(0, 10)).toBe("2024-01-10");
    expect(day(kept)).toBe("2024-01-14");
    expect(await pendingInstruments(prisma, await factsOf(context), retryDay)).toBe(0);
  });

  it("takes the first unverified listing without fetching the rest when no trade has a price, and re-checks it weekly", async () => {
    const { prices, ids, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "QQZ", exchange: null, currency: "USD", figi: "BBG00TESTQQZ" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "8");
    ids.listings.set("BBG00TESTQQZ", [
      { ticker: "QQZA", exchCode: "US", name: null, securityType: null, marketSector: null },
      { ticker: "QQZB", exchCode: "US", name: null, securityType: null, marketSector: null }
    ]);
    prices.set("QQZA", flat("8"));
    prices.set("QQZB", flat("8"));
    const facts = await factsOf(context);
    facts.set(instrument.id, { ...facts.get(instrument.id)!, trades: [] });

    await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts });
    expect(prices.calls.map((call) => call.symbol)).toEqual(["QQZA"]);
    const link = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id }, include: { marketSymbol: true } });
    expect(link).toMatchObject({ status: MarketLinkStatus.RESOLVED_UNVERIFIED, method: "openfigi_figi", priceCheckPassed: null });
    expect(link.marketSymbol?.symbol).toBe("QQZA");
    expect(day(link)).toBe("2024-01-18");
    expect(await pendingInstruments(prisma, facts, new Date("2024-01-17T12:00:00Z"))).toBe(0);
    expect(await pendingInstruments(prisma, facts, new Date("2024-01-18T00:00:00Z"))).toBe(1);
  });

  it("moves to the next candidate after a cross-check failure", async () => {
    const { prices, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "WRG", exchange: "XLON", currency: "GBX" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "500", "GBX");
    await trade(context, instrument.id, "2024-01-05", "BUY", "10", "505", "GBX");
    // A different company on the bare ticker, the right one on .L.
    prices.set("WRG", Object.fromEntries(weekdays("2023-12-01", "2024-01-10").map((date) => [date, "12.5"])), { currency: "USD" });
    prices.set("WRG.L", Object.fromEntries(weekdays("2023-12-01", "2024-01-10").map((date) => [date, "502"])), { currency: "GBp", timeZone: "Europe/London" });

    await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    const link = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id }, include: { marketSymbol: true } });
    expect(link).toMatchObject({ status: MarketLinkStatus.RESOLVED, method: "exchange_suffix" });
    expect(link.marketSymbol?.symbol).toBe("WRG.L");
    expect((link.candidates as Array<{ symbol: string; outcome: string }>).map((candidate) => `${candidate.symbol}:${candidate.outcome}`)).toEqual([
      "WRG:price_check_failed",
      "WRG.L:passed"
    ]);
    // The failing candidate's fetch is audited but creates no listing.
    expect(await prisma.marketSymbol.count({ where: { symbol: "WRG" } })).toBe(0);
    expect(await prisma.marketDataFetch.count({ where: { requestKey: { startsWith: "WRG " } } })).toBe(1);
  });

  it("records PRICE_CHECK_FAILED when the only listing disagrees, retried weekly", async () => {
    const { prices, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "MIS", exchange: "NASDAQ" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "40");
    prices.set("MIS", Object.fromEntries(weekdays("2023-12-01", "2024-01-10").map((date) => [date, "4000"])));
    await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    const link = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id } });
    expect(link).toMatchObject({ status: MarketLinkStatus.PRICE_CHECK_FAILED, marketSymbolId: null });
    expect(link.priceCheckPassed).toBe(false);
    // A day, rounded up (review finding 2): NOW_1 is 2024-01-10T23:00Z.
    expect(link.nextAttemptAt?.toISOString()).toBe("2024-01-18T00:00:00.000Z");
  });

  it("never takes a listing whose provider states no currency from a user's trades; an admin can link it by stating one", async () => {
    const { prices, providers } = fakeProviders();
    const context = await createContext();
    const admin = (await createContext("admin@example.test", UserRole.ADMIN)).user;
    const instrument = await createInstrument({ symbol: "NUL", exchange: "NASDAQ" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "20");
    prices.set("NUL", Object.fromEntries(weekdays("2023-12-01", "2024-01-10").map((date) => [date, "20.1"])), { currency: null });
    const report = await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    // The user's trades are in dollars, but nothing the provider said makes the listing a dollar one.
    expect(report.results[0]).toMatchObject({ status: MarketLinkStatus.UNRESOLVED, symbol: null, written: true });
    expect(report.results[0].candidates.map((c) => `${c.symbol}:${c.outcome}`)).toEqual(["NUL:no_currency"]);
    const link = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id } });
    expect(link).toMatchObject({ status: MarketLinkStatus.UNRESOLVED, marketSymbolId: null });
    expect(link.candidates).toEqual([{ symbol: "NUL", method: "ledger_symbol", outcome: "no_currency", detail: "provider gave no quote currency" }]);
    expect(await prisma.marketSymbol.count({ where: { symbol: "NUL", quoteCurrency: { not: null } } })).toBe(0);

    // An admin links it only by stating the currency, recorded as the admin's statement.
    const facts = (await factsOf(context)).get(instrument.id);
    const refused = await setManualMarketLink({ prisma, providers, actor: admin, instrumentId: instrument.id, input: { symbol: "NUL" }, now: NOW_1, facts }).catch((error) => error);
    expect(refused).toMatchObject({ status: 422, message: expect.stringContaining("state the listing's currency") });
    const linked = await setManualMarketLink({ prisma, providers, actor: admin, instrumentId: instrument.id, input: { symbol: "NUL", currency: "USD" }, now: NOW_1, facts });
    expect(linked).toMatchObject({ status: MarketLinkStatus.MANUAL, forced: false, priceCheck: { passed: true } });
    // An admin's statement: no provider text, and not a trade inference (`currencyInferred` false).
    expect(await prisma.marketSymbol.findFirstOrThrow({ where: { symbol: "NUL" } })).toMatchObject({ quoteCurrency: "USD", providerCurrencyRaw: null, currencyInferred: false });
    expect(linked.candidate?.detail).toContain("as an admin stated it");
    // A stated currency the provider contradicts is refused.
    prices.set("NUL", Object.fromEntries(weekdays("2023-12-01", "2024-01-10").map((date) => [date, "20.1"])), { currency: "EUR" });
    await expect(
      setManualMarketLink({ prisma, providers, actor: admin, instrumentId: instrument.id, input: { symbol: "NUL", currency: "USD" }, now: NOW_1, facts })
    ).rejects.toMatchObject({ status: 422, message: expect.stringContaining("states its currency as EUR") });
  });

  it("a dry run fetches but writes nothing", async () => {
    const { prices, providers } = fakeProviders();
    const { context } = await setupXyz(prices);
    const before = await prisma.marketDataFetch.count();
    const report = await resolveInstrumentLinks({ prisma, providers, now: NOW_1, dryRun: true, facts: await factsOf(context) });
    expect(report.results).toEqual([expect.objectContaining({ ledgerSymbol: "XYZ", status: MarketLinkStatus.RESOLVED, symbol: "XYZ", held: true, written: false })]);
    expect(prices.calls.map((call) => call.symbol)).toEqual(["XYZ"]);
    expect(await prisma.instrumentMarketLink.count()).toBe(0);
    expect(await prisma.marketDataFetch.count()).toBe(before);
    expect(await prisma.marketSymbol.count({ where: { symbol: "XYZ" } })).toBe(0);
  });
});

describe("shared resolution decisions", () => {
  const flat = (close: string) => Object.fromEntries(weekdays("2023-12-01", "2024-01-10").map((date) => [date, close]));
  const NOW_2 = new Date("2024-01-11T23:00:00Z");
  const listing = (symbol: string) => prisma.marketSymbol.findFirstOrThrow({ where: { symbol } });
  const linkOf = (instrumentId: string) => prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId } });

  it("never lets one user's trade currency replace the currency a shared listing already records", async () => {
    const { prices, providers } = fakeProviders();
    const first = await createContext("currency-first@example.test");
    const second = await createContext("currency-second@example.test");
    const confirmed = await createInstrument({ symbol: "CURQ", exchange: "NASDAQ" });
    const inferred = await createInstrument({ symbol: "NULQ", exchange: "NASDAQ" });
    for (const instrument of [confirmed, inferred]) {
      await trade(first, instrument.id, "2024-01-03", "BUY", "10", "20");
      // The second user's trades are in pounds at the same figures.
      await trade(second, instrument.id, "2024-01-04", "BUY", "10", "20", "GBP");
    }
    prices.set("CURQ", flat("20.1"), { currency: "USD" });
    prices.set("NULQ", flat("20.1"), { currency: null });
    await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(first) });
    expect(await listing("CURQ")).toMatchObject({ quoteCurrency: "USD", providerCurrencyRaw: "USD", currencyInferred: false });
    // The first user's trade currency is not the listing's: it records none.
    expect(await prisma.marketSymbol.count({ where: { symbol: "NULQ", quoteCurrency: { not: null } } })).toBe(0);
    expect((await linkOf(inferred.id)).status).toBe(MarketLinkStatus.UNRESOLVED);

    // Later charts omit the currency, and the second user's request re-checks both.
    prices.set("CURQ", flat("20.1"), { currency: null });
    const report = await resolveInstrumentLinks({ prisma, providers, now: NOW_2, instrumentIds: [confirmed.id, inferred.id], facts: await factsOf(second) });
    expect(await listing("CURQ")).toMatchObject({ quoteCurrency: "USD", providerCurrencyRaw: "USD", currencyInferred: false });
    expect(await prisma.marketSymbol.count({ where: { symbol: "NULQ", quoteCurrency: { not: null } } })).toBe(0);
    // The check read the closes in the currency the listing records, as every holder's valuation
    // does; the second user's pounds do not make the other listing a pound one either.
    expect(report.results.map((result) => result.status)).toEqual([MarketLinkStatus.PRICE_CHECK_FAILED, MarketLinkStatus.UNRESOLVED]);
    expect(report.results[0].candidates[0].detail).toContain("as the listing records it");
    expect(report.results[1].candidates.map((c) => c.outcome)).toEqual(["no_currency"]);
  });

  it("leaves a decision recorded while it fetched, and keeps a need an import lowered meanwhile", async () => {
    const { prices, providers } = fakeProviders();
    const context = await createContext();
    const admin = (await createContext("admin@example.test", UserRole.ADMIN)).user;
    const fresh = await createInstrument({ symbol: "RACQ", exchange: "NASDAQ" });
    const decided = await createInstrument({ symbol: "RACS", exchange: "NASDAQ" });
    const extended = await createInstrument({ symbol: "RACR", exchange: "NASDAQ" });
    for (const instrument of [fresh, decided, extended]) await trade(context, instrument.id, "2024-01-03", "BUY", "10", "20");
    const noMarketData = (instrumentId: string, now: Date) => setManualMarketLink({ prisma, actor: admin, instrumentId, input: { noMarketData: true }, now });

    // No link yet: an admin decides the instrument has no market data while its listing is fetched.
    prices.set("RACQ", flat("20.1"));
    prices.onFetch = async (symbol) => {
      if (symbol === "RACQ") await noMarketData(fresh.id, NOW_1);
    };
    const first = await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    expect(first.results.find((result) => result.instrumentId === fresh.id)).toMatchObject({ status: MarketLinkStatus.RESOLVED, written: false });
    expect(first.changedInstrumentIds).not.toContain(fresh.id);
    expect(await linkOf(fresh.id)).toMatchObject({ status: MarketLinkStatus.NO_MARKET_DATA, marketSymbolId: null, manualByUserId: admin.id });
    // The other two found nothing and are retried on the 18th.
    expect((await linkOf(decided.id)).status).toBe(MarketLinkStatus.UNRESOLVED);
    expect((await linkOf(extended.id)).status).toBe(MarketLinkStatus.UNRESOLVED);

    // On the retry: a decision for one and an earlier need for the other arrive while they are fetched.
    prices.set("RACS", flat("20.1"));
    prices.set("RACR", flat("20.1"));
    const retry = new Date("2024-01-18T12:00:00Z");
    prices.onFetch = async (symbol) => {
      if (symbol === "RACS") await noMarketData(decided.id, retry);
      if (symbol === "RACR") await recordNeeds({ instrumentId: extended.id, tradeDate: new Date("2021-06-01T15:00:00Z"), currency: "USD" });
    };
    const second = await resolveInstrumentLinks({ prisma, providers, now: retry, facts: await factsOf(context) });
    prices.onFetch = null;
    expect(second.results.find((result) => result.instrumentId === decided.id)).toMatchObject({ written: false });
    expect(await linkOf(decided.id)).toMatchObject({ status: MarketLinkStatus.NO_MARKET_DATA, marketSymbolId: null, manualByUserId: admin.id });
    const published = await linkOf(extended.id);
    expect(published).toMatchObject({ status: MarketLinkStatus.RESOLVED, method: "ledger_symbol" });
    expect(fromDbDate(published.neededFrom!)).toBe("2021-01-01");
  });

  it("retries the next day when a failed FX request left a listing that needed conversion uncompared", async () => {
    const { prices, ids, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "FXQ", exchange: null, currency: "USD", figi: "BBG00TESTFXQ" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "8");
    ids.listings.set("BBG00TESTFXQ", [
      { ticker: "FXQ", exchCode: "US", name: null, securityType: null, marketSector: null },
      { ticker: "FXQL", exchCode: "LN", name: null, securityType: null, marketSector: null }
    ]);
    prices.set("FXQ", flat("8"));
    prices.set("FXQL.L", flat("640"), { currency: "GBp", timeZone: "Europe/London" });
    const failingFx: FxProvider = {
      id: "frankfurter",
      async fetchRange() {
        return { kind: "error", retryable: true, message: "HTTP 503", raw: raw(503, "unavailable") };
      }
    };

    await resolveInstrumentLinks({ prisma, providers: { ...providers, fx: failingFx }, now: NOW_1, facts: await factsOf(context) });
    const link = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id }, include: { marketSymbol: true } });
    expect(link).toMatchObject({ status: MarketLinkStatus.RESOLVED });
    expect(link.marketSymbol?.symbol).toBe("FXQ");
    expect((link.candidates as Array<{ symbol: string; outcome: string }>).map((c) => `${c.symbol}:${c.outcome}`)).toEqual(["FXQ:passed", "FXQL.L:unverified"]);
    // The London listing's comparison never happened: the choice is made again the next day.
    expect(link.nextAttemptAt?.toISOString()).toBe("2024-01-12T00:00:00.000Z");
  });

  it("chooses the fund's own listing in its trades' currency whether or not FX rates are stored", async () => {
    const { prices, ids, providers, fx } = fakeProviders();
    const context = await createContext();
    // A fund bought in London in pounds; OpenFIGI names its London line and a line in euros.
    const instrument = await createInstrument({ symbol: "FNDQ", exchange: "LSE", currency: "GBP", figi: "BBG00TESTFND" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "10", "GBP");
    ids.listings.set("BBG00TESTFND", [
      { ticker: "FNDQ", exchCode: "LN", name: null, securityType: null, marketSector: null },
      { ticker: "FNDE", exchCode: "GY", name: null, securityType: null, marketSector: null }
    ]);
    // The London close sits a point off the trade; the euro line converts to the trade's price exactly.
    prices.set("FNDQ.L", flat("10.10"), { currency: "GBP", timeZone: "Europe/London" });
    prices.set("FNDE.DE", flat("11.764705882353"), { currency: "EUR", timeZone: "Europe/Berlin" });
    const outcomes = (report: { results: Array<{ symbol: string | null; candidates: Array<{ symbol: string; outcome: string }> }> }) => ({
      symbol: report.results[0].symbol,
      candidates: report.results[0].candidates.map((c) => `${c.symbol}:${c.outcome}`)
    });

    // No FX for the conversion: the euro line is only unverified.
    const rates = fx.rates;
    fx.rates = new Map();
    const withoutFx = outcomes(await resolveInstrumentLinks({ prisma, providers, now: NOW_1, dryRun: true, facts: await factsOf(context) }));
    expect(withoutFx).toEqual({ symbol: "FNDQ.L", candidates: ["FNDQ.L:passed", "FNDE.DE:unverified"] });

    // With FX the euro line passes, nearer the trade; the choice is the same.
    fx.rates = rates;
    const withFx = outcomes(await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) }));
    expect(withFx).toEqual({ symbol: "FNDQ.L", candidates: ["FNDQ.L:passed", "FNDE.DE:passed"] });
    expect((await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id }, include: { marketSymbol: true } })).marketSymbol?.symbol).toBe("FNDQ.L");
  });

  it("resolves again by an ISIN the catalogue learned after the link was resolved", async () => {
    const { prices, ids, providers } = fakeProviders();
    const context = await createContext();
    // Synthetic: an ISIN whose check digit agrees, and an Interactive Brokers contract id.
    const isin = "US0000WPRT01";
    const conid = { source: "ibkr", aliasType: "conid", aliasValue: "930001" };
    const instrument = await createInstrument({ symbol: "LRNQ", exchange: "NYSE" });
    await prisma.instrumentAlias.create({ data: { instrumentId: instrument.id, ...conid } });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "20");
    prices.set("LRNQ", flat("20.1"));
    await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    expect(await linkOf(instrument.id)).toMatchObject({ status: MarketLinkStatus.RESOLVED, method: "ledger_symbol", nextAttemptAt: null });
    expect(ids.calls).toEqual([]);

    // A later statement names the contract with its ISIN: the contract id finds the instrument, and the ISIN becomes an alias.
    await prisma.$transaction((tx) => resolveInstrument(tx, { symbol: "LRNQ", exchange: "NYSE", isin, aliases: [conid] }));
    expect(await prisma.instrumentAlias.count({ where: { instrumentId: instrument.id, source: "canonical", aliasType: "isin", aliasValue: isin } })).toBe(1);
    expect((await prisma.instrument.findUniqueOrThrow({ where: { id: instrument.id } })).isin).toBeNull();
    // The link is due again, and the facts carry the ISIN.
    expect((await linkOf(instrument.id)).nextAttemptAt?.toISOString()).toBe("2024-01-10T00:00:00.000Z");
    const facts = await factsOf(context);
    expect(facts.get(instrument.id)?.instrument.isin).toBe(isin);

    ids.listings.set(isin, [{ ticker: "LRNQ", exchCode: "US", name: "LEARNED ISIN CORP", securityType: "Common Stock", marketSector: "Equity" }]);
    const report = await resolveInstrumentLinks({ prisma, providers, now: NOW_2, facts });
    expect(report.considered).toBe(1);
    expect(ids.calls).toEqual([[{ idType: "ID_ISIN", idValue: isin }]]);
    expect(await linkOf(instrument.id)).toMatchObject({ status: MarketLinkStatus.RESOLVED, method: "openfigi_isin", nextAttemptAt: null });
  });
});

describe("re-check residuals", () => {
  const flat = (close: string, from: LocalDate = "2023-12-01", to: LocalDate = "2024-01-10") => Object.fromEntries(weekdays(from, to).map((date) => [date, close]));
  const NOW_2 = new Date("2024-01-11T23:00:00Z");
  const linkOf = (instrumentId: string) => prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId }, include: { marketSymbol: true } });
  const listing = (symbol: string) => prisma.marketSymbol.findFirstOrThrow({ where: { symbol } });
  const failingFx: FxProvider = {
    id: "frankfurter",
    async fetchRange() {
      return { kind: "error", retryable: true, message: "HTTP 503", raw: raw(503, "unavailable") };
    }
  };
  const figi = (ticker: string, exchCode: string): FigiListing => ({ ticker, exchCode, name: null, securityType: null, marketSector: null });

  it("leaves a listing's currency alone when a refreshed chart states none, so a provider's answer stored meanwhile stays", async () => {
    const { prices, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "RCUR", exchange: "NASDAQ" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "20");
    prices.set("RCUR", flat("20.1"), { currency: "USD" });
    await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    // The chart then omits its currency; while the refresh fetches it, another request stores the provider's corrected answer.
    prices.set("RCUR", flat("20.1", "2023-12-01", "2024-01-11"), { currency: null });
    prices.onFetch = async (symbol) => {
      if (symbol === "RCUR") await prisma.marketSymbol.updateMany({ where: { symbol: "RCUR" }, data: { quoteCurrency: "CAD", providerCurrencyRaw: "CAD", currencyInferred: false } });
    };
    await refreshMarketData({ prisma, providers, now: NOW_2, symbols: ["RCUR"], fx: false });
    prices.onFetch = null;
    expect(await listing("RCUR")).toMatchObject({ quoteCurrency: "CAD", providerCurrencyRaw: "CAD", currencyInferred: false });
  });

  it("does not publish when the currency a stored listing gave the check changed before publication", async () => {
    const { prices, ids, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "CUA", exchange: "NASDAQ", figi: "BBG00TESTCUA" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "20");
    ids.listings.set("BBG00TESTCUA", [figi("CUA", "US"), figi("CUB", "US")]);
    // The listing records the provider's dollars; today's chart states no currency.
    await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: "CUA", quoteCurrency: "USD", providerCurrencyRaw: "USD" } });
    prices.set("CUA", flat("20.1"), { currency: null });
    // While the next candidate is fetched, another request stores a corrected currency for the first.
    prices.onFetch = async (symbol) => {
      if (symbol === "CUB") await prisma.marketSymbol.updateMany({ where: { symbol: "CUA" }, data: { quoteCurrency: "CAD", providerCurrencyRaw: "CAD" } });
    };
    const report = await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    prices.onFetch = null;
    expect(report.results[0]).toMatchObject({ status: MarketLinkStatus.RESOLVED, symbol: "CUA", written: false, publication: "skipped" });
    expect(report).toMatchObject({ published: 0, publicationSkipped: 1 });
    expect(await prisma.instrumentMarketLink.count({ where: { instrumentId: instrument.id } })).toBe(0);
    expect(await listing("CUA")).toMatchObject({ quoteCurrency: "CAD" });
    // The user's need is still recorded.
    expect(fromDbDate((await prisma.instrumentMarketNeed.findUniqueOrThrow({ where: { instrumentId: instrument.id } })).neededFrom)).toBe("2024-01-01");
  });

  it("keeps a verified link while the listing that would replace it won only because another's comparison could not be made", async () => {
    const { prices, ids, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "KPZ", exchange: null, figi: "BBG00TESTKPZ" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "10");
    await trade(context, instrument.id, "2024-01-09", "BUY", "10", "10");
    ids.listings.set("BBG00TESTKPZ", [figi("KPA", "US"), figi("KPL", "LN")]);
    // The dollar line passes four percent off; the London line converts to the trades exactly.
    prices.set("KPA", flat("10.4"));
    prices.set("KPL.L", flat("800"), { currency: "GBp", timeZone: "Europe/London" });
    await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    expect((await linkOf(instrument.id)).marketSymbol?.symbol).toBe("KPL.L");

    // A re-check with no rates stored and the FX provider down: the London line cannot be compared.
    await prisma.fxRate.deleteMany();
    const recheck = await resolveInstrumentLinks({ prisma, providers: { ...providers, fx: failingFx }, now: NOW_2, instrumentIds: [instrument.id], facts: await factsOf(context) });
    // The report shows the kept link's own listing; the listing that won the incomplete comparison is shown apart.
    expect(recheck.results[0]).toMatchObject({ symbol: "KPL.L", method: "openfigi_figi", quoteCurrency: "GBX", status: MarketLinkStatus.RESOLVED, publication: "kept", written: false });
    expect(recheck.results[0].evaluated).toMatchObject({ symbol: "KPA", status: MarketLinkStatus.RESOLVED, method: "openfigi_figi", quoteCurrency: "USD", priceCheck: { passed: true } });
    expect(recheck.kept).toBe(1);
    const kept = await linkOf(instrument.id);
    expect(kept).toMatchObject({ status: MarketLinkStatus.RESOLVED, method: "openfigi_figi" });
    expect(kept.marketSymbol?.symbol).toBe("KPL.L");
    // The choice is made again the next day.
    expect(kept.nextAttemptAt?.toISOString()).toBe("2024-01-13T00:00:00.000Z");
  });

  it("retries the next day when a later candidate needed a currency the run's one FX request did not ask for", async () => {
    const { prices, ids, fx, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "KQZ", exchange: null, figi: "BBG00TESTKQZ" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "10");
    ids.listings.set("BBG00TESTKQZ", [figi("KQL", "LN"), figi("KQS", "SW")]);
    prices.set("KQL.L", flat("800"), { currency: "GBp", timeZone: "Europe/London" });
    prices.set("KQS.SW", flat("8.94"), { currency: "CHF", timeZone: "Europe/Zurich" });
    const report = await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    // One FX request, made for the first candidate's currencies; the second's could not be converted.
    expect(fx.calls).toHaveLength(1);
    expect(report.results[0].candidates.map((c) => c.outcome).sort()).toEqual(["passed", "unverified"]);
    const link = await linkOf(instrument.id);
    expect(link.status).toBe(MarketLinkStatus.RESOLVED);
    expect(link.nextAttemptAt?.toISOString()).toBe("2024-01-12T00:00:00.000Z");
    // The shared audit's key for the identifier request does not say how many identifiers were asked about.
    expect((await prisma.marketDataFetch.findMany({ where: { provider: "openfigi" } })).map((row) => row.requestKey)).toEqual(["openfigi mapping"]);
  });

  it("asks for FX when a stored rate is near the range's start but not near a trade's own date", async () => {
    const { prices, ids, fx, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "KRZ", exchange: null, figi: "BBG00TESTKRZ" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "10");
    ids.listings.set("BBG00TESTKRZ", [figi("KRL", "LN")]);
    prices.set("KRL.L", flat("800"), { currency: "GBp", timeZone: "Europe/London" });
    // Rates stored only for the first days of December.
    const fetchedAt = new Date();
    for (const [quote, rate] of [["USD", "1.0625"], ["GBP", "0.85"]]) {
      await prisma.fxRate.createMany({ data: weekdays("2023-12-01", "2023-12-05").map((date) => ({ source: "frankfurter-ecb", base: "EUR", quote, date: toDbDate(date), rate, fetchedAt })) });
    }
    const report = await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    expect(fx.calls).toHaveLength(1);
    expect(report.results[0].candidates.map((c) => `${c.symbol}:${c.outcome}`)).toEqual(["KRL.L:passed"]);
    expect((await linkOf(instrument.id)).nextAttemptAt).toBeNull();
  });

  it("never lets a slower re-check publish over one made the same day", async () => {
    const { prices, ids, providers } = fakeProviders();
    const first = await createContext("same-day-first@example.test");
    const second = await createContext("same-day-second@example.test");
    const instrument = await createInstrument({ symbol: "SDZ", exchange: null, figi: "BBG00TESTSDZ" });
    await trade(first, instrument.id, "2024-01-03", "BUY", "10", "20");
    await trade(second, instrument.id, "2024-01-04", "BUY", "10", "21");
    ids.listings.set("BBG00TESTSDZ", [figi("SDX", "US"), figi("SDY", "US")]);
    prices.set("SDX", flat("20"));
    prices.set("SDY", flat("21"));
    const morning = new Date("2024-01-11T08:00:00Z");
    const afternoon = new Date("2024-01-11T15:00:00Z");
    await resolveInstrumentLinks({ prisma, providers, now: morning, facts: await factsOf(first) });
    expect((await linkOf(instrument.id)).marketSymbol?.symbol).toBe("SDX");

    // The second user's re-check fetches while the first user's re-check, the same day, confirms SDX.
    const firstFacts = await factsOf(first);
    let ran = false;
    prices.onFetch = async () => {
      if (ran) return;
      ran = true;
      const fast = await resolveInstrumentLinks({ prisma, providers, now: afternoon, instrumentIds: [instrument.id], facts: firstFacts });
      expect(fast.results[0]).toMatchObject({ symbol: "SDX" });
    };
    const slow = await resolveInstrumentLinks({ prisma, providers, now: afternoon, instrumentIds: [instrument.id], facts: await factsOf(second) });
    prices.onFetch = null;
    expect((await linkOf(instrument.id)).marketSymbol?.symbol).toBe("SDX");
    expect(slow.results[0]).toMatchObject({ symbol: "SDY", publication: "skipped", written: false });
  });

  it("does not publish a resolution built from facts read before the catalogue learned an identifier", async () => {
    const { prices, ids, providers } = fakeProviders();
    const context = await createContext();
    // Synthetic: an ISIN whose check digit agrees, and Interactive Brokers contract ids.
    const isin = "US0000WPRT01";
    const linked = await createInstrument({ symbol: "LRNZ", exchange: "NYSE" });
    const unlinked = await createInstrument({ symbol: "LRNY", exchange: "NYSE" });
    const conids = [
      { source: "ibkr", aliasType: "conid", aliasValue: "930011" },
      { source: "ibkr", aliasType: "conid", aliasValue: "930012" }
    ];
    await prisma.instrumentAlias.create({ data: { instrumentId: linked.id, ...conids[0] } });
    await prisma.instrumentAlias.create({ data: { instrumentId: unlinked.id, ...conids[1] } });
    await trade(context, linked.id, "2024-01-03", "BUY", "10", "20");
    prices.set("LRNZ", flat("20.1"));
    prices.set("LRNY", flat("20.1"));
    await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    await trade(context, unlinked.id, "2024-01-04", "BUY", "10", "20");

    // The facts are read; then a statement teaches the catalogue each instrument's ISIN.
    const stale = await factsOf(context);
    await prisma.$transaction((tx) => resolveInstrument(tx, { symbol: "LRNZ", exchange: "NYSE", isin, aliases: [conids[0]] }));
    await prisma.$transaction((tx) => resolveInstrument(tx, { symbol: "LRNY", exchange: "NYSE", isin: "US0000WPRT19", aliases: [conids[1]] }));
    ids.listings.set(isin, [figi("LRNZ", "US")]);
    const report = await resolveInstrumentLinks({ prisma, providers, now: NOW_2, facts: stale });
    // The linked instrument stays due for a resolution by its ISIN; the other still has no link.
    expect(await linkOf(linked.id)).toMatchObject({ method: "ledger_symbol", nextAttemptAt: new Date("2024-01-10T00:00:00Z") });
    expect(await prisma.instrumentMarketLink.count({ where: { instrumentId: unlinked.id } })).toBe(0);
    expect(report.results.map((result) => [result.ledgerSymbol, result.publication])).toEqual([["LRNZ", "skipped"], ["LRNY", "skipped"]]);

    // Fresh facts carry the ISINs, and publish.
    const fresh = await resolveInstrumentLinks({ prisma, providers, now: NOW_2, facts: await factsOf(context) });
    expect(fresh.results.map((result) => result.publication)).toEqual(["published", "published"]);
    expect(await linkOf(linked.id)).toMatchObject({ method: "openfigi_isin", nextAttemptAt: null });
  });

  it("re-resolves once a link an earlier build wrote whose instrument has an ISIN it knows only as an alias, and keeps the link when nothing replaces it", async () => {
    const { prices, ids, providers } = fakeProviders();
    const context = await createContext();
    const isin = "US0000WPRT01";
    const instrument = await createInstrument({ symbol: "LGCY", exchange: "NYSE" });
    await prisma.instrumentAlias.create({ data: { instrumentId: instrument.id, source: "canonical", aliasType: "isin", aliasValue: isin } });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "20");
    // A link as an earlier build left it: resolved by the ledger's ticker, never written with a revision.
    const old = await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: "LGCY", quoteCurrency: "USD", providerCurrencyRaw: "USD" } });
    await prisma.instrumentMarketLink.create({
      data: { instrumentId: instrument.id, marketSymbolId: old.id, status: MarketLinkStatus.RESOLVED, method: "ledger_symbol", candidates: [], checkedAt: NOW_1 }
    });
    // OpenFIGI names a listing the price provider does not have.
    ids.listings.set(isin, [figi("LGCQ", "US")]);
    const once = await resolveInstrumentLinks({ prisma, providers, now: NOW_2, facts: await factsOf(context) });
    expect(once.considered).toBe(1);
    expect(ids.calls).toEqual([[{ idType: "ID_ISIN", idValue: isin }]]);
    expect(once.results[0]).toMatchObject({ publication: "kept", status: MarketLinkStatus.RESOLVED });
    // Its own listing was never rejected, so the working link stays, now with a revision.
    expect(await linkOf(instrument.id)).toMatchObject({ status: MarketLinkStatus.RESOLVED, marketSymbolId: old.id, nextAttemptAt: null, revision: 1 });
    expect((await resolveInstrumentLinks({ prisma, providers, now: NOW_2, facts: await factsOf(context) })).considered).toBe(0);
    expect(await pendingInstruments(prisma, await factsOf(context), NOW_2)).toBe(0);
  });

  it("keeps an import's earlier year when another user's resolution creates the link from a later one", async () => {
    const { prices, providers } = fakeProviders();
    const early = await createContext("need-early@example.test");
    const late = await createContext("need-late@example.test");
    const instrument = await createInstrument({ symbol: "NEDQ", exchange: "NASDAQ" });
    await trade(late, instrument.id, "2023-03-01", "BUY", "10", "20");
    prices.set("NEDQ", flat("20.1", "2018-11-01", "2024-01-10"));
    // While the later user's resolution fetches, the earlier user imports a 2019 trade: no link exists yet.
    let imported = false;
    prices.onFetch = async (symbol) => {
      if (symbol !== "NEDQ" || imported) return;
      imported = true;
      await trade(early, instrument.id, "2019-05-01", "BUY", "1", "20");
    };
    await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(late) });
    prices.onFetch = null;

    // The scheduled refresh plans the listing's history from the earlier year.
    prices.calls.length = 0;
    await refreshMarketData({ prisma, providers, now: NOW_2, fx: false });
    expect(prices.calls.filter((call) => call.symbol === "NEDQ").map((call) => call.from)).toEqual(["2018-12-02"]);
    // The import recorded the need although no link existed yet; the link kept the year it was made from.
    expect(fromDbDate((await prisma.instrumentMarketNeed.findUniqueOrThrow({ where: { instrumentId: instrument.id } })).neededFrom)).toBe("2019-01-01");
  });

  it("counts a publication another decision overtook as not published, in the report and the refresh summary", async () => {
    const { prices, providers } = fakeProviders();
    const context = await createContext();
    const admin = (await createContext("admin@example.test", UserRole.ADMIN)).user;
    const instrument = await createInstrument({ symbol: "LOSQ", exchange: "NASDAQ" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "20");
    prices.set("LOSQ", flat("20.1"));
    prices.onFetch = async (symbol) => {
      if (symbol === "LOSQ") await setManualMarketLink({ prisma, actor: admin, instrumentId: instrument.id, input: { noMarketData: true }, now: NOW_1 });
    };
    const report = await refreshMarketData({ prisma, providers, now: NOW_1, resolveFor: await factsOf(context), fx: false });
    prices.onFetch = null;
    expect(report.linksResolved).toBe(0);
    expect(report.resolution).toMatchObject({ resolved: 1, published: 0, publicationSkipped: 1 });
    expect((await linkOf(instrument.id)).status).toBe(MarketLinkStatus.NO_MARKET_DATA);
  });

  it("takes the instrument, the link, and the listing in one order on the manual and automatic paths", async () => {
    const { prices, providers } = fakeProviders();
    const { context, instrument } = await setupXyz(prices);
    const admin = (await createContext("admin@example.test", UserRole.ADMIN)).user;
    await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    const listingId = (await linkOf(instrument.id)).marketSymbolId!;
    const facts = await factsOf(context);
    const other = new PrismaClient({ datasourceUrl: testDatabaseUrl });
    const lockWaiters = async () =>
      Number((await other.$queryRaw<Array<{ count: bigint }>>`SELECT count(*) AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)[0].count);
    const listingFree = () =>
      other
        .$transaction(async (tx) => {
          await tx.$queryRaw`SELECT 1 FROM "MarketSymbol" WHERE "id" = ${listingId} FOR UPDATE NOWAIT`;
          return true;
        })
        .catch(() => false);
    try {
      for (const write of [
        // The automatic re-check first: a manual link is never re-resolved.
        () => resolveInstrumentLinks({ prisma, providers, now: NOW_2, instrumentIds: [instrument.id], facts }),
        () => setManualMarketLink({ prisma, providers, actor: admin, instrumentId: instrument.id, input: { symbol: "XYZ" }, now: NOW_2, facts: facts.get(instrument.id) })
      ]) {
        // Another transaction holds the link; the write waits for it.
        let release!: () => void;
        const released = new Promise<void>((resolve) => (release = resolve));
        let held!: () => void;
        const holding = new Promise<void>((resolve) => (held = resolve));
        const holder = other.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT 1 FROM "InstrumentMarketLink" WHERE "instrumentId" = ${instrument.id} FOR UPDATE`;
            held();
            await released;
          },
          { timeout: 60_000, maxWait: 10_000 }
        );
        await holding;
        let settled: string | null = null;
        const writing = write().then(
          () => void (settled = "finished"),
          (error: unknown) => void (settled = `failed: ${String(error)}`)
        );
        let waiting = 0;
        let free = false;
        try {
          for (let poll = 0; poll < 200 && settled === null && (waiting = await lockWaiters()) === 0; poll++) await new Promise((resolve) => setTimeout(resolve, 25));
          // While it waits for the link, it holds no lock on the listing.
          free = await listingFree();
        } finally {
          release();
          await holder;
          await writing;
        }
        expect({ waiting: waiting > 0, settled }).toEqual({ waiting: true, settled: "finished" });
        expect(free).toBe(true);
      }
    } finally {
      await other.$disconnect();
    }
  });
});

describe("manual links", () => {
  it("require ADMIN and record manualByUserId", async () => {
    const { prices, providers } = fakeProviders();
    const { context, instrument } = await setupXyz(prices);
    const admin = (await createContext("admin@example.test", UserRole.ADMIN)).user;
    prices.set("XYZ.ALT", xyzCloses(), { splits: [XYZ_SPLIT] });

    await expect(
      setManualMarketLink({ prisma, providers, actor: context.user, instrumentId: instrument.id, input: { symbol: "XYZ.ALT" }, now: NOW_1 })
    ).rejects.toMatchObject({ status: 403 });

    // The lib takes the cross-check's trades as an argument (the route passes the admin's own).
    const facts = (await factsOf(context)).get(instrument.id);
    const result = await setManualMarketLink({ prisma, providers, actor: admin, instrumentId: instrument.id, input: { symbol: "XYZ.ALT" }, note: "primary listing", now: NOW_1, facts });
    expect(result).toMatchObject({ status: MarketLinkStatus.MANUAL, symbol: "XYZ.ALT", forced: false });
    const link = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id }, include: { marketSymbol: true } });
    expect(link).toMatchObject({ status: MarketLinkStatus.MANUAL, method: "manual", manualByUserId: admin.id, note: "primary listing" });
    expect(link.marketSymbol?.symbol).toBe("XYZ.ALT");
    expect(link.priceCheckPassed).toBe(true);
    // The request's own answer carries the figures.
    expect(result.priceCheck).toMatchObject({ anchors: 2, withinBand: 2, passed: true });
    expect(await prisma.marketPrice.count({ where: { marketSymbolId: link.marketSymbolId! } })).toBeGreaterThan(20);

    // MANUAL links are never re-resolved automatically.
    const report = await resolveInstrumentLinks({ prisma, providers, now: new Date("2024-02-01T00:00:00Z"), facts: await factsOf(context) });
    expect(report.considered).toBe(0);
  });

  it("refuse a failing cross-check unless forced, and mark NO_MARKET_DATA", async () => {
    const { prices, providers } = fakeProviders();
    const { context, instrument } = await setupXyz(prices);
    const admin = (await createContext("admin@example.test", UserRole.ADMIN)).user;
    prices.set("OTHER", Object.fromEntries(weekdays("2023-12-01", "2024-01-10").map((date) => [date, "7"])));
    const facts = (await factsOf(context)).get(instrument.id);

    const refusal = await setManualMarketLink({ prisma, providers, actor: admin, instrumentId: instrument.id, input: { symbol: "OTHER" }, now: NOW_1, facts }).catch((error) => error);
    expect(refusal).toBeInstanceOf(MarketLinkError);
    expect(refusal).toMatchObject({ status: 422, priceCheck: { passed: false } });
    expect(await prisma.instrumentMarketLink.count()).toBe(0);

    const forced = await setManualMarketLink({ prisma, providers, actor: admin, instrumentId: instrument.id, input: { symbol: "OTHER", force: true }, now: NOW_1, facts });
    expect(forced).toMatchObject({ status: MarketLinkStatus.MANUAL, forced: true, priceCheck: { passed: false } });

    await expect(setManualMarketLink({ prisma, providers, actor: admin, instrumentId: instrument.id, input: { symbol: "NOPE" }, now: NOW_1, facts })).rejects.toMatchObject({ status: 422 });

    const none = await setManualMarketLink({ prisma, actor: admin, instrumentId: instrument.id, input: { noMarketData: true }, note: "delisted", now: NOW_1 });
    expect(none.status).toBe(MarketLinkStatus.NO_MARKET_DATA);
    const link = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id } });
    expect(link).toMatchObject({ status: MarketLinkStatus.NO_MARKET_DATA, marketSymbolId: null, manualByUserId: admin.id, note: "delisted" });
    prices.calls.length = 0;
    await refreshMarketData({ prisma, providers, now: new Date("2024-01-11T23:00:00Z") });
    expect(prices.calls.map((call) => call.symbol)).not.toContain("XYZ");
    expect(prices.calls.map((call) => call.symbol)).not.toContain("OTHER");

    await expect(setManualMarketLink({ prisma, actor: admin, instrumentId: "missing", input: { noMarketData: true } })).rejects.toMatchObject({ status: 404 });
  });
});

describe("currency provenance, manual-link races, and malformed FX answers", () => {
  const flat = (close: string, from: LocalDate = "2023-12-01", to: LocalDate = "2024-01-10") => Object.fromEntries(weekdays(from, to).map((date) => [date, close]));
  const NOW_2 = new Date("2024-01-11T23:00:00Z");
  const listing = (symbol: string) => prisma.marketSymbol.findFirstOrThrow({ where: { symbol } });
  const linkOf = (instrumentId: string) => prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId }, include: { marketSymbol: true } });
  const figi = (ticker: string, exchCode: string): FigiListing => ({ ticker, exchCode, name: null, securityType: null, marketSector: null });
  /** The test client, with `before` run once just before its next interactive transaction starts. */
  function beforeNextTransaction(before: () => Promise<void>): PrismaClient {
    let pending = true;
    return new Proxy(prisma, {
      get(target, key) {
        if (key === "$transaction" && pending) {
          return async (...args: unknown[]) => {
            pending = false;
            await before();
            return (target.$transaction as (...rest: unknown[]) => unknown).apply(target, args);
          };
        }
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? (value as (...rest: unknown[]) => unknown).bind(target) : value;
      }
    });
  }

  it("clears a listing currency an earlier build inferred from a user's trades, keeping its closes, until a provider states one", async () => {
    const { prices, providers } = fakeProviders();
    const context = await createContext();
    const inferred = await createInstrument({ symbol: "TIQ", exchange: "NASDAQ" });
    const backingOff = await createInstrument({ symbol: "TIB", exchange: "NASDAQ" });
    for (const instrument of [inferred, backingOff]) await trade(context, instrument.id, "2024-01-03", "BUY", "10", "20");
    prices.set("TIQ", flat("20.1"));
    prices.set("TIB", flat("20.1"));
    await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    // What an earlier build stored: the resolving user's trade currency, with no provider text.
    await prisma.marketSymbol.updateMany({ where: { symbol: { in: ["TIQ", "TIB"] } }, data: { providerCurrencyRaw: null, currencyInferred: true } });
    // One of them is backing off after a failure, so this run does not fetch it.
    await prisma.marketSymbol.updateMany({ where: { symbol: "TIB" }, data: { status: MarketSymbolStatus.NOT_FOUND, nextAttemptAt: new Date("2024-02-01T00:00:00Z") } });
    // An admin's statement for a listing whose provider states none is not an inference.
    await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: "ADMQ", quoteCurrency: "USD", providerCurrencyRaw: null, currencyInferred: false } });
    const tiq = await listing("TIQ");
    const tiqChangedAt = tiq.lastChangedAt;
    const closes = await prisma.marketPrice.count({ where: { marketSymbolId: tiq.id } });

    // Today's chart still states no currency.
    prices.set("TIQ", flat("20.1", "2023-12-01", "2024-01-11"), { currency: null });
    prices.calls.length = 0;
    const report = await refreshMarketData({ prisma, providers, now: NOW_2, fx: false });
    expect(prices.calls.map((call) => call.symbol)).not.toContain("TIB");
    for (const symbol of ["TIQ", "TIB"]) expect(await listing(symbol)).toMatchObject({ quoteCurrency: null, providerCurrencyRaw: null, currencyInferred: false });
    expect((await listing("TIB")).status).toBe(MarketSymbolStatus.NOT_FOUND);
    expect(await listing("ADMQ")).toMatchObject({ quoteCurrency: "USD", providerCurrencyRaw: null, currencyInferred: false });
    // Its history is kept, and valuations built on the old unit are stale.
    expect(await prisma.marketPrice.count({ where: { marketSymbolId: tiq.id } })).toBeGreaterThanOrEqual(closes);
    expect(report.changedMarketSymbolIds).toEqual(expect.arrayContaining([tiq.id, (await listing("TIB")).id]));
    expect((await listing("TIQ")).lastChangedAt.getTime()).toBeGreaterThan(tiqChangedAt.getTime());

    // A provider's answer gives it a currency again.
    prices.set("TIQ", flat("20.1", "2023-12-01", "2024-01-12"), { currency: "USD" });
    await refreshMarketData({ prisma, providers, now: new Date("2024-01-12T23:00:00Z"), fx: false });
    expect(await listing("TIQ")).toMatchObject({ quoteCurrency: "USD", providerCurrencyRaw: "USD", currencyInferred: false });
  });

  it("refuses a stated currency when a provider's currency was stored after the check read the listing", async () => {
    const { prices, providers } = fakeProviders();
    const context = await createContext();
    const admin = (await createContext("admin@example.test", UserRole.ADMIN)).user;
    const instrument = await createInstrument({ symbol: "MRA", exchange: "LSE", currency: "GBP" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "20", "GBP");
    prices.set("MRA", flat("20.1"), { currency: null });
    const facts = (await factsOf(context)).get(instrument.id);
    // A refresh stores the provider's dollars after the check read the listing (none), before the link is written.
    const client = beforeNextTransaction(async () => {
      await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: "MRA", quoteCurrency: "USD", providerCurrencyRaw: "USD" } });
    });
    const refused = await setManualMarketLink({ prisma: client, providers, actor: admin, instrumentId: instrument.id, input: { symbol: "MRA", currency: "GBP" }, now: NOW_1, facts }).catch(
      (error: unknown) => error
    );
    expect(refused).toBeInstanceOf(MarketLinkError);
    expect(refused).toMatchObject({ status: 409, message: expect.stringContaining("run the command again") });
    expect(await listing("MRA")).toMatchObject({ quoteCurrency: "USD", providerCurrencyRaw: "USD", currencyInferred: false });
    expect(await prisma.instrumentMarketLink.count({ where: { instrumentId: instrument.id } })).toBe(0);
    // Run again, the statement now contradicts the provider's currency.
    await expect(
      setManualMarketLink({ prisma, providers, actor: admin, instrumentId: instrument.id, input: { symbol: "MRA", currency: "GBP" }, now: NOW_1, facts })
    ).rejects.toMatchObject({ status: 422 });
  });

  it("refuses a manual check that read the listing's stored currency when that currency changed before publication", async () => {
    const { prices, providers } = fakeProviders();
    const context = await createContext();
    const admin = (await createContext("admin@example.test", UserRole.ADMIN)).user;
    const instrument = await createInstrument({ symbol: "MRB", exchange: "NASDAQ" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "20");
    await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: "MRB", quoteCurrency: "USD", providerCurrencyRaw: "USD" } });
    prices.set("MRB", flat("20.1"), { currency: null });
    const facts = (await factsOf(context)).get(instrument.id);
    const client = beforeNextTransaction(async () => {
      await prisma.marketSymbol.updateMany({ where: { symbol: "MRB" }, data: { quoteCurrency: "CAD", providerCurrencyRaw: "CAD" } });
    });
    await expect(
      setManualMarketLink({ prisma: client, providers, actor: admin, instrumentId: instrument.id, input: { symbol: "MRB" }, now: NOW_1, facts })
    ).rejects.toMatchObject({ status: 409 });
    expect(await listing("MRB")).toMatchObject({ quoteCurrency: "CAD", providerCurrencyRaw: "CAD" });
    expect(await prisma.instrumentMarketLink.count({ where: { instrumentId: instrument.id } })).toBe(0);
  });

  it("refuses a slow manual link when another decision was recorded while its provider request was out", async () => {
    const { prices, providers } = fakeProviders();
    const context = await createContext();
    const admin = (await createContext("admin@example.test", UserRole.ADMIN)).user;
    const instrument = await createInstrument({ symbol: "MRV", exchange: "NASDAQ" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "20");
    prices.set("MRV", flat("20.1"));
    await setManualMarketLink({ prisma, actor: admin, instrumentId: instrument.id, input: { noMarketData: true }, note: "first decision", now: NOW_1 });
    const facts = (await factsOf(context)).get(instrument.id);
    prices.onFetch = async (symbol) => {
      if (symbol === "MRV") await setManualMarketLink({ prisma, actor: admin, instrumentId: instrument.id, input: { noMarketData: true }, note: "newer decision", now: NOW_1 });
    };
    const refused = await setManualMarketLink({ prisma, providers, actor: admin, instrumentId: instrument.id, input: { symbol: "MRV" }, now: NOW_1, facts }).catch((error: unknown) => error);
    prices.onFetch = null;
    expect(refused).toBeInstanceOf(MarketLinkError);
    expect(refused).toMatchObject({ status: 409 });
    expect(await linkOf(instrument.id)).toMatchObject({ status: MarketLinkStatus.NO_MARKET_DATA, marketSymbolId: null, note: "newer decision", revision: 2 });
  });

  it("refuses a stated currency that is not a three-letter code before any provider request", async () => {
    const { prices, fx, providers } = fakeProviders();
    const { context, instrument } = await setupXyz(prices);
    const admin = (await createContext("admin@example.test", UserRole.ADMIN)).user;
    const facts = (await factsOf(context)).get(instrument.id);
    for (const currency of ["US D", "dollars", "12", "U$D", "USDX"]) {
      await expect(
        setManualMarketLink({ prisma, providers, actor: admin, instrumentId: instrument.id, input: { symbol: "XYZ", currency }, now: NOW_1, facts })
      ).rejects.toMatchObject({ status: 400, message: "Not a currency code" });
    }
    expect(prices.calls).toEqual([]);
    expect(fx.calls).toEqual([]);
    expect(await prisma.marketDataFetch.count({ where: { provider: { in: ["yahoo", "frankfurter"] } } })).toBe(0);
  });

  it("stores no rate of a currency whose answer had a malformed entry, and leaves its range pending", async () => {
    const { fx } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "FXN", exchange: "NASDAQ" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "1", "10");
    // A full answer with valid first and last dollar rates and one malformed day in between.
    const fetchRange = fx.fetchRange.bind(fx);
    fx.fetchRange = async (range, quotes) => {
      const result = await fetchRange(range, quotes);
      if (result.kind !== "ok") return result;
      return { ...result, rates: result.rates.filter((row) => !(row.quote === "USD" && row.date === "2023-12-15")), malformed: 1, malformedQuotes: ["USD"] };
    };
    const first = await refreshFx(prisma, fx, NOW_1);
    expect(first).toMatchObject({ full: true, incomplete: true, malformedQuotes: ["USD"], missing: [] });
    expect(await prisma.fxRate.count({ where: { quote: "USD" } })).toBe(0);
    expect(await prisma.fxRate.count({ where: { quote: "GBP" } })).toBe(weekdays("2023-12-04", "2024-01-10").length);
    // Preparation does not report the rates complete, and the next run asks for the whole range again.
    expect(await fxFillPending(prisma, new Date("2024-01-11T12:00:00Z"))).toBe(true);
    fx.fetchRange = fetchRange;
    expect(await refreshFx(prisma, fx, new Date("2024-01-11T12:00:00Z"))).toMatchObject({ full: true, range: { from: "2023-12-02" } });
    expect(await prisma.fxRate.count({ where: { quote: "USD", date: toDbDate("2023-12-15") } })).toBe(1);
  });

  it("keeps a working listing when the FX answer for its conversion was malformed", async () => {
    const { prices, ids, fx, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "KMZ", exchange: null, figi: "BBG00TESTKMZ" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "10");
    await trade(context, instrument.id, "2024-01-09", "BUY", "10", "10");
    ids.listings.set("BBG00TESTKMZ", [figi("KMA", "US"), figi("KML", "LN")]);
    // The dollar line passes four percent off; the London line converts to the trades exactly.
    prices.set("KMA", flat("10.4"));
    prices.set("KML.L", flat("800"), { currency: "GBp", timeZone: "Europe/London" });
    await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    expect((await linkOf(instrument.id)).marketSymbol?.symbol).toBe("KML.L");

    // A re-check with no rates stored, and every pound entry of the FX answer malformed.
    await prisma.fxRate.deleteMany();
    const malformedFx: FxProvider = {
      id: "frankfurter",
      async fetchRange(range, quotes) {
        const result = await fx.fetchRange(range, quotes);
        if (result.kind !== "ok") return result;
        const rates = result.rates.filter((row) => row.quote !== "GBP");
        return { ...result, rates, malformed: result.rates.length - rates.length, malformedQuotes: ["GBP"] };
      }
    };
    const recheck = await resolveInstrumentLinks({ prisma, providers: { ...providers, fx: malformedFx }, now: NOW_2, instrumentIds: [instrument.id], facts: await factsOf(context) });
    expect(recheck.results[0]).toMatchObject({ symbol: "KML.L", publication: "kept", written: false });
    expect(recheck.results[0].evaluated).toMatchObject({ symbol: "KMA" });
    const kept = await linkOf(instrument.id);
    expect(kept.marketSymbol?.symbol).toBe("KML.L");
    // The comparison was incomplete: the choice is made again the next day.
    expect(kept.nextAttemptAt?.toISOString()).toBe("2024-01-13T00:00:00.000Z");
    expect(await prisma.fxRate.count({ where: { quote: "GBP" } })).toBe(0);
  });

  it("keeps a working listing whose check failed only on the one trade a malformed FX answer left it", async () => {
    const { prices, ids, fx, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "KMP", exchange: null, figi: "BBG00TESTKMP" });
    // One early trade far from any close, then three that agree with the London line exactly.
    await trade(context, instrument.id, "2023-12-04", "BUY", "10", "13");
    for (const date of ["2024-01-03", "2024-01-08", "2024-01-09"]) await trade(context, instrument.id, date, "BUY", "10", "10");
    ids.listings.set("BBG00TESTKMP", [figi("KPD", "US"), figi("KPM", "LN")]);
    prices.set("KPD", flat("10.4"));
    prices.set("KPM.L", flat("800"), { currency: "GBp", timeZone: "Europe/London" });
    await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    expect((await linkOf(instrument.id)).marketSymbol?.symbol).toBe("KPM.L");

    // A re-check with pound rates stored only around the early trade, and every pound entry of the
    // FX answer malformed: only the outlier can be converted, and the check fails on it alone.
    await prisma.fxRate.deleteMany({ where: { quote: "GBP", date: { gt: toDbDate("2023-12-06") } } });
    const malformedFx: FxProvider = {
      id: "frankfurter",
      async fetchRange(range, quotes) {
        const result = await fx.fetchRange(range, quotes);
        if (result.kind !== "ok") return result;
        const rates = result.rates.filter((row) => row.quote !== "GBP");
        return { ...result, rates, malformed: result.rates.length - rates.length, malformedQuotes: ["GBP"] };
      }
    };
    const recheck = await resolveInstrumentLinks({ prisma, providers: { ...providers, fx: malformedFx }, now: NOW_2, instrumentIds: [instrument.id], facts: await factsOf(context) });
    expect(recheck.results[0].candidates.find((candidate) => candidate.symbol === "KPM.L")).toMatchObject({ outcome: "price_check_failed" });
    expect(recheck.results[0]).toMatchObject({ symbol: "KPM.L", publication: "kept", written: false });
    const kept = await linkOf(instrument.id);
    expect(kept.marketSymbol?.symbol).toBe("KPM.L");
    expect(kept.nextAttemptAt?.toISOString()).toBe("2024-01-13T00:00:00.000Z");
  });
});

describe("FX", () => {
  it("upserts idempotently and extends the range", async () => {
    const { fx } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "FXT", exchange: "NASDAQ" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "1", "10");

    const first = await refreshFx(prisma, fx, NOW_1);
    // The first fill starts 30 days before 1 January of the earliest needed year.
    expect(first).toMatchObject({ currencies: ["GBP", "USD"], full: true, range: { from: "2023-12-02", to: "2024-01-10" } });
    const count = await prisma.fxRate.count();
    expect(count).toBe(first.rowsWritten);
    expect(count).toBe(weekdays("2023-12-04", "2024-01-10").length * 2);

    const again = await refreshFx(prisma, fx, NOW_1);
    expect(again).toMatchObject({ full: false, rowsWritten: 0, changed: false, range: { from: "2024-01-05", to: "2024-01-10" } });
    expect(await prisma.fxRate.count()).toBe(count);

    const later = await refreshFx(prisma, fx, new Date("2024-01-16T12:00:00Z"));
    expect(later.rowsWritten).toBe(4 * 2);
    expect(fromDbDate((await prisma.fxRate.aggregate({ _max: { date: true } }))._max.date!)).toBe("2024-01-16");

    // A new currency triggers one full-range fill; an unpublished one is recorded and not chased.
    const chf = await prisma.instrument.create({ data: { name: "CHF test", symbol: "CHFT", currency: "CHF" } });
    await recordNeeds({ instrumentId: chf.id, tradeDate: new Date("2024-01-05T12:00:00Z"), currency: "ARS" });
    await seedTransaction(prisma, context.user.vault, { accountId: context.account.id, instrumentId: chf.id, source: TransactionSource.MANUAL, type: TransactionType.DIVIDEND, tradeDate: new Date("2024-01-05T12:00:00Z"), currency: "ARS", amount: "1", dedupKey: "ars-1" });
    const withNew = await refreshFx(prisma, fx, new Date("2024-01-16T13:00:00Z"));
    expect(withNew).toMatchObject({ full: true, missing: ["ARS"], currencies: ["ARS", "GBP", "USD"] });
    const afterMissing = await refreshFx(prisma, fx, new Date("2024-01-16T14:00:00Z"));
    expect(afterMissing.full).toBe(false);
  });

  it("backfills a currency whose stored rates begin after the needed range, once", async () => {
    const { fx } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "FXB", exchange: "NASDAQ" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "1", "10");
    await refreshFx(prisma, fx, NOW_1);
    const firstRate = async (quote: string) =>
      fromDbDate((await prisma.fxRate.aggregate({ where: { quote }, _min: { date: true } }))._min.date!);
    expect(await firstRate("USD")).toBe("2023-12-04");

    // An import then records a need two years earlier (or resolution stored only a late range).
    await recordNeeds({ instrumentId: instrument.id, tradeDate: new Date("2022-03-01T15:00:00Z"), currency: "USD" });
    const backfill = await refreshFx(prisma, fx, new Date("2024-01-11T12:00:00Z"));
    expect(backfill).toMatchObject({ full: true, range: { from: "2021-12-02", to: "2024-01-11" } });
    expect(await firstRate("USD")).toBe("2021-12-02");
    expect(await firstRate("GBP")).toBe("2021-12-02");

    const next = await refreshFx(prisma, fx, new Date("2024-01-12T12:00:00Z"));
    expect(next).toMatchObject({ full: false, range: { from: "2024-01-06", to: "2024-01-12" } });
  });

  it("does not ask again on every run for a currency the provider began publishing after the needed range", async () => {
    const { fx } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "FXL", exchange: "SIX", currency: "CHF" });
    await trade(context, instrument.id, "2022-03-01", "BUY", "1", "10", "CHF");
    // The provider has no franc rates before mid-2023.
    fx.startsOn.set("CHF", "2023-06-01");

    const first = await refreshFx(prisma, fx, NOW_1);
    expect(first).toMatchObject({ full: true, currencies: ["CHF", "GBP"], range: { from: "2021-12-02", to: "2024-01-10" } });
    const chf = await prisma.fxRate.aggregate({ where: { quote: "CHF" }, _min: { date: true } });
    expect(fromDbDate(chf._min.date!)).toBe("2023-06-01");

    // The full fetch already asked for everything from the needed start: later runs are incremental.
    for (const now of ["2024-01-11T12:00:00Z", "2024-01-12T12:00:00Z"]) {
      expect((await refreshFx(prisma, fx, new Date(now))).full).toBe(false);
    }
    expect(fx.calls.filter((call) => call.from === "2021-12-02")).toHaveLength(1);

    // A need earlier than that fetch asked for is a new gap, filled once.
    await recordNeeds({ instrumentId: instrument.id, tradeDate: new Date("2020-05-01T15:00:00Z"), currency: "CHF" });
    expect(await refreshFx(prisma, fx, new Date("2024-01-13T12:00:00Z"))).toMatchObject({ full: true, range: { from: "2019-12-02" } });
    expect((await refreshFx(prisma, fx, new Date("2024-01-14T12:00:00Z"))).full).toBe(false);
  });

  it("records coverage per currency from the answer, and asks again within a week for a currency the answer omitted", async () => {
    const { fx } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "FXO", exchange: "SIX", currency: "CHF" });
    await trade(context, instrument.id, "2022-03-01", "BUY", "1", "10", "CHF");
    // The provider lists the franc but sends no rate for it in the first answer.
    fx.startsOn.set("CHF", "2030-01-01");
    const first = await refreshFx(prisma, fx, NOW_1);
    expect(first).toMatchObject({ full: true, range: { from: "2021-12-02" } });
    expect(await prisma.fxRate.count({ where: { quote: "CHF" } })).toBe(0);
    // The next day's run does not chase it.
    expect((await refreshFx(prisma, fx, new Date("2024-01-11T12:00:00Z"))).full).toBe(false);

    // The provider then publishes it; the bounded recheck fetches the whole range once.
    fx.startsOn.delete("CHF");
    expect(await refreshFx(prisma, fx, new Date("2024-01-18T12:00:00Z"))).toMatchObject({ full: true, range: { from: "2021-12-02" } });
    expect(fromDbDate((await prisma.fxRate.aggregate({ where: { quote: "CHF" }, _min: { date: true } }))._min.date!)).toBe("2021-12-02");
    expect((await refreshFx(prisma, fx, new Date("2024-01-19T12:00:00Z"))).full).toBe(false);
  });

  it("asks again within a week, not on every run, when the provider answered with no rates at all", async () => {
    const { fx } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "FXE", exchange: "NASDAQ" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "1", "10");
    for (const quote of ["GBP", "USD"]) fx.startsOn.set(quote, "2030-01-01");
    expect(await refreshFx(prisma, fx, NOW_1)).toMatchObject({ full: true, rowsWritten: 0 });
    expect(await refreshFx(prisma, fx, new Date("2024-01-11T12:00:00Z"))).toMatchObject({ full: false, range: { from: "2024-01-06", to: "2024-01-11" } });
    expect((await refreshFx(prisma, fx, new Date("2024-01-18T12:00:00Z"))).full).toBe(true);
  });

  it("credits no coverage to an answer with malformed entries, and fills the range again", async () => {
    const { fx } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "FXM", exchange: "NASDAQ" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "1", "10");
    // The first answer's December dollar entries are malformed: the parser drops and counts them.
    const fetchRange = fx.fetchRange.bind(fx);
    fx.fetchRange = async (range, quotes) => {
      const result = await fetchRange(range, quotes);
      if (result.kind !== "ok") return result;
      const rates = result.rates.filter((row) => !(row.quote === "USD" && row.date < "2023-12-20"));
      return { ...result, rates, malformed: result.rates.length - rates.length, malformedQuotes: ["USD"] };
    };
    const first = await refreshFx(prisma, fx, NOW_1);
    expect(first.full).toBe(true);
    const firstRate = async () => fromDbDate((await prisma.fxRate.aggregate({ where: { quote: "USD" }, _min: { date: true } }))._min.date!);
    // The dollars' answer had malformed entries, so none of its dollar rates were stored; the pounds' were.
    expect(await prisma.fxRate.count({ where: { quote: "USD" } })).toBe(0);
    expect(await prisma.fxRate.count({ where: { quote: "GBP" } })).toBeGreaterThan(0);

    // The stored dollars begin late and no complete answer covered them: the range is asked for again.
    fx.fetchRange = fetchRange;
    expect(await refreshFx(prisma, fx, new Date("2024-01-11T12:00:00Z"))).toMatchObject({ full: true, range: { from: "2023-12-02" } });
    expect(await firstRate()).toBe("2023-12-04");
    expect((await refreshFx(prisma, fx, new Date("2024-01-12T12:00:00Z"))).full).toBe(false);
    expect(first.incomplete).toBe(true);
  });
});

describe("retention", () => {
  it("prune keeps the latest full fetch body", async () => {
    const listing = await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: "PRN" } });
    const now = new Date("2026-11-21T04:00:00Z");
    const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);
    const body = new Uint8Array([1, 2, 3]);
    const make = (data: { provider?: string; marketSymbolId?: string | null; startedAt: Date; isFullHistory: boolean; outcome?: MarketDataFetchOutcome }) =>
      prisma.marketDataFetch.create({
        data: {
          provider: data.provider ?? "yahoo",
          marketSymbolId: data.marketSymbolId === undefined ? listing.id : data.marketSymbolId,
          requestKey: "k",
          url: "u",
          isFullHistory: data.isFullHistory,
          outcome: data.outcome ?? MarketDataFetchOutcome.OK,
          startedAt: data.startedAt,
          durationMs: 1,
          responseGzip: body
        }
      });
    const oldFull = await make({ startedAt: daysAgo(200), isFullHistory: true });
    const newestFull = await make({ startedAt: daysAgo(100), isFullHistory: true });
    const oldIncremental = await make({ startedAt: daysAgo(95), isFullHistory: false });
    const recent = await make({ startedAt: daysAgo(10), isFullHistory: false });
    const failedFull = await make({ startedAt: daysAgo(91), isFullHistory: true, outcome: MarketDataFetchOutcome.HTTP_ERROR });
    const fxFull = await make({ provider: "frankfurter", marketSymbolId: null, startedAt: daysAgo(120), isFullHistory: true });

    expect(await pruneMarketDataFetches(prisma, now)).toEqual({ cleared: 3 });
    const kept = async (id: string) => (await prisma.marketDataFetch.findUniqueOrThrow({ where: { id } })).responseGzip !== null;
    expect(await kept(oldFull.id)).toBe(false);
    expect(await kept(newestFull.id)).toBe(true);
    expect(await kept(oldIncremental.id)).toBe(false);
    expect(await kept(recent.id)).toBe(true);
    expect(await kept(failedFull.id)).toBe(false);
    expect(await kept(fxFull.id)).toBe(true);
    // Rows stay as the audit trail.
    expect(await prisma.marketDataFetch.count()).toBe(6);
  });
});

/** A budget clock that only moves when a fake provider answers: `msPerFetch` per price fetch. */
function steppingClock(prices: FakeYahoo, msPerFetch: number) {
  let elapsed = 0;
  const fetchDaily = prices.fetchDaily.bind(prices);
  prices.fetchDaily = async (symbol, range) => {
    elapsed += msPerFetch;
    return fetchDaily(symbol, range);
  };
  return () => elapsed;
}

describe("market-data jobs", () => {
  it("the scheduled run prunes and refreshes shared data only: it resolves nothing", async () => {
    const { prices, providers } = fakeProviders();
    const { context } = await setupXyz(prices);
    const result = await runScheduledMarketData({ prisma, providers, now: () => NOW_1, clock: () => 0 });
    expect(result.pruned).toBe(0);
    expect(result.refresh.status).toBe("COMPLETE");
    if (!("report" in result.refresh)) throw new Error("expected a report");
    // XYZ has no link yet: resolving it needs the user's trades, so only the user's request can.
    expect(result.refresh.report).toMatchObject({ linksResolved: 0, resolution: null, budgetExhausted: false, listingsDeferred: 0 });
    expect(await prisma.instrumentMarketLink.count()).toBe(0);
    expect(new Set(prices.calls.map((call) => call.symbol))).toEqual(new Set(SEEDED_BENCHMARKS.map((b) => b.symbol)));

    // Once the user's request has resolved it, the scheduled run keeps it fresh.
    await backfillNewInstruments({ prisma, providers, now: () => NOW_1, clock: () => 0 }, await factsOf(context));
    prices.calls.length = 0;
    const later = new Date("2024-01-11T23:00:00Z");
    const next = await runScheduledMarketData({ prisma, providers, now: () => later, clock: () => 0 });
    expect(next.refresh.status).toBe("COMPLETE");
    expect(new Set(prices.calls.map((call) => call.symbol))).toEqual(new Set(["XYZ", ...SEEDED_BENCHMARKS.map((b) => b.symbol)]));
  });

  it("stops cleanly when its budget is spent, and a repeated call continues instead of starting over", async () => {
    const { prices, providers } = fakeProviders();
    const { context } = await setupXyz(prices);
    // The user's request resolves XYZ (and stores its history) a day earlier.
    await backfillNewInstruments({ prisma, providers, now: () => NOW_1, clock: () => 0 }, await factsOf(context));
    prices.calls.length = 0;
    const clock = steppingClock(prices, 20_000);
    const later = new Date("2024-01-11T23:00:00Z");
    const deps = { prisma, providers, now: () => later, clock };

    // 45 s budget, 4 s reserve, 20 s per fetch: three of the five due listings fit.
    const first = await runScheduledMarketData(deps, { budgetMs: 45_000 });
    expect(first.refresh.status).toBe("PARTIAL");
    if (!("report" in first.refresh)) throw new Error("expected a report");
    expect(first.refresh.report).toMatchObject({ linksResolved: 0, listingsFetched: 3, listingsDeferred: 2, budgetExhausted: true });
    const firstSymbols = prices.calls.map((call) => call.symbol);
    expect(firstSymbols).toHaveLength(3);

    // The second call fetches only the two listings still due.
    const second = await runScheduledMarketData(deps, { budgetMs: 45_000 });
    expect(second.refresh.status).toBe("COMPLETE");
    const secondSymbols = prices.calls.slice(3).map((call) => call.symbol);
    expect(secondSymbols).toHaveLength(2);
    expect(secondSymbols.filter((symbol) => firstSymbols.includes(symbol))).toEqual([]);
    expect(new Set([...firstSymbols, ...secondSymbols])).toEqual(new Set(["XYZ", ...SEEDED_BENCHMARKS.map((b) => b.symbol)]));

    // A third call has nothing left to fetch.
    const third = await runScheduledMarketData(deps, { budgetMs: 45_000 });
    expect(third.refresh.status).toBe("COMPLETE");
    expect(prices.calls).toHaveLength(5);
    expect(await prisma.marketPrice.count({ where: { marketSymbolId: { in: SEEDED_BENCHMARKS.map((b) => b.marketSymbolId) } } })).toBeGreaterThan(0);
  });

  it("starts nothing when the budget is already spent", async () => {
    const { prices, providers, fx } = fakeProviders();
    await setupXyz(prices);
    const result = await runScheduledMarketData({ prisma, providers, now: () => NOW_1, clock: () => 0 }, { budgetMs: BUDGET_RESERVE_MS });
    expect(result.refresh.status).toBe("PARTIAL");
    if (!("report" in result.refresh)) throw new Error("expected a report");
    expect(result.refresh.report).toMatchObject({ resolution: null, budgetExhausted: true });
    expect(prices.calls).toEqual([]);
    expect(fx.calls).toEqual([]);
    expect(await prisma.instrumentMarketLink.count()).toBe(0);
  });

  it("bounds every transaction of a user's request by the request's limits, and the scheduled run's by the command line's", async () => {
    const { prices, providers } = fakeProviders();
    const { context } = await setupXyz(prices);
    const seen: unknown[] = [];
    const recording = new Proxy(prisma, {
      get(target, property) {
        if (property === "$transaction") {
          return (operation: unknown, options?: unknown) => {
            seen.push(options);
            return (target.$transaction as (operation: unknown, options?: unknown) => Promise<unknown>)(operation, options);
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      }
    });
    // The backfill resolves XYZ (a publication), stores its history, and fills FX.
    const backfill = await backfillNewInstruments({ prisma: recording, providers, now: () => NOW_1, clock: () => 0 }, await factsOf(context));
    expect(backfill.status).toBe("COMPLETE");
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.every((options) => options === REQUEST_TRANSACTION_OPTIONS)).toBe(true);

    // A prepare step a day later re-reads what is due under the same limits.
    seen.length = 0;
    const second = await createInstrument({ symbol: "PREP", exchange: "NASDAQ" });
    await trade(context, second.id, "2024-01-04", "BUY", "5", "100.2");
    prices.set("PREP", xyzCloses());
    await prepareMarketData({ prisma: recording, providers, now: () => NOW_1, clock: () => 0 }, await factsOf(context));
    expect(seen.length).toBeGreaterThanOrEqual(1);
    expect(seen.every((options) => options === REQUEST_TRANSACTION_OPTIONS)).toBe(true);

    seen.length = 0;
    const later = new Date("2024-01-11T23:00:00Z");
    await runScheduledMarketData({ prisma: recording, providers, now: () => later, clock: () => 0 });
    expect(seen.length).toBeGreaterThanOrEqual(1);
    expect(seen.every((options) => options === TRANSACTION_OPTIONS)).toBe(true);
  });

  it("the post-import backfill resolves and backfills a new instrument, then has nothing to do", async () => {
    const { prices, providers } = fakeProviders();
    const { context, instrument } = await setupXyz(prices);
    const result = await backfillNewInstruments({ prisma, providers, now: () => NOW_1, clock: () => 0 }, await factsOf(context));
    expect(result.status).toBe("COMPLETE");
    const link = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id }, include: { marketSymbol: true } });
    expect(link.status).toBe(MarketLinkStatus.RESOLVED);
    expect((await storedCloses(link.marketSymbolId!)).get("2024-01-08")?.close).toBe("50");

    const calls = prices.calls.length;
    expect(await backfillNewInstruments({ prisma, providers, now: () => NOW_1, clock: () => 0 }, await factsOf(context))).toEqual({ status: "NOTHING_TO_DO" });
    expect(prices.calls).toHaveLength(calls);
  });

  it("the post-import backfill leaves what does not fit its budget to the scheduled run", async () => {
    const { prices, providers } = fakeProviders();
    const { context, instrument } = await setupXyz(prices);
    const clock = steppingClock(prices, 20_000);
    const result = await backfillNewInstruments({ prisma, providers, now: () => NOW_1, clock }, await factsOf(context), { budgetMs: 10_000 });
    expect(result.status).toBe("PARTIAL");
    // The new instrument was resolved (its history comes with the accepted candidate); FX and
    // the benchmark backfills did not start.
    expect((await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id } })).status).toBe(MarketLinkStatus.RESOLVED);
    expect(prices.calls.map((call) => call.symbol)).toEqual(["XYZ"]);

    const scheduled = await runScheduledMarketData({ prisma, providers, now: () => NOW_1, clock: () => 0 });
    expect(scheduled.refresh.status).toBe("COMPLETE");
    expect(new Set(prices.calls.slice(1).map((call) => call.symbol))).toEqual(new Set(SEEDED_BENCHMARKS.map((b) => b.symbol)));
  });

  it("a backfill range starts 30 days before 1 January of the earliest trade year", async () => {
    const { prices, providers } = fakeProviders();
    const { context } = await setupXyz(prices);
    await refreshMarketData({ prisma, providers, now: NOW_1, resolveFor: await factsOf(context) });
    const call = prices.calls.find((entry) => entry.symbol === "XYZ")!;
    expect(call.from).toBe(addDays("2024-01-01", -30));
    const benchmarkCall = prices.calls.find((entry) => entry.symbol === "VWRP.L")!;
    expect(benchmarkCall.from).toBe(addDays("2024-01-01", -30));
    expect(toDbDate(call.to).getTime()).toBe(toDbDate("2024-01-10").getTime());
  });

  it("prepare works through a new portfolio in short calls until nothing is left", async () => {
    const { prices, providers } = fakeProviders();
    const { context, instrument } = await setupXyz(prices);
    const clock = steppingClock(prices, 20_000);
    const deps = { prisma, providers, now: () => NOW_1, clock };
    const facts = await factsOf(context);

    // 16 s budget, 4 s reserve, 20 s per fetch: one unit of provider work per call.
    const first = await prepareMarketData(deps, facts);
    expect(first).toMatchObject({ status: "WORKING", instrumentsPending: 0, listingsPending: 4 });
    expect((await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id } })).status).toBe(MarketLinkStatus.RESOLVED);
    const progress = [first.listingsPending];
    let step = first;
    for (let call = 0; call < 10 && step.status === "WORKING"; call++) {
      step = await prepareMarketData(deps, facts);
      progress.push(step.listingsPending);
    }
    expect(step).toMatchObject({ status: "DONE", instrumentsPending: 0, listingsPending: 0 });
    expect(progress).toEqual([4, 3, 2, 1, 0]);
    expect(new Set(prices.calls.map((call) => call.symbol))).toEqual(new Set(["XYZ", ...SEEDED_BENCHMARKS.map((b) => b.symbol)]));
    // Nothing left: a further call makes no request.
    const calls = prices.calls.length;
    expect((await prepareMarketData(deps, facts)).status).toBe("DONE");
    expect(prices.calls).toHaveLength(calls);
    expect(await prepareMarketData({ prisma, now: () => NOW_1 }, facts)).toMatchObject({ status: "DISABLED" });
  });

  it("prepare fills a currency that only FX still needs before it answers done", async () => {
    const { prices, fx, providers } = fakeProviders();
    const { context, instrument } = await setupXyz(prices);
    const deps = { prisma, providers, now: () => NOW_1, clock: () => 0 };
    const facts = await factsOf(context);
    let step = await prepareMarketData(deps, facts);
    for (let call = 0; call < 10 && step.status === "WORKING"; call++) step = await prepareMarketData(deps, facts);
    expect(step.status).toBe("DONE");

    // An import then records a franc need: no instrument or listing is pending, only FX.
    await recordNeeds({ instrumentId: instrument.id, tradeDate: new Date("2024-01-05T12:00:00Z"), currency: "CHF" });
    fx.calls.length = 0;
    const filled = await prepareMarketData(deps, facts);
    expect(fx.calls.map((call) => call.quotes.includes("CHF"))).toEqual([true]);
    expect(filled).toMatchObject({ status: "DONE", instrumentsPending: 0, listingsPending: 0, fxPending: false });
    expect(await prisma.fxRate.count({ where: { quote: "CHF" } })).toBeGreaterThan(0);
  });

  it("an import commit records shared needs, never raising them", async () => {
    const { prices, providers } = fakeProviders();
    const { context, instrument } = await setupXyz(prices);
    await backfillNewInstruments({ prisma, providers, now: () => NOW_1, clock: () => 0 }, await factsOf(context));
    const neededFrom = async () => fromDbDate((await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id } })).neededFrom!);
    expect(await neededFrom()).toBe("2024-01-01");
    // A later year changes nothing; an earlier one lowers the need to its 1 January.
    await recordNeeds({ instrumentId: instrument.id, tradeDate: new Date("2025-06-01T12:00:00Z"), currency: "USD" });
    expect(await neededFrom()).toBe("2024-01-01");
    await recordNeeds({ instrumentId: instrument.id, tradeDate: new Date("2021-07-15T12:00:00Z"), currency: "CHF" });
    expect(await neededFrom()).toBe("2021-01-01");
    const currencies = await prisma.fxCurrencyNeed.findMany({ orderBy: { currency: "asc" } });
    expect(currencies.map((row) => [row.currency, fromDbDate(row.neededFrom)])).toEqual([
      ["CHF", "2021-01-01"],
      ["GBP", "2021-01-01"],
      ["USD", "2024-01-01"]
    ]);
  });
});

describe("listing needs and model suggestions (WP28, WP29)", () => {
  const flat = (close: string, from: LocalDate = "2023-12-01", to: LocalDate = "2024-01-10") => Object.fromEntries(weekdays(from, to).map((date) => [date, close]));
  const NOW_2 = new Date("2024-01-11T23:00:00Z");
  const linkOf = (instrumentId: string) => prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId }, include: { marketSymbol: true } });

  /** A suggestion source that answers from a list and records which instruments it was asked about. */
  function fakeSuggestions(listings: Array<Pick<SuggestedListing, "symbol">>): SuggestionSource & { asked: string[] } {
    const asked: string[] = [];
    return {
      asked,
      async suggest(instrumentId): Promise<SuggestionAnswer> {
        asked.push(instrumentId);
        return { kind: "suggested", cached: false, listings: listings.map((listing) => ({ exchange: null, quoteCurrency: null, confidence: "medium", ...listing })) };
      }
    };
  }

  it("refreshes a listing only a user's listing need names, from the need's year, and leaves a listing nothing needs alone", async () => {
    const { prices, providers } = fakeProviders();
    const needed = await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: "LNE.L", quoteCurrency: "GBP", providerCurrencyRaw: "GBP" } });
    await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: "ORP.L", quoteCurrency: "GBP", providerCurrencyRaw: "GBP" } });
    await prisma.listingNeed.create({ data: { marketSymbolId: needed.id, neededFrom: toDbDate("2023-01-01") } });
    prices.set("LNE.L", flat("100", "2022-11-01"), { currency: "GBP", timeZone: "Europe/London" });
    prices.set("ORP.L", flat("100", "2022-11-01"), { currency: "GBP", timeZone: "Europe/London" });

    await refreshMarketData({ prisma, providers, now: NOW_1 });
    const call = prices.calls.find((entry) => entry.symbol === "LNE.L");
    expect(call).toBeDefined();
    expect(call!.from <= "2023-01-01").toBe(true);
    expect(prices.calls.some((entry) => entry.symbol === "ORP.L")).toBe(false);
    const stored = await storedCloses(needed.id);
    expect(stored.get("2023-01-03")?.close).toBe("100");
    expect(stored.get("2024-01-10")?.close).toBe("100");
  });

  it("asks for suggestions only when no candidate passed, fetches at most two new ones, and publishes one that passes over an unresolved link", async () => {
    const { prices, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "SGA", exchange: null });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "20");
    await trade(context, instrument.id, "2024-01-09", "BUY", "10", "20.2");
    // The file's own ticker has no data; the model's second suggestion is the right listing.
    const suggest = fakeSuggestions([{ symbol: "SGA" }, { symbol: "SGB.TO" }, { symbol: "SGA.TO" }, { symbol: "SGC.TO" }]);
    prices.set("SGB.TO", flat("31"), { currency: "USD" });
    prices.set("SGA.TO", flat("20.1"), { currency: "USD" });

    const report = await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context), suggest });
    expect(suggest.asked).toEqual([instrument.id]);
    // The already-tried ticker is not fetched again, and only two suggestions are fetched.
    expect(MAX_SUGGESTED_CANDIDATES).toBe(2);
    expect(prices.calls.map((entry) => entry.symbol).filter((symbol) => symbol.startsWith("SG"))).toEqual(["SGA", "SGB.TO", "SGA.TO"]);
    expect(report.results[0]).toMatchObject({ status: MarketLinkStatus.RESOLVED, symbol: "SGA.TO", method: "model_suggestion", publication: "published", written: true });
    expect(report.results[0].evaluations.map((evaluation) => [evaluation.symbol, evaluation.method, evaluation.failure, evaluation.priceCheck?.passed ?? null])).toEqual([
      ["SGA", "ledger_symbol", "not_found", null],
      ["SGB.TO", "model_suggestion", null, false],
      ["SGA.TO", "model_suggestion", null, true]
    ]);
    const link = await linkOf(instrument.id);
    expect(link).toMatchObject({ status: MarketLinkStatus.RESOLVED, method: "model_suggestion" });
    expect(link.marketSymbol?.symbol).toBe("SGA.TO");
  });

  it("does not ask when a candidate passed, and a failing suggestion leaves an unresolved link unresolved", async () => {
    const { prices, providers } = fakeProviders();
    const context = await createContext();
    const passing = await createInstrument({ symbol: "SGD", exchange: null });
    const missing = await createInstrument({ symbol: "SGF", exchange: null });
    await trade(context, passing.id, "2024-01-03", "BUY", "10", "20");
    await trade(context, missing.id, "2024-01-03", "BUY", "10", "20");
    prices.set("SGD", flat("20"));
    prices.set("SGF.TO", flat("2000"), { currency: "USD" });
    const suggest = fakeSuggestions([{ symbol: "SGF.TO" }]);

    await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context), suggest });
    expect(suggest.asked).toEqual([missing.id]);
    expect(await linkOf(passing.id)).toMatchObject({ status: MarketLinkStatus.RESOLVED, method: "ledger_symbol" });
    const link = await linkOf(missing.id);
    expect(link).toMatchObject({ status: MarketLinkStatus.UNRESOLVED, marketSymbolId: null });
    expect((link.candidates as Array<{ symbol: string; method: string; outcome: string }>).map((candidate) => `${candidate.symbol}:${candidate.method}:${candidate.outcome}`)).toEqual([
      "SGF:ledger_symbol:not_found",
      "SGF.TO:model_suggestion:price_check_failed"
    ]);
    expect(await prisma.marketSymbol.count({ where: { symbol: "SGF.TO" } })).toBe(0);
  });

  it("never lets a listing only a model suggested replace a usable link", async () => {
    const { prices, providers } = fakeProviders();
    const context = await createContext();
    const instrument = await createInstrument({ symbol: "SGK", exchange: null });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "20");
    prices.set("SGK", flat("20"));
    await resolveInstrumentLinks({ prisma, providers, now: NOW_1, facts: await factsOf(context) });
    expect((await linkOf(instrument.id)).marketSymbol?.symbol).toBe("SGK");

    // The ticker now has no data, and a suggested listing passes: the link stays.
    prices.series.delete("SGK");
    prices.set("SGK.TO", flat("20"), { currency: "USD" });
    const suggest = fakeSuggestions([{ symbol: "SGK.TO" }]);
    const report = await resolveInstrumentLinks({ prisma, providers, now: NOW_2, instrumentIds: [instrument.id], facts: await factsOf(context), suggest });
    expect(suggest.asked).toEqual([instrument.id]);
    expect(report.results[0]).toMatchObject({ symbol: "SGK", publication: "kept", written: false });
    expect(report.results[0].evaluated).toMatchObject({ symbol: "SGK.TO", method: "model_suggestion", priceCheck: { passed: true } });
    const link = await linkOf(instrument.id);
    expect(link).toMatchObject({ status: MarketLinkStatus.RESOLVED, method: "ledger_symbol" });
    expect(link.marketSymbol?.symbol).toBe("SGK");
  });
});
