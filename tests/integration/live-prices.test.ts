/**
 * Live prices against Postgres (WP31; docs/PLAN.md "WP31"): quotes and live rates in their own
 * shared tables, the fingerprint over them, a build that uses them on its valuation date only,
 * the services' request-time conversions that tie with the build, and a benchmark's live point.
 *
 * One user, base GBP, time zone Europe/London. Account "Live GIA" holds 1000 GBP and, after buying
 * 10 SYNU at 100 USD, 1000 USD. SYNU closes at 100 USD to Friday 4 Dec. Daily rates (per euro):
 * 0.84 GBP and 1.12 USD (USD→GBP 0.75). Live on Monday 7 Dec: 0.85 GBP and 1.0625 USD (USD→GBP
 * 0.8), and a SYNU quote of 103.25 USD at 15:42 London. So on the 7th the share is 10 × 103.25 ×
 * 0.8 = 826 GBP and the USD cash 800 GBP. All values are synthetic.
 */
import { AccountType, MarketLinkStatus, TransactionType } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { toDbDate } from "@/lib/analytics/dates";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl || new URL(testDatabaseUrl).pathname.replace(/^\//, "") !== "portfolytics_test") {
  throw new Error("TEST_DATABASE_URL must point to the portfolytics_test database");
}

vi.mock("@/lib/prisma", async () => {
  const { PrismaClient: Client } = await import("@prisma/client");
  return { prisma: new Client({ datasourceUrl: process.env.TEST_DATABASE_URL }) };
});

import { getHoldings } from "@/lib/analytics/services";
import { resetAnalyticsDeps, setAnalyticsDeps } from "@/lib/analytics/services/deps";
import { D } from "@/lib/decimal";
import { storeLiveFx, type LiveFxWrite } from "@/lib/market-data/live-fx";
import type { ProviderQuote } from "@/lib/market-data/providers/types";
import { storeQuotes } from "@/lib/market-data/quotes";
import { prisma } from "@/lib/prisma";
import { marketDataVersion } from "@/lib/valuation/fingerprint";
import { getValuationState, rebuildValuation } from "@/lib/valuation/persist";
import { loadBaseCurrencySeries } from "@/lib/valuation/reference-series";
import { decodeAllRows, decodeSummary } from "@/lib/valuation/snapshot";
import { readSnapshotBlobs } from "@/lib/valuation/snapshot-store";
import type { VaultContext } from "@/lib/vault/context";
import { seedAccount, seedTransaction } from "./helpers/ledger-seed";
import { resetReferenceData } from "./helpers/reference-data";
import { createVaultUser } from "./helpers/vault-user";

const MONDAY = "2026-12-07";
const TUESDAY = "2026-12-08";
const at = (iso: string) => new Date(iso);
const QUOTE_AT = at("2026-12-07T15:42:10Z");

let vault: VaultContext;
let listingId: string;
let instrumentId: string;

function providerQuote(over: Partial<ProviderQuote> = {}): ProviderQuote {
  return { price: "103.25", priceHint: 2, currencyRaw: "USD", quotedAt: QUOTE_AT, sessionStart: at("2026-12-07T14:30:00Z"), sessionEnd: at("2026-12-07T21:00:00Z"), exchangeTimezone: "America/New_York", ...over };
}

function pairAnswer(quote: string, price: string, quotedAt = at("2026-12-07T15:41:59Z"), over: Partial<ProviderQuote> = {}): LiveFxWrite {
  return {
    quote,
    answer: { price, priceHint: 4, currencyRaw: quote, quotedAt, sessionStart: at("2026-12-07T00:00:00Z"), sessionEnd: at("2026-12-07T23:59:00Z"), exchangeTimezone: "Europe/London", ...over },
    fetchedAt: new Date(quotedAt.getTime() + 30_000),
    fetchId: null
  };
}

async function storeMondayLive() {
  await storeQuotes(prisma, [{ marketSymbolId: listingId, quote: providerQuote(), fetchedAt: at("2026-12-07T15:42:30Z"), fetchId: null }]);
  await storeLiveFx(prisma, [pairAnswer("GBP", "0.85"), pairAnswer("USD", "1.0625")]);
}

async function dailyRates(dates: string[], gbp = "0.84", usd = "1.12") {
  await prisma.fxRate.createMany({
    data: dates.flatMap((date) => [
      { source: "frankfurter-ecb", base: "EUR", quote: "GBP", date: toDbDate(date), rate: gbp, fetchedAt: new Date() },
      { source: "frankfurter-ecb", base: "EUR", quote: "USD", date: toDbDate(date), rate: usd, fetchedAt: new Date() }
    ]),
    skipDuplicates: true
  });
}

async function resetAll() {
  await prisma.user.deleteMany();
  await prisma.institution.deleteMany({ where: { slug: "live-prices-broker" } });
  await prisma.instrument.deleteMany();
  await resetReferenceData(prisma);
}

async function seed() {
  const created = await createVaultUser(prisma, { email: "live-prices@example.test" });
  vault = created.vault;
  const broker = await prisma.institution.create({ data: { slug: "live-prices-broker", name: "Live Prices Broker" } });
  const account = await seedAccount(prisma, vault, { institutionSlug: broker.slug, name: "Live GIA", accountType: AccountType.GIA, currency: "GBP", durableKey: `${vault.userId}:live` });
  const instrument = await prisma.instrument.create({ data: { name: "Synthetic US Co", symbol: "SYNU", currency: "USD" } });
  instrumentId = instrument.id;
  const listing = await prisma.marketSymbol.create({
    data: { provider: "yahoo", symbol: "SYNU", quoteCurrency: "USD", providerCurrencyRaw: "USD", exchangeTimezone: "America/New_York", historyFrom: toDbDate("2026-12-01"), historyTo: toDbDate("2026-12-04") }
  });
  listingId = listing.id;
  await prisma.marketPrice.createMany({ data: ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"].map((d) => ({ marketSymbolId: listing.id, date: toDbDate(d), close: "100", fetchedAt: new Date() })) });
  await prisma.instrumentMarketLink.create({ data: { instrumentId, marketSymbolId: listing.id, status: MarketLinkStatus.RESOLVED, method: "manual", candidates: [], checkedAt: new Date() } });
  await dailyRates(["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"]);
  const tradeDate = at("2026-12-01T12:00:00Z");
  await seedTransaction(prisma, vault, { accountId: account.id, type: TransactionType.DEPOSIT, tradeDate, currency: "GBP", amount: "1000", dedupKey: "live-1" });
  await seedTransaction(prisma, vault, { accountId: account.id, type: TransactionType.DEPOSIT, tradeDate, currency: "USD", amount: "2000", dedupKey: "live-2" });
  await seedTransaction(prisma, vault, { accountId: account.id, instrumentId, type: TransactionType.BUY, tradeDate, currency: "USD", quantity: "10", price: "100", amount: "-1000", dedupKey: "live-3" });
}

async function build(now: Date) {
  const result = await rebuildValuation(prisma, vault, { now, force: true });
  expect(result.status).toBe("BUILT");
  const blobs = await readSnapshotBlobs(prisma, vault, result.runId!);
  return { summary: decodeSummary(blobs!.summary), rows: decodeAllRows(blobs!) };
}

beforeAll(async () => {
  await resetAll();
});

beforeEach(async () => {
  await resetAll();
  await seed();
});

afterAll(async () => {
  resetAnalyticsDeps();
  await resetAll();
  await prisma.$disconnect();
});

describe.sequential("quotes and live rates in their own tables", () => {
  it("stores a quote, replaces it with a newer trade, never with an older one, and counts only moved values", async () => {
    const first = await storeQuotes(prisma, [{ marketSymbolId: listingId, quote: providerQuote(), fetchedAt: at("2026-12-07T15:42:30Z"), fetchId: null }]);
    expect(first).toMatchObject({ stored: 1, changed: 1 });
    const row = await prisma.marketQuote.findUniqueOrThrow({ where: { marketSymbolId: listingId } });
    expect(row).toMatchObject({ currencyRaw: "USD", quotedAt: QUOTE_AT, sessionEnd: at("2026-12-07T21:00:00Z"), delayed: false, fetchedAt: at("2026-12-07T15:42:30Z") });
    expect(row.price.toString()).toBe("103.25");
    expect(row.sessionDate).toEqual(toDbDate(MONDAY));

    // The same trade fetched again: stored (its fetch time moves) but nothing changed.
    const again = await storeQuotes(prisma, [{ marketSymbolId: listingId, quote: providerQuote(), fetchedAt: at("2026-12-07T15:48:00Z"), fetchId: null }]);
    expect(again).toMatchObject({ stored: 1, changed: 0 });
    expect((await prisma.marketQuote.findUniqueOrThrow({ where: { marketSymbolId: listingId } })).fetchedAt).toEqual(at("2026-12-07T15:48:00Z"));

    // An older trade (another request's slower answer) is not written.
    const older = await storeQuotes(prisma, [{ marketSymbolId: listingId, quote: providerQuote({ price: "99", quotedAt: at("2026-12-07T15:30:00Z") }), fetchedAt: at("2026-12-07T15:49:00Z"), fetchId: null }]);
    expect(older).toMatchObject({ stored: 0, changed: 0 });
    expect((await prisma.marketQuote.findUniqueOrThrow({ where: { marketSymbolId: listingId } })).price.toString()).toBe("103.25");

    const newer = await storeQuotes(prisma, [{ marketSymbolId: listingId, quote: providerQuote({ price: "104", quotedAt: at("2026-12-07T15:55:00Z") }), fetchedAt: at("2026-12-07T15:55:30Z"), fetchId: null }]);
    expect(newer).toMatchObject({ stored: 1, changed: 1 });
    const dropped = await storeQuotes(prisma, [{ marketSymbolId: listingId, quote: providerQuote({ price: "-1" }), fetchedAt: at("2026-12-07T16:00:00Z"), fetchId: null }]);
    expect(dropped).toMatchObject({ stored: 0, dropped: { BAD_PRICE: 1 } });
    // A quote never reaches the closes.
    expect(await prisma.marketPrice.count({ where: { marketSymbolId: listingId, date: toDbDate(MONDAY) } })).toBe(0);
  });

  it("stores live rates per currency the same way, and a dropped answer moves only its fetch time", async () => {
    expect(await storeLiveFx(prisma, [pairAnswer("USD", "1.0625"), pairAnswer("GBP", "0.85")])).toMatchObject({ stored: 2, changed: 2 });
    const usd = await prisma.liveFxRate.findUniqueOrThrow({ where: { quote: "USD" } });
    expect(usd.rate.toString()).toBe("1.0625");
    const wrong = pairAnswer("USD", "1.07", at("2026-12-07T15:50:00Z"), { currencyRaw: "EUR" });
    expect(await storeLiveFx(prisma, [wrong])).toMatchObject({ stored: 0, changed: 0, dropped: { WRONG_CURRENCY: 1 } });
    const after = await prisma.liveFxRate.findUniqueOrThrow({ where: { quote: "USD" } });
    expect(after.rate.toString()).toBe("1.0625");
    expect(after.quotedAt).toEqual(usd.quotedAt);
    expect(after.fetchedAt).toEqual(wrong.fetchedAt);
    expect(await storeLiveFx(prisma, [pairAnswer("USD", "1.0625", at("2026-12-07T15:30:00Z"))])).toMatchObject({ stored: 0, changed: 0 });
    // A live rate never reaches the daily rates.
    expect(await prisma.fxRate.count({ where: { date: toDbDate(MONDAY) } })).toBe(0);
  });

  it("moves the market-data fingerprint when a quote's or rate's value moves, never on a fetch alone", async () => {
    const v0 = await marketDataVersion(prisma);
    await storeMondayLive();
    const v1 = await marketDataVersion(prisma);
    expect(v1).not.toBe(v0);
    await storeQuotes(prisma, [{ marketSymbolId: listingId, quote: providerQuote(), fetchedAt: at("2026-12-07T15:50:00Z"), fetchId: null }]);
    await storeLiveFx(prisma, [pairAnswer("USD", "1.0625"), pairAnswer("GBP", "0.85", at("2026-12-07T15:41:59Z"), { currencyRaw: "USD" })]);
    expect(await marketDataVersion(prisma)).toBe(v1);
    await storeLiveFx(prisma, [pairAnswer("USD", "1.063", at("2026-12-07T15:51:00Z"))]);
    const v2 = await marketDataVersion(prisma);
    expect(v2).not.toBe(v1);
    await storeQuotes(prisma, [{ marketSymbolId: listingId, quote: providerQuote({ price: "103.5", quotedAt: at("2026-12-07T15:52:00Z") }), fetchedAt: at("2026-12-07T15:52:30Z"), fetchId: null }]);
    expect(await marketDataVersion(prisma)).not.toBe(v2);
  });
});

describe.sequential("a build with live data", () => {
  it("values Monday from the quote at the live rates, records them, and leaves earlier days alone", async () => {
    const without = await build(at("2026-12-07T16:00:00Z"));
    await storeMondayLive();
    expect((await getValuationState(prisma, vault, { now: at("2026-12-07T16:00:00Z") })).isCurrent).toBe(false);
    const { summary, rows } = await build(at("2026-12-07T16:00:00Z"));

    const monday = rows.positionDays.find((r) => r.date === MONDAY)!;
    expect(monday).toMatchObject({ priceSource: "MARKET_LIVE", priceDate: MONDAY, priceCurrency: "USD" });
    expect(monday.price!.toFixed()).toBe("103.25");
    expect(monday.fxRate!.toFixed()).toBe("0.8");
    expect(monday.value.toFixed(2)).toBe("826.00");
    expect(rows.portfolioDays.find((d) => d.date === MONDAY)!.cashValue.toFixed(2)).toBe("1800.00");
    expect(summary.latestPriceDate).toBe(MONDAY);
    expect(summary.liveQuotes).toEqual([{ instrumentId, quotedAt: QUOTE_AT.toISOString(), sessionEnd: "2026-12-07T21:00:00.000Z", delayed: false }]);
    expect(summary.liveFx.map((r) => [r.currency, r.perEuro])).toEqual([
      ["GBP", "0.85"],
      ["USD", "1.0625"]
    ]);
    expect(summary.stats.positionDaysBySource.MARKET_LIVE).toBe(1);
    // Every day before Monday is as the build without live data valued it.
    const before = (r: typeof rows) => r.positionDays.filter((p) => p.date < MONDAY).map((p) => [p.date, p.value.toFixed(), p.priceSource]);
    expect(before(rows)).toEqual(before(without.rows));
    expect(without.summary.liveQuotes).toEqual([]);
    expect(without.summary.liveFx).toEqual([]);
  });

  it("the services convert Monday's cash at the build's live rates, so the cash lines tie with the build", async () => {
    await storeMondayLive();
    const { rows } = await build(at("2026-12-07T16:00:00Z"));
    setAnalyticsDeps({ prisma, now: () => at("2026-12-07T16:00:00Z") });
    try {
      const holdings = await getHoldings(vault, {});
      expect(holdings.errors).toEqual([]);
      const engineCash = rows.portfolioDays.find((d) => d.date === MONDAY)!.cashValue;
      expect(holdings.summary.cash.map((c) => [c.currency, c.value])).toEqual([
        ["GBP", "1000.00"],
        ["USD", "800.00"]
      ]);
      const sum = holdings.summary.cash.reduce((total, c) => total.plus(c.value ?? "0"), D(0));
      expect(sum.toFixed(2)).toBe(engineCash.toFixed(2));
      expect(holdings.summary.cashValue).toBe(engineCash.toFixed(2));
      expect(holdings.rows[0]).toMatchObject({ priceSource: "MARKET_LIVE", priceDate: MONDAY, liveQuote: { localTime: "15:42", sessionOpen: true }, liveRate: { currency: "USD", rate: "0.8" } });
      expect(holdings.query.live?.rates.map((r) => r.currency)).toEqual(["USD"]);
    } finally {
      resetAnalyticsDeps();
    }
  });

  it("the next day values Monday from closes and daily rates; Monday's quote still stands in for Monday's close until it is stored", async () => {
    await storeMondayLive();
    await dailyRates([MONDAY], "0.845", "1.1");
    const { summary, rows } = await build(at("2026-12-08T10:00:00Z"));
    const monday = rows.positionDays.find((r) => r.date === MONDAY)!;
    expect(monday).toMatchObject({ priceSource: "MARKET", priceDate: "2026-12-04" });
    expect(monday.fxRate!.toFixed(10)).toBe(D("0.845").div("1.1").toFixed(10));
    const tuesday = rows.positionDays.find((r) => r.date === TUESDAY)!;
    expect(tuesday).toMatchObject({ priceSource: "MARKET_LIVE", priceDate: MONDAY });
    // Monday's live rate traded on Monday: Tuesday converts at the daily rate.
    expect(tuesday.fxRate!.toFixed(10)).toBe(D("0.845").div("1.1").toFixed(10));
    expect(summary.liveFx).toEqual([]);

    await prisma.marketPrice.create({ data: { marketSymbolId: listingId, date: toDbDate(MONDAY), close: "103", fetchedAt: new Date() } });
    const stored = await build(at("2026-12-08T10:00:00Z"));
    expect(stored.rows.positionDays.find((r) => r.date === TUESDAY)).toMatchObject({ priceSource: "MARKET", priceDate: MONDAY });
    expect(stored.summary.liveQuotes).toEqual([]);
  });

  it("prefers Monday's daily rate once it was fixed after the live rate traded, and a later live rate over it", async () => {
    await storeQuotes(prisma, [{ marketSymbolId: listingId, quote: providerQuote(), fetchedAt: at("2026-12-07T15:42:30Z"), fetchId: null }]);
    await storeLiveFx(prisma, [pairAnswer("GBP", "0.85", at("2026-12-07T11:00:00Z")), pairAnswer("USD", "1.0625", at("2026-12-07T11:00:00Z"))]);
    await dailyRates([MONDAY], "0.845", "1.1");
    const early = await build(at("2026-12-07T16:00:00Z"));
    expect(early.rows.positionDays.find((r) => r.date === MONDAY)!.fxRate!.toFixed(10)).toBe(D("0.845").div("1.1").toFixed(10));
    expect(early.summary.liveFx).toEqual([]);
    await storeLiveFx(prisma, [pairAnswer("GBP", "0.85"), pairAnswer("USD", "1.0625")]);
    const late = await build(at("2026-12-07T16:00:00Z"));
    expect(late.rows.positionDays.find((r) => r.date === MONDAY)!.fxRate!.toFixed()).toBe("0.8");
  });

  it("a benchmark's series takes its own quote and the build's live rates on the valuation date only", async () => {
    await storeMondayLive();
    // The live rates a build stored at 16:00 converted at.
    const rates = [
      { currency: "GBP", perEuro: "0.85", quotedAt: "2026-12-07T15:41:59.000Z", sessionEnd: "2026-12-07T23:59:00.000Z" },
      { currency: "USD", perEuro: "1.0625", quotedAt: "2026-12-07T15:41:59.000Z", sessionEnd: "2026-12-07T23:59:00.000Z" }
    ];
    const opts = (over: { rates?: typeof rates; builtAt?: Date } = {}) => ({ live: { valuationDate: MONDAY, timeZone: "Europe/London", rates, builtAt: at("2026-12-07T16:00:00Z"), ...over } });
    const last = async (o: ReturnType<typeof opts>, to = MONDAY) => (await loadBaseCurrencySeries(prisma, listingId, "GBP", "2026-12-01", to, o)).at(-1)!;
    const live = await loadBaseCurrencySeries(prisma, listingId, "GBP", "2026-12-01", MONDAY, opts());
    expect(live.at(-1)).toMatchObject({ date: MONDAY, stale: false });
    expect(live.at(-1)!.close.toFixed()).toBe("82.6");
    expect(live.find((p) => p.date === "2026-12-06")!.close.toFixed()).toBe("75");
    const daily = await loadBaseCurrencySeries(prisma, listingId, "GBP", "2026-12-01", MONDAY);
    expect(daily.at(-1)!.close.toFixed()).toBe("75");
    // A series that ends before the valuation date reads nothing live.
    expect((await last(opts(), "2026-12-06")).close.toFixed()).toBe("75");

    // A live rate stored after the build moves nothing: the point converts at the build's rates.
    await storeLiveFx(prisma, [pairAnswer("GBP", "0.86", at("2026-12-07T16:05:00Z"))]);
    expect((await last(opts())).close.toFixed()).toBe("82.6");
    // A build that converted nothing live: the point converts at the daily rates, as the portfolio's do.
    expect((await last(opts({ rates: [] }))).close.toFixed(4)).toBe(D("103.25").times("0.84").div("1.12").toFixed(4));
    // A quote that traded after the build was stored is not used: the last close, at the build's rates.
    expect((await last(opts({ builtAt: at("2026-12-07T15:42:09Z") }))).close.toFixed()).toBe("80");
    expect((await last(opts({ builtAt: QUOTE_AT }))).close.toFixed()).toBe("82.6");
  });
});
