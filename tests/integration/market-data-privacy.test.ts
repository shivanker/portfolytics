/**
 * The cron path touches shared reference data only (docs/PRIVACY_MODEL.md "Rules for code" 6;
 * docs/PLAN.md WP3). The scheduled refresh runs through a Prisma client that records every
 * model operation and every raw SQL statement, inside transactions too, after a user's own
 * request has resolved and backfilled an instrument, so there is real work for the cron to do.
 *
 * The price provider's ISIN search (WP12) goes through the real Yahoo adapter with a recording
 * `fetch`: the outbound request carries the ISIN and fixed flags only, its stored audit row holds
 * nothing user-derived, and the cron makes no search.
 *
 * The page-open top-up (WP30) goes through the real adapter's recent-sessions request with a
 * recording `fetch` and a recording client: after the route's own loader reads it touches shared
 * reference data only, the request carries tickers and fixed flags only, and its audit row holds
 * nothing user-derived. All values are synthetic.
 */
import { PrismaClient, TransactionSource, TransactionType } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import { eachDay } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import { loadUserInstrumentFacts } from "@/lib/ledger/instrument-facts";
import { backfillNewInstruments, refreshOnOpen, runScheduledMarketData } from "@/lib/market-data/jobs";
import { loadLedgerInstrumentIds, loadListingChoices } from "@/lib/ledger/loader";
import { openRefreshScope } from "@/lib/market-data/top-up";
import { sparkBody } from "@/lib/market-data/__tests__/fixture-helpers";
import { gunzipSync } from "node:zlib";
import { RateLimiter } from "@/lib/market-data/http";
import { addNeeds, emptyNeeds, recordMarketDataNeeds } from "@/lib/market-data/needs";
import type { DailyBarsResult, MarketDataProviders, RawExchange } from "@/lib/market-data/providers/types";
import { createYahooProvider } from "@/lib/market-data/providers/yahoo";
import { resetReferenceData, SEEDED_BENCHMARKS } from "./helpers/reference-data";
import { seedAccount, seedTransaction } from "./helpers/ledger-seed";
import { createVaultUser } from "./helpers/vault-user";
import { VAULT_MANIFEST } from "@/lib/vault/manifest";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl || !isTestDatabase(new URL(testDatabaseUrl).pathname.replace(/^\//, ""))) {
  throw new Error("TEST_DATABASE_URL must point to the portfolytics_test database");
}

const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

/** Shared reference data: the only models the cron may touch. */
const SHARED_MODELS = new Set(["Institution", "Instrument", "InstrumentAlias", "MarketSymbol", "MarketPrice", "MarketSplit", "FxRate", "FxCurrencyNeed", "InstrumentMarketLink", "InstrumentMarketNeed", "Benchmark", "MarketDataFetch", "MarketQuote", "LiveFxRate"]);
/** Every other table, from the vault manifest: a user's rows or a user's preferences. */
const PRIVATE_TABLES = Object.keys(VAULT_MANIFEST).filter((model) => !SHARED_MODELS.has(model));

function raw(status: number, body: string): RawExchange {
  return { url: "https://fake.test/", status, body, startedAt: new Date(), durationMs: 1, attempts: 1 };
}

function weekdays(from: LocalDate, to: LocalDate): LocalDate[] {
  return [...eachDay(from, to)].filter((day) => ![0, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay()));
}

function fakeProviders(extra: Array<[string, { currency: string; close: string }]> = []): MarketDataProviders {
  const series = new Map<string, { currency: string; close: string }>([["SYNQ", { currency: "USD", close: "40" }], ...SEEDED_BENCHMARKS.map((b) => [b.symbol, { currency: "GBp", close: "1000" }] as const), ...extra]);
  return {
    prices: {
      id: "yahoo",
      async fetchDaily(symbol, range): Promise<DailyBarsResult> {
        const entry = series.get(symbol);
        if (!entry) return { kind: "not_found", raw: raw(404, "{}") };
        const bars = weekdays(range.from, range.to).filter((d) => d <= "2024-03-01").map((date) => ({ date, adjustedClose: entry.close }));
        return { kind: "ok", symbol, meta: { currencyRaw: entry.currency, exchangeName: "FAKE", exchangeTimezone: "UTC", instrumentType: "EQUITY", firstTradeDate: null, regularSessionEnd: null }, bars, splits: [], raw: raw(200, JSON.stringify({ symbol, range })) };
      }
    },
    fx: {
      id: "frankfurter",
      async fetchRange(range, quotes) {
        const rates = weekdays(range.from, range.to).flatMap((date) => quotes.map((quote) => ({ date, quote, rate: "1.1" })));
        return { kind: "ok", base: "EUR", rates, raw: raw(200, "{}"), missingQuotes: [] };
      }
    },
    ids: { id: "openfigi", async map(jobs) { return { results: jobs.map(() => []), raw: [raw(200, "[]")] }; } }
  };
}

function sqlText(args: unknown): string {
  if (Array.isArray(args)) return args.map(sqlText).join(" ");
  if (args && typeof args === "object") {
    const value = args as { strings?: unknown; sql?: unknown };
    if (Array.isArray(value.strings)) return value.strings.join("?");
    if (typeof value.sql === "string") return value.sql;
    return Object.values(args).map(sqlText).join(" ");
  }
  return typeof args === "string" ? args : "";
}

/** A client that records the models and raw SQL every query touches. */
function recordingClient(base: PrismaClient) {
  const models = new Set<string>();
  const statements: string[] = [];
  const client = base.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, args, query }) {
          models.add(model);
          return query(args);
        }
      },
      async $queryRaw({ args, query }) {
        statements.push(sqlText(args));
        return query(args);
      },
      async $executeRaw({ args, query }) {
        statements.push(sqlText(args));
        return query(args);
      },
      async $queryRawUnsafe({ args, query }) {
        statements.push(sqlText(args));
        return query(args);
      },
      async $executeRawUnsafe({ args, query }) {
        statements.push(sqlText(args));
        return query(args);
      }
    }
  });
  return { client: client as unknown as PrismaClient, models, statements };
}

beforeAll(async () => {
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
  await prisma.institution.deleteMany();
  await resetReferenceData(prisma);
});

afterAll(async () => {
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
  await prisma.institution.deleteMany();
  await resetReferenceData(prisma);
  await prisma.$disconnect();
});

vi.spyOn(console, "log").mockImplementation(() => undefined);

describe("the market-data cron", () => {
  it("reads and writes shared reference data only", async () => {
    const { user, vault } = await createVaultUser(prisma, { email: "cron-privacy@example.test" });
    const institution = await prisma.institution.create({ data: { slug: "cron-privacy", name: "Cron Privacy Broker" } });
    const account = await seedAccount(prisma, vault, { institutionSlug: institution.slug, name: "Synthetic", currency: "GBP", durableKey: "cron-privacy" });
    const instrument = await prisma.instrument.create({ data: { name: "Synthetic Q", symbol: "SYNQ", exchange: "NASDAQ", currency: "USD" } });
    const tradeDate = new Date("2024-01-03T15:00:00Z");
    await seedTransaction(prisma, vault, { accountId: account.id, instrumentId: instrument.id, source: TransactionSource.MANUAL, type: TransactionType.BUY, tradeDate, currency: "USD", quantity: "10", price: "40", amount: "-400", dedupKey: "cron-privacy-1" });
    const needs = emptyNeeds();
    addNeeds(needs, { instrumentId: instrument.id, tradeDate, currencies: ["USD", "GBP"] });
    await recordMarketDataNeeds(prisma, needs);
    const providers = fakeProviders();

    // The user's own request resolves the instrument against the user's trades.
    const resolved = await backfillNewInstruments({ prisma, providers, now: () => new Date("2024-02-01T23:00:00Z"), clock: () => 0 }, await loadUserInstrumentFacts(prisma, vault));
    expect(resolved.status).toBe("COMPLETE");

    // A day later the cron refreshes, with no user key.
    const { client, models, statements } = recordingClient(prisma);
    const result = await runScheduledMarketData({ prisma: client, providers, now: () => new Date("2024-03-02T23:00:00Z"), clock: () => 0 });
    expect(result.refresh.status).toBe("COMPLETE");
    if (!("report" in result.refresh)) throw new Error("expected a report");
    expect(result.refresh.report.listingsFetched).toBe(5);
    expect(result.refresh.report.fx?.rowsWritten).toBeGreaterThan(0);

    expect(models.size).toBeGreaterThan(3);
    expect([...models].filter((model) => !SHARED_MODELS.has(model))).toEqual([]);
    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) {
      for (const table of PRIVATE_TABLES) expect(statement.includes(`"${table}"`), `${table} in ${statement.slice(0, 80)}`).toBe(false);
    }

    // The recorder sees private access when it happens (so the checks above can fail).
    await client.transaction.count({ where: { userId: user.id } });
    await client.$queryRaw`SELECT count(*) FROM "Account"`;
    expect(models.has("Transaction")).toBe(true);
    expect(statements.some((statement) => statement.includes('"Account"'))).toBe(true);
  });
});

describe("the price provider's ISIN search", () => {
  // Invented: the ISIN's check digit agrees; the fund code, prices, and dates are made up.
  const ISIN = "GB00ZZ998879";
  const FUND_CODE = "0P0000ZZZ9";
  const SEARCH_BASE = "https://prices.example.invalid";
  const TRADE_DAY = "2024-01-04";
  const TRADE_PRICE = "37.31";
  const QUANTITY = "13.7";

  it("sends the ISIN only, stores nothing user-derived, and is never made by the cron", async () => {
    const email = "isin-search-privacy@example.test";
    const { user, vault } = await createVaultUser(prisma, { email });
    const institution = await prisma.institution.create({ data: { slug: "isin-search-privacy", name: "ISIN Search Broker" } });
    const account = await seedAccount(prisma, vault, { institutionSlug: institution.slug, name: "Synthetic fund account", currency: "GBP", durableKey: "isin-search-privacy" });
    const instrument = await prisma.instrument.create({ data: { name: "Synthetic Fund Nine Acc", symbol: "SYNFN", currency: "USD", isin: ISIN } });
    const tradeDate = new Date(`${TRADE_DAY}T15:00:00Z`);
    await seedTransaction(prisma, vault, { accountId: account.id, instrumentId: instrument.id, source: TransactionSource.MANUAL, type: TransactionType.BUY, tradeDate, currency: "USD", quantity: QUANTITY, price: TRADE_PRICE, amount: "-511.147", dedupKey: "isin-search-privacy-1" });
    const needs = emptyNeeds();
    addNeeds(needs, { instrumentId: instrument.id, tradeDate, currencies: ["USD", "GBP"] });
    await recordMarketDataNeeds(prisma, needs);

    // The real adapter's search, over a recording fetch; daily bars come from the fake.
    const sent: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      sent.push({ url, init });
      if (!url.startsWith(`${SEARCH_BASE}/v1/finance/search?`)) throw new Error(`unexpected request ${url}`);
      return new Response(JSON.stringify({ quotes: [{ symbol: FUND_CODE, quoteType: "MUTUALFUND", longname: "Synthetic Fund Nine Acc" }] }), { status: 200 });
    }) as typeof fetch;
    const yahoo = createYahooProvider({
      baseUrl: SEARCH_BASE,
      userAgent: "synthetic-agent/1.0",
      fetchImpl,
      limiter: new RateLimiter(0),
      policy: { timeoutMs: 1_000, retryDelaysMs: [], rateLimitDelaysMs: [], jitterMs: 0 }
    });
    const base = fakeProviders([[FUND_CODE, { currency: "USD", close: "37.25" }]]);
    const providers: MarketDataProviders = { ...base, prices: { id: "yahoo", fetchDaily: (symbol, range) => base.prices.fetchDaily(symbol, range), searchIsin: (isin) => yahoo.searchIsin!(isin) } };

    const resolved = await backfillNewInstruments({ prisma, providers, now: () => new Date("2024-02-01T23:00:00Z"), clock: () => 0 }, await loadUserInstrumentFacts(prisma, vault));
    expect(resolved.status).toBe("COMPLETE");
    const link = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id }, include: { marketSymbol: true } });
    expect(link).toMatchObject({ method: "yahoo_isin", priceCheckPassed: true });
    expect(link.marketSymbol?.symbol).toBe(FUND_CODE);

    // The outbound request: the ISIN and fixed flags, fixed headers, no body.
    expect(sent).toHaveLength(1);
    const url = new URL(sent[0].url);
    expect(`${url.origin}${url.pathname}`).toBe(`${SEARCH_BASE}/v1/finance/search`);
    expect([...url.searchParams.entries()]).toEqual([["q", ISIN], ["quotesCount", "6"], ["newsCount", "0"]]);
    expect(sent[0].init?.method).toBe("GET");
    expect(sent[0].init?.body).toBeUndefined();
    expect(sent[0].init?.headers).toEqual({ "User-Agent": "synthetic-agent/1.0", Accept: "application/json", "Accept-Language": "en-GB,en;q=0.9" });
    expect(sent[0].init?.redirect).toBe("manual");
    expect(Object.keys(sent[0].init ?? {}).sort()).toEqual(["headers", "method", "redirect", "signal"]);

    // The stored audit row: the ISIN in its key and URL, the provider's symbols in its report.
    const rows = await prisma.marketDataFetch.findMany({ where: { requestKey: { startsWith: "search " } } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ provider: "yahoo", requestKey: `search ${ISIN}`, url: sent[0].url, marketSymbolId: null, errorMessage: null, report: { purpose: "isin-search", matches: [FUND_CODE] } });
    const { responseGzip, ...columns } = rows[0];
    const stored = `${JSON.stringify(columns)} ${responseGzip ? gunzipSync(responseGzip).toString("utf8") : ""}`;
    const userDerived = [user.id, email, account.id, "Synthetic fund account", institution.slug, TRADE_DAY, TRADE_PRICE, QUANTITY, "511.147", "SYNFN"];
    for (const value of userDerived) expect(stored.includes(value), value).toBe(false);

    // The cron refreshes the listing but searches nothing: it resolves nothing.
    const { client } = recordingClient(prisma);
    const cron = await runScheduledMarketData({ prisma: client, providers, now: () => new Date("2024-03-02T23:00:00Z"), clock: () => 0 });
    expect(cron.refresh.status).toBe("COMPLETE");
    expect(sent).toHaveLength(1);
    expect(await prisma.marketDataFetch.count({ where: { requestKey: { startsWith: "search " } } })).toBe(1);
  });
});

describe("the page-open top-up", () => {
  const BASE = "https://prices.example.invalid";
  const TRADE_DAY = "2024-02-27";
  const TRADE_PRICE = "38.77";
  const QUANTITY = "11.3";
  const AMOUNT = "-438.101";

  it("touches shared data only after the route's loader reads, sends tickers only, and stores nothing user-derived", async () => {
    const email = "top-up-privacy@example.test";
    const { user, vault } = await createVaultUser(prisma, { email });
    const institution = await prisma.institution.create({ data: { slug: "top-up-privacy", name: "Top-up Privacy Broker" } });
    const account = await seedAccount(prisma, vault, { institutionSlug: institution.slug, name: "Synthetic top-up account", currency: "USD", durableKey: "top-up-privacy" });
    const instrument = await prisma.instrument.create({ data: { name: "Synthetic P", symbol: "SYNP", currency: "USD" } });
    await seedTransaction(prisma, vault, { accountId: account.id, instrumentId: instrument.id, source: TransactionSource.MANUAL, type: TransactionType.BUY, tradeDate: new Date(`${TRADE_DAY}T15:00:00Z`), currency: "USD", quantity: QUANTITY, price: TRADE_PRICE, amount: AMOUNT, dedupKey: "top-up-privacy-1" });
    const listing = await prisma.marketSymbol.create({
      data: { provider: "yahoo", symbol: "SYNP", quoteCurrency: "USD", providerCurrencyRaw: "USD", exchangeTimezone: "America/New_York", historyFrom: new Date("2024-02-26T00:00:00Z"), historyTo: new Date("2024-03-04T00:00:00Z"), lastFetchedAt: new Date("2024-03-05T05:00:00Z") }
    });
    await prisma.marketPrice.createMany({ data: weekdays("2024-02-26", "2024-03-04").map((day) => ({ marketSymbolId: listing.id, date: new Date(`${day}T00:00:00Z`), close: day === "2024-03-04" ? "40.5" : "40", fetchedAt: new Date("2024-03-05T05:00:00Z") })) });
    await prisma.instrumentMarketLink.create({ data: { instrumentId: instrument.id, marketSymbolId: listing.id, status: "RESOLVED", method: "manual", candidates: [], checkedAt: new Date("2024-03-01T00:00:00Z") } });

    const sent: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      sent.push({ url, init });
      if (!url.startsWith(`${BASE}/v7/finance/spark?`)) throw new Error(`unexpected request ${url}`);
      return new Response(
        sparkBody([{ symbol: "SYNP", days: ["2024-03-01", "2024-03-04", "2024-03-05", "2024-03-06"], closes: [40, 40.5, 41, 41.25], session: { start: "2024-03-06T14:30:00Z", end: "2024-03-06T21:00:00Z" }, price: 41.25, priceTime: "2024-03-06T21:00:00Z" }]),
        { status: 200 }
      );
    }) as typeof fetch;
    const now = new Date("2024-03-07T12:00:00Z");
    // The benchmarks (backfilled by the cron test above) were fetched two minutes ago: inside the
    // page-open trigger's five-minute gap (WP31).
    await prisma.marketSymbol.updateMany({ where: { id: { not: listing.id } }, data: { lastFetchedAt: new Date("2024-03-07T11:58:00Z") } });
    const yahoo = createYahooProvider({ baseUrl: BASE, userAgent: "synthetic-agent/1.0", fetchImpl, limiter: new RateLimiter(0), policy: { timeoutMs: 1_000, retryDelaysMs: [], rateLimitDelaysMs: [], jitterMs: 0 }, now: () => now });
    const providers: MarketDataProviders = { ...fakeProviders(), prices: yahoo };

    // The route's own reads of the user's ledger go through the loader; everything after is recorded.
    const instrumentIds = await loadLedgerInstrumentIds(prisma, vault);
    const choices = await loadListingChoices(prisma, vault, instrumentIds);
    const { client, models, statements } = recordingClient(prisma);
    const scope = await openRefreshScope(client, instrumentIds, choices);
    const run = await refreshOnOpen({ prisma: client, providers, now: () => now, clock: () => 0 }, scope);
    expect(run.status).toBe("COMPLETE");
    if (!("report" in run)) throw new Error("expected a report");
    expect(run.report.appended).toBe(1);
    expect([...models].filter((model) => !SHARED_MODELS.has(model))).toEqual([]);
    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) {
      for (const table of PRIVATE_TABLES) expect(statement.includes(`"${table}"`), `${table} in ${statement.slice(0, 80)}`).toBe(false);
    }

    // The outbound request: the listings' tickers, the euro pairs of the currencies every user's
    // ledger needs (shared, never only this user's; WP31), fixed flags, fixed headers, no body.
    expect(sent).toHaveLength(1);
    const url = new URL(sent[0].url);
    expect(`${url.origin}${url.pathname}`).toBe(`${BASE}/v7/finance/spark`);
    const benchmarks = SEEDED_BENCHMARKS.map((b) => b.symbol);
    const symbols = url.searchParams.get("symbols")!.split(",");
    expect(symbols).toEqual(["EURGBP=X", "EURUSD=X", "SYNP"]);
    expect(run.report.skipped).toBe(benchmarks.length);
    expect([...url.searchParams.keys()]).toEqual(["symbols", "range", "interval"]);
    expect([url.searchParams.get("range"), url.searchParams.get("interval")]).toEqual(["5d", "1d"]);
    expect(sent[0].init?.method).toBe("GET");
    expect(sent[0].init?.body).toBeUndefined();
    expect(sent[0].init?.headers).toEqual({ "User-Agent": "synthetic-agent/1.0", Accept: "application/json", "Accept-Language": "en-GB,en;q=0.9" });
    expect(Object.keys(sent[0].init ?? {}).sort()).toEqual(["headers", "method", "redirect", "signal"]);

    // The stored audit row: tickers and outcomes, nothing of the user's.
    const rows = await prisma.marketDataFetch.findMany({ where: { requestKey: { startsWith: "spark " } } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ provider: "yahoo", url: sent[0].url, marketSymbolId: null, report: { purpose: "recent-sessions" } });
    const { responseGzip, ...columns } = rows[0];
    const stored = `${JSON.stringify(columns)} ${responseGzip ? gunzipSync(responseGzip).toString("utf8") : ""}`;
    const userDerived = [user.id, email, account.id, "Synthetic top-up account", institution.slug, instrument.id, TRADE_DAY, TRADE_PRICE, QUANTITY, "438.101"];
    for (const value of userDerived) expect(stored.includes(value), value).toBe(false);
  });
});
