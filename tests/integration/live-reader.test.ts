/**
 * WP31 against Postgres: a build stored the way a WP31 build stores it (summary format 4 with live
 * quotes and live rates, a position series ending in a `MARKET_LIVE` day) is read by the services
 * (step 0's readers), which name the live inputs behind the valuation date's figures (package 1):
 * the trust strip, holdings, the holding's page, and allocation. The request clock is 16:00 UTC
 * on 2026-12-07, before the quote's session ends at 21:00.
 *
 * One user, valuation date 2026-12-07, base GBP. Account "Live ISA" holds 1000 GBP, 100 USD, and
 * 5 LIVE (a USD share). Daily rates on 2026-12-04: 0.84 GBP and 1.05 USD per euro (USD→GBP 0.8).
 * The build's live rates on 2026-12-07: 0.825 GBP and 1.1 USD per euro (USD→GBP 0.75). LIVE
 * closes at 100 USD to 2026-12-04 and is priced 104 USD from a live quote on 2026-12-07:
 * 5 × 104 × 0.75 = 390 GBP; the USD cash is 75 GBP at the live rate, 80 at the daily rate.
 */
import { AccountType } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import { createRun, dayList, insertPortfolioDays, insertPositionDays, insertTransactions, storeSummaryAsFormat4 } from "./helpers/analytics-seed";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
const databaseName = new URL(testDatabaseUrl).pathname.replace(/^\//, "");
if (!isTestDatabase(databaseName)) throw new Error(`Refusing to run integration tests against database '${databaseName}'`);

vi.mock("@/lib/prisma", async () => {
  const { PrismaClient: Client } = await import("@prisma/client");
  return { prisma: new Client({ datasourceUrl: process.env.TEST_DATABASE_URL }) };
});

import { getAnalyticsFilters, getDiversification, getHoldingDetail, getHoldings, getTrustSummary } from "@/lib/analytics/services";
import { loadBenchmarkCloses } from "@/lib/analytics/services/benchmark";
import { resetAnalyticsDeps, setAnalyticsDeps } from "@/lib/analytics/services/deps";
import { resolveAnalyticsContext } from "@/lib/analytics/services/query";
import { D } from "@/lib/decimal";
import { prisma } from "@/lib/prisma";
import { readSnapshotState, openSnapshot } from "@/lib/valuation/snapshot-store";
import type { VaultContext } from "@/lib/vault/context";
import { seedAccount } from "./helpers/ledger-seed";
import { createVaultUser } from "./helpers/vault-user";

const FROM = "2026-12-01";
const END = "2026-12-07";
const QUOTE = { quotedAt: "2026-12-07T15:42:10.000Z", sessionEnd: "2026-12-07T21:00:00.000Z", delayed: false };
const LIVE_FX = [
  { currency: "GBP", perEuro: "0.825", quotedAt: "2026-12-07T15:41:58.000Z", sessionEnd: "2026-12-07T23:59:00.000Z" },
  { currency: "USD", perEuro: "1.1", quotedAt: "2026-12-07T15:41:59.000Z", sessionEnd: "2026-12-07T23:59:00.000Z" }
];

const REQUEST_TIME = new Date("2026-12-07T16:00:00Z");
/** The quote as pages show it, and USD→GBP at the build's live legs: 0.825 / 1.1, at the older leg's time. */
const QUOTE_MARK = { quotedAt: QUOTE.quotedAt, localDate: END, localTime: "15:42", sessionOpen: true, delayed: false };
const USD_MARK = { currency: "USD", rate: "0.75", quotedAt: "2026-12-07T15:41:58.000Z", localTime: "15:41" };

let vault: VaultContext;
let ids: { account: string; live: string; run: string };

async function resetDatabase() {
  await prisma.user.deleteMany();
  await prisma.instrumentMarketLink.deleteMany();
  await prisma.benchmark.deleteMany({ where: { code: "LIVE_BENCH" } });
  await prisma.marketSymbol.deleteMany({ where: { symbol: "LIVE" } });
  await prisma.instrument.deleteMany();
  await prisma.institution.deleteMany();
  await prisma.fxRate.deleteMany();
}

async function seed() {
  const created = await createVaultUser(prisma, { email: "live-reader@example.test" });
  vault = created.vault;
  const broker = await prisma.institution.create({ data: { slug: "live-broker", name: "Live Broker" } });
  const account = await seedAccount(prisma, vault, { institutionSlug: broker.slug, name: "Live ISA", accountType: AccountType.ISA, currency: "GBP", durableKey: `${vault.userId}:live` });
  const live = await prisma.instrument.create({ data: { name: "Livewire Corp", symbol: "LIVE", currency: "USD" } });
  // Its shared listing, with closes to Friday 4 Dec (the holding page's price chart reads them).
  const listing = await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: "LIVE", quoteCurrency: "USD", providerCurrencyRaw: "USD", exchangeTimezone: "America/New_York" } });
  await prisma.marketPrice.createMany({
    data: ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"].map((d) => ({ marketSymbolId: listing.id, date: new Date(`${d}T00:00:00Z`), close: "100", fetchedAt: new Date() }))
  });
  await prisma.instrumentMarketLink.create({ data: { instrumentId: live.id, marketSymbolId: listing.id, status: "RESOLVED", method: "manual", candidates: [], checkedAt: new Date() } });
  await prisma.fxRate.createMany({
    data: [
      { source: "frankfurter-ecb", base: "EUR", quote: "GBP", date: new Date("2026-12-04T00:00:00Z"), rate: "0.84", fetchedAt: new Date() },
      { source: "frankfurter-ecb", base: "EUR", quote: "USD", date: new Date("2026-12-04T00:00:00Z"), rate: "1.05", fetchedAt: new Date() }
    ]
  });
  await insertTransactions(prisma, vault, [
    { accountId: account.id, type: "DEPOSIT", date: FROM, amount: "1000" },
    { accountId: account.id, type: "DEPOSIT", date: FROM, amount: "600", currency: "USD" },
    { accountId: account.id, type: "BUY", date: FROM, amount: "-500", currency: "USD", instrumentId: live.id, quantity: "5", price: "100" }
  ]);

  const run = await createRun(prisma, vault, { fromDate: FROM, toDate: END, latestPriceDate: END });
  const days = dayList(FROM, END);
  const isLive = (d: string) => d === END;
  await insertPositionDays(
    prisma,
    run.id,
    vault.userId,
    account.id,
    live.id,
    days.map((d) => ({
      date: d,
      quantity: "5",
      price: isLive(d) ? "104" : "100",
      priceCurrency: "USD",
      priceSource: isLive(d) ? "MARKET_LIVE" : "MARKET",
      priceDate: isLive(d) ? END : d > "2026-12-04" ? "2026-12-04" : d,
      fxRate: isLive(d) ? "0.75" : "0.8",
      value: isLive(d) ? "390" : "400",
      costBasis: "400",
      ...(d === FROM ? { tradeCash: "-400" } : {})
    }))
  );
  await insertPortfolioDays(
    prisma,
    run.id,
    vault.userId,
    account.id,
    days.map((d) => {
      const holdings = isLive(d) ? 390 : 400;
      const cash = isLive(d) ? 1075 : 1080;
      return {
        date: d,
        holdingsValue: String(holdings),
        cashValue: String(cash),
        totalValue: String(holdings + cash),
        costBasis: "400",
        ...(isLive(d) ? { fxEffect: "-15" } : {}),
        ...(d === FROM ? { deposits: "1480", externalFlow: "1480" } : {})
      };
    })
  );
  await storeSummaryAsFormat4(prisma, run.id, {
    liveQuotes: [{ instrumentId: live.id, ...QUOTE }],
    liveFx: LIVE_FX,
    stats: { positionDaysBySource: { MARKET: 6, MARKET_LIVE: 1, MARKET_STALE: 0, BROKER_SNAPSHOT: 0, TRADE_INTERPOLATED: 0, TRADE_CARRIED: 0, UNPRICED: 0 } }
  });
  return { account: account.id, live: live.id, run: run.id };
}

beforeAll(async () => {
  await resetDatabase();
  ids = await seed();
  setAnalyticsDeps({
    prisma,
    // A seeded snapshot has no real inputs fingerprint, so treat any stored build as current.
    getValuationState: async (db, v) => {
      const { snapshot } = await readSnapshotState(db, v);
      return { snapshot, currentHash: snapshot?.inputsHash ?? "", isCurrent: snapshot !== null, running: false, lastFailedAt: null };
    },
    loadBaseCurrencySeries: async () => [],
    now: () => REQUEST_TIME
  });
});

afterAll(async () => {
  resetAnalyticsDeps();
  await resetDatabase();
  await prisma.$disconnect();
});

describe("a WP31 build read by the services", () => {
  it("the stored summary is format 4 and its live lists read back", async () => {
    const view = await openSnapshot(prisma, vault, ids.run);
    expect(view.liveQuotes()).toEqual([{ instrumentId: ids.live, ...QUOTE }]);
    expect(view.liveFx()).toEqual(LIVE_FX);
    expect(view.summary().stats.positionDaysBySource.MARKET_LIVE).toBe(1);
  });

  it("the trust strip counts the live-priced position as market-priced and names its live quote and rate", async () => {
    const trust = await getTrustSummary(vault, undefined, { asOf: END });
    expect(trust.valuation).toMatchObject({ state: "CURRENT", valuationDate: END });
    expect(trust.coverage).toMatchObject({
      asOf: END,
      securitiesValue: "390.00",
      marketValue: "390.00",
      estimatedValue: "0.00",
      marketShare: 1,
      estimated: [],
      complete: true
    });
    expect(trust.coverage.bySource).toMatchObject({ MARKET: "0.00", MARKET_LIVE: "390.00" });
    expect(trust.coverage.live).toEqual({
      quote: QUOTE_MARK,
      rates: [USD_MARK],
      positions: [{ instrumentId: ids.live, accountId: ids.account, name: "Livewire Corp", symbol: "LIVE", priceSource: "MARKET_LIVE", priceDate: END, value: "390.00", liveQuote: QUOTE_MARK, liveRate: USD_MARK }]
    });
    // Another date's coverage names nothing live.
    expect((await getTrustSummary(vault, undefined, { asOf: "2026-12-04" })).coverage.live).toBeNull();
  });

  it("after the session's end the quote reads as closed", async () => {
    setAnalyticsDeps({ now: () => new Date("2026-12-07T21:00:00Z") });
    try {
      const trust = await getTrustSummary(vault, undefined, { asOf: END });
      expect(trust.coverage.live?.quote).toEqual({ ...QUOTE_MARK, sessionOpen: false });
    } finally {
      setAnalyticsDeps({ now: () => REQUEST_TIME });
    }
  });

  it("holdings read the MARKET_LIVE day, and cash converts at the build's live rate on the valuation date", async () => {
    const holdings = await getHoldings(vault, {});
    expect(holdings.errors).toEqual([]);
    // The scope's live mark: the quote, and the live rate its USD share and USD cash were converted at.
    expect(holdings.query.live).toEqual({ quote: QUOTE_MARK, rates: [USD_MARK] });
    expect(holdings.rows).toHaveLength(1);
    expect(holdings.rows[0]).toMatchObject({ instrumentId: ids.live, priceSource: "MARKET_LIVE", price: "104", priceDate: END, value: "390.00", liveQuote: QUOTE_MARK, liveRate: USD_MARK });
    expect(holdings.rows[0].irr.estimated).toBe(false);
    expect(holdings.summary.cash.find((c) => c.currency === "USD")).toMatchObject({ balance: "100.00", value: "75.00", fxMissing: false });

    // A day before the valuation date converts at the daily rate.
    const earlier = await getHoldings(vault, { period: "CUSTOM", from: FROM, to: "2026-12-04" });
    expect(earlier.errors).toEqual([]);
    expect(earlier.rows[0]).toMatchObject({ priceSource: "MARKET", value: "400.00", liveQuote: null, liveRate: null });
    // The query's mark is the valuation date's, whatever period the page shows.
    expect(earlier.query.live).toEqual({ quote: QUOTE_MARK, rates: [USD_MARK] });
    expect(earlier.summary.cash.find((c) => c.currency === "USD")).toMatchObject({ value: "80.00" });
  });

  it("a benchmark converts at the build's live rates, and takes no quote traded after the build was stored", async () => {
    const listing = await prisma.marketSymbol.findFirstOrThrow({ where: { symbol: "LIVE" } });
    await prisma.benchmark.create({ data: { id: "bench-live", code: "LIVE_BENCH", name: "Live benchmark", marketSymbolId: listing.id } });
    const calls: unknown[] = [];
    setAnalyticsDeps({
      loadBaseCurrencySeries: async (_db, _id, _base, _from, _to, opts) => {
        calls.push(opts);
        return [];
      }
    });
    try {
      const ctx = await resolveAnalyticsContext(vault, { benchmark: "LIVE_BENCH" });
      await loadBenchmarkCloses(ctx);
      const { snapshot } = await readSnapshotState(prisma, vault);
      expect(calls).toEqual([{ live: { valuationDate: END, timeZone: "Europe/London", rates: LIVE_FX, builtAt: snapshot!.builtAt } }]);
    } finally {
      setAnalyticsDeps({ loadBaseCurrencySeries: async () => [] });
    }
  });

  it("a benchmark's live mark names the currency its point was converted from, though the listing's stored currency changes after the conversion", async () => {
    const listing = await prisma.marketSymbol.findFirstOrThrow({ where: { symbol: "LIVE" } });
    await prisma.benchmark.upsert({ where: { id: "bench-live" }, create: { id: "bench-live", code: "LIVE_BENCH", name: "Live benchmark", marketSymbolId: listing.id }, update: {} });
    setAnalyticsDeps({
      // The series converts from USD at the build's live legs; a full fetch then restates the shared listing in EUR.
      loadBaseCurrencySeries: async () => {
        await prisma.marketSymbol.update({ where: { id: listing.id }, data: { quoteCurrency: "EUR", providerCurrencyRaw: "EUR" } });
        return [{ date: END, close: D("75"), stale: false, live: { quote: null, rates: LIVE_FX, currency: "USD" } }];
      }
    });
    try {
      const ctx = await resolveAnalyticsContext(vault, { benchmark: "LIVE_BENCH" });
      const closes = await loadBenchmarkCloses(ctx);
      expect(closes?.live).toEqual({ date: END, mark: { quote: null, rates: [USD_MARK] } });
    } finally {
      setAnalyticsDeps({ loadBaseCurrencySeries: async () => [] });
      await prisma.marketSymbol.update({ where: { id: listing.id }, data: { quoteCurrency: "USD", providerCurrencyRaw: "USD" } });
    }
  });

  it("the holding's page names its own live quote and rate", async () => {
    const detail = await getHoldingDetail(vault, { instrumentId: ids.live });
    expect(detail?.summary.lastPrice).toEqual({ price: "104", currency: "USD", date: END, source: "MARKET_LIVE", liveQuote: QUOTE_MARK, liveRate: USD_MARK });
    expect(detail?.query.live).toEqual({ quote: QUOTE_MARK, rates: [USD_MARK] });
    // The price chart: the listing's closes, then the live point on the valuation date.
    expect(detail?.priceSeries.slice(-2)).toEqual([
      { date: "2026-12-04", price: 100, source: "MARKET", splitFactor: 1 },
      { date: END, price: 104, source: "MARKET_LIVE", splitFactor: 1 }
    ]);
  });

  it("the query names the zone its live times were formatted in: the build's, after the user's setting changed", async () => {
    expect((await getHoldings(vault, {})).query.timeZone).toBe("Europe/London");
    // The build was made in Europe/London; the user has since chosen another zone.
    await prisma.userAnalyticsSettings.upsert({ where: { userId: vault.userId }, create: { userId: vault.userId, timeZone: "America/New_York" }, update: { timeZone: "America/New_York" } });
    try {
      expect((await getAnalyticsFilters(vault)).settings.timeZone).toBe("America/New_York");
      const holdings = await getHoldings(vault, {});
      expect(holdings.query.timeZone).toBe("Europe/London");
      expect(holdings.query.live?.quote).toEqual(QUOTE_MARK);
      const trust = await getTrustSummary(vault, undefined, { asOf: END });
      expect(trust.coverage.live?.quote?.localTime).toBe("15:42");
    } finally {
      await prisma.userAnalyticsSettings.deleteMany({ where: { userId: vault.userId } });
    }
  });

  it("allocation reads the build and does not flag the live-priced holding as estimated", async () => {
    const byCurrency = await getDiversification(vault, { dimension: "currency" });
    expect(byCurrency.errors).toEqual([]);
    const usd = byCurrency.breakdowns.currency.find((s) => s.bucket === "USD");
    expect(usd).toMatchObject({ estimated: false });
    expect(byCurrency.breakdowns.holding.find((s) => s.bucket === ids.live)).toMatchObject({ value: "390.00", estimated: false });
  });
});
