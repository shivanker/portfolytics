/**
 * A user's own listing choice, the review, check, and lookup (WP28, docs/PLAN.md "Choosing,
 * checking, lookup"), against Postgres with fake providers: no network. All data is synthetic.
 */
import { MarketLinkStatus, PrismaClient, RawPayloadKind, TransactionSource, TransactionType, type Prisma } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import { eachDay, fromDbDate } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import { D } from "@/lib/decimal";
import { isIsin } from "@/lib/ledger/identifiers";
import { instrumentToken } from "@/lib/ledger/instrument-token";
import { checkListing, chooseListing, clearListingChoice, type ListingDeps } from "@/lib/listings/choose";
import { ListingRouteError } from "@/lib/listings/errors";
import { lookupListings } from "@/lib/listings/lookup";
import { loadInstrumentReview, loadListingSummary, loadReviewRow } from "@/lib/listings/review";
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
  RawExchange
} from "@/lib/market-data/providers/types";
import { storeRawPayload } from "@/lib/raw-payloads";
import type { VaultContext } from "@/lib/vault/context";
import { FIRST_REVISION_MAX, getListingChoice } from "@/lib/vault/repos/listing-choices";
import { resetReferenceData } from "./helpers/reference-data";
import { seedAccount, seedCommittedBatch, seedTransaction } from "./helpers/ledger-seed";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl || !isTestDatabase(new URL(testDatabaseUrl).pathname.replace(/^\//, ""))) {
  throw new Error("TEST_DATABASE_URL must point to the portfolytics_test database");
}
const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

// ---------------------------------------------------------------------------
// Fake providers (deterministic, no network).
// ---------------------------------------------------------------------------

function raw(status: number | null, body: string | null, url = "https://fake.test/"): RawExchange {
  return { url, status, body, startedAt: new Date(), durationMs: 1, attempts: 1 };
}

function weekdays(from: LocalDate, to: LocalDate): LocalDate[] {
  return [...eachDay(from, to)].filter((day) => ![0, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay()));
}

class FakeYahoo implements DailyPriceProvider {
  readonly id = "yahoo" as const;
  readonly series = new Map<string, { closes: Map<LocalDate, string>; currency: string | null; timeZone: string }>();
  readonly calls: string[] = [];
  readonly searchCalls: string[] = [];
  readonly isinMatches = new Map<string, IsinMatch[]>();
  rateLimited = new Set<string>();
  transient = new Set<string>();
  /** Runs once, before the next chart answer: something another request commits while the chart is fetched. */
  beforeAnswer: (() => Promise<void>) | null = null;

  set(symbol: string, close: string, options: { currency?: string | null; from?: LocalDate; to?: LocalDate; timeZone?: string } = {}) {
    const days = weekdays(options.from ?? "2023-11-01", options.to ?? "2024-01-10");
    this.series.set(symbol, { closes: new Map(days.map((day) => [day, close])), currency: options.currency === undefined ? "GBP" : options.currency, timeZone: options.timeZone ?? "Europe/London" });
  }

  async searchIsin(isin: string): Promise<IsinSearchResult> {
    this.searchCalls.push(isin);
    const matches = this.isinMatches.get(isin) ?? [];
    return { kind: "ok", matches, raw: raw(200, JSON.stringify({ quotes: matches }), `https://fake.test/search?q=${isin}`) };
  }

  async fetchDaily(symbol: string, range: { from: LocalDate; to: LocalDate }): Promise<DailyBarsResult> {
    this.calls.push(symbol);
    if (this.beforeAnswer) {
      const run = this.beforeAnswer;
      this.beforeAnswer = null;
      await run();
    }
    if (this.rateLimited.has(symbol)) return { kind: "error", retryable: true, rateLimited: true, message: "HTTP 429", raw: raw(429, "Too Many Requests") };
    if (this.transient.has(symbol)) return { kind: "error", retryable: true, rateLimited: false, message: "HTTP 503", raw: raw(503, "unavailable") };
    const series = this.series.get(symbol);
    if (!series) return { kind: "not_found", raw: raw(404, '{"chart":{"result":null}}') };
    const bars = [...series.closes.entries()].filter(([date]) => date >= range.from && date <= range.to).map(([date, close]) => ({ date, adjustedClose: close }));
    return {
      kind: "ok",
      symbol,
      meta: { currencyRaw: series.currency, exchangeName: "FAKE", exchangeTimezone: series.timeZone, instrumentType: "ETF", firstTradeDate: null, regularSessionEnd: null },
      bars,
      splits: [],
      raw: raw(200, JSON.stringify({ symbol, range, bars }), `https://fake.test/chart/${symbol}`)
    };
  }
}

class FakeFx implements FxProvider {
  readonly id = "frankfurter" as const;
  readonly calls: string[][] = [];
  async fetchRange(range: { from: LocalDate; to: LocalDate }, quotes: string[]): Promise<FxResult> {
    this.calls.push(quotes);
    const rates = { GBP: "0.85", USD: "1.0625" } as Record<string, string>;
    return {
      kind: "ok",
      base: "EUR",
      rates: weekdays(range.from, range.to).flatMap((date) => quotes.filter((quote) => rates[quote]).map((quote) => ({ date, quote, rate: rates[quote] }))),
      raw: raw(200, "{}"),
      missingQuotes: quotes.filter((quote) => !rates[quote])
    };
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

function fakes() {
  const prices = new FakeYahoo();
  const fx = new FakeFx();
  const ids = new FakeIds();
  const providers: MarketDataProviders = { prices, fx, ids };
  return { prices, fx, ids, providers };
}

// ---------------------------------------------------------------------------
// Ledger fixtures.
// ---------------------------------------------------------------------------

const NOW = new Date("2024-01-10T23:00:00Z");
const ISIN_ABC = "GB00LSTABC00";
const ISIN_ALT = "GB00LSTALT09";
const ISIN_LOOKUP = "IE00LSTLKP06";

type Context = { vault: VaultContext; accountId: string };

async function createContext(email: string): Promise<Context> {
  const { vault } = await createVaultUser(prisma, { email });
  await prisma.institution.upsert({ where: { slug: "listings-test" }, update: {}, create: { slug: "listings-test", name: "Listings Test" } });
  const account = await seedAccount(prisma, vault, { institutionSlug: "listings-test", name: "Synthetic account", currency: "GBP", durableKey: `listings-test:${email}` });
  return { vault, accountId: account.id };
}

async function createInstrument(symbol: string, isin: string | null = null, exchange: string | null = "LSEETF") {
  return prisma.instrument.create({ data: { name: `${symbol} synthetic fund`, symbol, exchange, currency: "GBP", isin } });
}

let counter = 0;
async function trade(context: Context, instrumentId: string, date: LocalDate, side: "BUY" | "SELL", quantity: string, price: string, importBatchId: string | null = null) {
  counter += 1;
  const signed = side === "BUY" ? D(quantity) : D(quantity).neg();
  await seedTransaction(prisma, context.vault, {
    accountId: context.accountId,
    instrumentId,
    importBatchId,
    source: TransactionSource.MANUAL,
    type: side === "BUY" ? TransactionType.BUY : TransactionType.SELL,
    tradeDate: new Date(`${date}T12:00:00Z`),
    currency: "GBP",
    quantity: signed.toFixed(),
    price,
    amount: signed.mul(price).neg().toFixed(),
    dedupKey: `listing-trade-${counter}`
  });
}

/** One held instrument with two priced trades near 100. */
async function setup(email = "listings-owner@example.test") {
  const context = await createContext(email);
  const instrument = await createInstrument("ABC", ISIN_ABC);
  await trade(context, instrument.id, "2024-01-03", "BUY", "10", "100.5");
  await trade(context, instrument.id, "2024-01-09", "BUY", "5", "101");
  return { context, instrument, token: instrumentToken(context.vault, instrument.id) };
}

function deps(providers: MarketDataProviders | null, prismaClient: PrismaClient = prisma): ListingDeps {
  return { prisma: prismaClient, providers, now: NOW };
}

async function failure(promise: Promise<unknown>): Promise<ListingRouteError> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught
  );
  expect(error).toBeInstanceOf(ListingRouteError);
  return error as ListingRouteError;
}

/** A new choice's revision as the row reports it: a whole number from 1 to `FIRST_REVISION_MAX` (`firstRevision`, random). */
function newRevision(choice: { revision: number } | null): number {
  expect(choice).not.toBeNull();
  const revision = choice!.revision;
  expect(Number.isInteger(revision) && revision >= 1 && revision <= FIRST_REVISION_MAX).toBe(true);
  return revision;
}

async function linkRow(instrumentId: string) {
  return prisma.instrumentMarketLink.findUnique({ where: { instrumentId } });
}

async function setLink(instrumentId: string, data: { status: MarketLinkStatus; symbol?: string; priceCheckPassed?: boolean | null; candidates?: Prisma.InputJsonValue }) {
  const listing = data.symbol ? await prisma.marketSymbol.findUniqueOrThrow({ where: { provider_symbol: { provider: "yahoo", symbol: data.symbol } } }) : null;
  await prisma.instrumentMarketLink.create({
    data: { instrumentId, status: data.status, marketSymbolId: listing?.id ?? null, method: listing ? "openfigi_isin" : null, candidates: data.candidates ?? [], priceCheckPassed: data.priceCheckPassed ?? null, checkedAt: NOW, revision: 1 }
  });
}

/**
 * A client whose next interactive transaction first runs `change` on the real client: something
 * another request commits between a check's read and its write (`racingClient` does the same for
 * serializable transactions only).
 */
function beforeNextTransaction(change: () => Promise<void>): PrismaClient {
  let pending: (() => Promise<void>) | null = change;
  return new Proxy(prisma, {
    get(target, property) {
      if (property === "$transaction") {
        return async (...args: unknown[]) => {
          if (pending) {
            const run = pending;
            pending = null;
            await run();
          }
          return (target.$transaction as (...inner: unknown[]) => Promise<unknown>)(...args);
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? (value as (...inner: unknown[]) => unknown).bind(target) : value;
    }
  });
}

beforeAll(async () => {
  await prisma.$connect();
  for (const isin of [ISIN_ABC, ISIN_ALT, ISIN_LOOKUP]) expect(isIsin(isin), isin).toBe(true);
});

beforeEach(async () => {
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
  await resetReferenceData(prisma);
});

afterAll(async () => {
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
  await resetReferenceData(prisma);
  await prisma.$disconnect();
});

// ---------------------------------------------------------------------------

describe("checking a listing", () => {
  it("fetches it, answers this user's evidence, and stores its closes with no link, need, or choice", async () => {
    const { prices, providers } = fakes();
    const { context, instrument, token } = await setup();
    prices.set("ABC.L", "100");
    const { alternative } = await checkListing(deps(providers), context.vault, { instrumentToken: token, symbol: "ABC.L" });
    expect(alternative).toMatchObject({ symbol: "ABC.L", exchange: "FAKE", quoteCurrency: "GBP", origin: "LOOKUP", foundBy: "your search" });
    expect(alternative.evidence).toMatchObject({ outcome: "PASSED", anchors: 2, withinBand: 2, sentence: "2 of your 2 trade prices fall within this listing's prices on their days." });
    expect(prices.calls).toEqual(["ABC.L"]);
    const listing = await prisma.marketSymbol.findUniqueOrThrow({ where: { provider_symbol: { provider: "yahoo", symbol: "ABC.L" } } });
    expect(listing.quoteCurrency).toBe("GBP");
    expect(await prisma.marketPrice.count({ where: { marketSymbolId: listing.id } })).toBeGreaterThan(20);
    expect(await prisma.listingNeed.count()).toBe(0);
    expect(await linkRow(instrument.id)).toBeNull();
    expect(await prisma.userListingChoice.count()).toBe(0);
  });

  it("answers a failing listing's evidence, with the pence hint, and stores it too; a listing with no data is evidence, not an error", async () => {
    const { prices, providers } = fakes();
    const { context, token } = await setup();
    prices.set("ABC.X", "10050");
    const failed = await checkListing(deps(providers), context.vault, { instrumentToken: token, symbol: "ABC.X" });
    expect(failed.alternative.evidence).toMatchObject({ outcome: "FAILED", anchors: 2, sentence: expect.stringContaining("pence") });
    expect(await prisma.marketSymbol.count({ where: { symbol: "ABC.X" } })).toBe(1);
    const missing = await checkListing(deps(providers), context.vault, { instrumentToken: token, symbol: "NOPE.L" });
    expect(missing.alternative.evidence).toMatchObject({ outcome: "NO_DATA", sentence: "The price provider has no data for this listing." });
    expect(await prisma.marketSymbol.count({ where: { symbol: "NOPE.L" } })).toBe(0);
  });

  it("answers provider failures, a rate limit, market data off, and a malformed symbol with their codes", async () => {
    const { prices, providers } = fakes();
    const { context, token } = await setup();
    prices.transient.add("ABC.L");
    expect(await failure(checkListing(deps(providers), context.vault, { instrumentToken: token, symbol: "ABC.L" }))).toMatchObject({ status: 502, code: "PROVIDER_ERROR" });
    prices.rateLimited.add("ABC.DE");
    expect(await failure(checkListing(deps(providers), context.vault, { instrumentToken: token, symbol: "ABC.DE" }))).toMatchObject({ status: 503, code: "PROVIDER_RATE_LIMITED" });
    expect(await failure(checkListing(deps(null), context.vault, { instrumentToken: token, symbol: "ABC.L" }))).toMatchObject({ status: 503, code: "MARKET_DATA_DISABLED" });
    expect(await failure(checkListing(deps(providers), context.vault, { instrumentToken: token, symbol: "not a symbol" }))).toMatchObject({ status: 400, code: "INVALID_REQUEST" });
  });
});

describe("choosing a listing", () => {
  it("fetches when the stored history is short and not otherwise, records the need, and never writes the shared link", async () => {
    const { prices, providers } = fakes();
    const { context, instrument, token } = await setup();
    prices.set("ABC.L", "100");
    prices.set("ABC.DE", "100");
    await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: "ABC.DE", quoteCurrency: "GBP", providerCurrencyRaw: "GBP" } });
    await setLink(instrument.id, { status: MarketLinkStatus.RESOLVED, symbol: "ABC.DE", priceCheckPassed: true });
    const before = await linkRow(instrument.id);

    const first = await chooseListing(deps(providers), context.vault, { instrumentToken: token, kind: "LISTING", symbol: "ABC.L", origin: "LOOKUP", expectedRevision: null });
    expect(prices.calls).toEqual(["ABC.L"]);
    expect(first.row).toMatchObject({ state: "CHOSEN", reason: null, listing: { symbol: "ABC.L", source: "YOUR_CHOICE", quoteCurrency: "GBP" }, choice: { kind: "LISTING", origin: "LOOKUP" } });
    const firstRevision = newRevision(first.row.choice);
    expect(first.row.evidence?.outcome).toBe("PASSED");
    // The shared link's listing is offered back as an alternative.
    expect(first.row.alternatives.map((alternative) => alternative.symbol)).toContain("ABC.DE");
    const listing = await prisma.marketSymbol.findUniqueOrThrow({ where: { provider_symbol: { provider: "yahoo", symbol: "ABC.L" } }, include: { listingNeed: true } });
    expect(fromDbDate(listing.listingNeed!.neededFrom)).toBe("2024-01-01");
    expect(await getListingChoice(prisma, context.vault, instrument.id)).toMatchObject({ choice: { kind: "LISTING", provider: "yahoo", symbol: "ABC.L" }, origin: "LOOKUP", checkAtChoice: "PASSED" });

    // The history now covers the need: confirming it makes no request.
    const second = await chooseListing(deps(providers), context.vault, { instrumentToken: token, kind: "LISTING", symbol: "ABC.L", origin: "CONFIRMED", expectedRevision: firstRevision });
    expect(prices.calls).toEqual(["ABC.L"]);
    expect(second.row.choice).toMatchObject({ origin: "CONFIRMED", revision: firstRevision + 1 });
    expect(await linkRow(instrument.id)).toEqual(before);
  });

  it("refuses a second create, a stale revision, and a stale clear as conflicts", async () => {
    const { prices, providers } = fakes();
    const { context, token } = await setup();
    prices.set("ABC.L", "100");
    const created = await chooseListing(deps(providers), context.vault, { instrumentToken: token, kind: "LISTING", symbol: "ABC.L", origin: "LOOKUP", expectedRevision: null });
    const revision = newRevision(created.row.choice);
    expect(await failure(chooseListing(deps(providers), context.vault, { instrumentToken: token, kind: "LISTING", symbol: "ABC.L", origin: "LOOKUP", expectedRevision: null }))).toMatchObject({ status: 409, code: "REVISION_CONFLICT" });
    expect(await failure(chooseListing(deps(null), context.vault, { instrumentToken: token, kind: "NO_MARKET_DATA", expectedRevision: revision + 1 }))).toMatchObject({ status: 409, code: "REVISION_CONFLICT" });
    expect(await failure(clearListingChoice(deps(null), context.vault, { instrumentToken: token, expectedRevision: revision + 1 }))).toMatchObject({ status: 409, code: "REVISION_CONFLICT" });
  });

  it("refuses a save and a clear read before the choice was cleared and made again in another window", async () => {
    const { prices, providers } = fakes();
    const { context, instrument, token } = await setup();
    prices.set("ABC.L", "100");
    // Window A reads the user's first choice.
    const readByA = await chooseListing(deps(providers), context.vault, { instrumentToken: token, kind: "LISTING", symbol: "ABC.L", origin: "LOOKUP", expectedRevision: null });
    const staleRevision = newRevision(readByA.row.choice);
    // Window B clears it and records a different choice.
    await clearListingChoice(deps(null), context.vault, { instrumentToken: token, expectedRevision: staleRevision });
    const madeByB = await chooseListing(deps(null), context.vault, { instrumentToken: token, kind: "NO_MARKET_DATA", expectedRevision: null });
    expect(newRevision(madeByB.row.choice)).not.toBe(staleRevision);
    const replacement = await getListingChoice(prisma, context.vault, instrument.id);
    // Window A's save and clear, sent with the revision it read, are both conflicts.
    expect(await failure(chooseListing(deps(providers), context.vault, { instrumentToken: token, kind: "LISTING", symbol: "ABC.L", origin: "LOOKUP", expectedRevision: staleRevision }))).toMatchObject({ status: 409, code: "REVISION_CONFLICT" });
    expect(await failure(clearListingChoice(deps(null), context.vault, { instrumentToken: token, expectedRevision: staleRevision }))).toMatchObject({ status: 409, code: "REVISION_CONFLICT" });
    expect(await getListingChoice(prisma, context.vault, instrument.id)).toEqual(replacement);
    expect(replacement?.choice).toEqual({ kind: "NO_MARKET_DATA" });
  });

  it("needs the user's acknowledgement for a listing their trades disagree with, then prices from it, labelled", async () => {
    const { prices, providers } = fakes();
    const { context, instrument, token } = await setup();
    prices.set("ABC.X", "150");
    const refused = await failure(chooseListing(deps(providers), context.vault, { instrumentToken: token, kind: "LISTING", symbol: "ABC.X", origin: "LOOKUP", expectedRevision: null }));
    expect(refused).toMatchObject({ status: 422, code: "MISMATCH_NOT_ACKNOWLEDGED", evidence: { outcome: "FAILED", anchors: 2 } });
    expect(await getListingChoice(prisma, context.vault, instrument.id)).toBeNull();
    const chosen = await chooseListing(deps(providers), context.vault, { instrumentToken: token, kind: "LISTING", symbol: "ABC.X", origin: "LOOKUP", expectedRevision: null, acknowledgeMismatch: true });
    expect(chosen.row).toMatchObject({ state: "CHOSEN", reason: "CHOSEN_LISTING_DISAGREES", attention: false });
    expect((await getListingChoice(prisma, context.vault, instrument.id))?.checkAtChoice).toBe("FAILED");
  });

  it("confirms only the listing that prices the row now", async () => {
    const { prices, providers } = fakes();
    const { context, instrument, token } = await setup();
    prices.set("ABC.L", "100");
    prices.set("ABC.DE", "100");
    await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: "ABC.DE", quoteCurrency: "GBP", providerCurrencyRaw: "GBP" } });
    await setLink(instrument.id, { status: MarketLinkStatus.RESOLVED, symbol: "ABC.DE", priceCheckPassed: true });
    expect(await failure(chooseListing(deps(providers), context.vault, { instrumentToken: token, kind: "LISTING", symbol: "ABC.L", origin: "CONFIRMED", expectedRevision: null }))).toMatchObject({ status: 400, code: "CONFIRM_NOT_CURRENT" });
    const confirmed = await chooseListing(deps(providers), context.vault, { instrumentToken: token, kind: "LISTING", symbol: "ABC.DE", origin: "CONFIRMED", expectedRevision: null });
    expect(confirmed.row.choice?.origin).toBe("CONFIRMED");
  });

  it("refuses a listing with no data, no currency, or no closes for the held dates, and writes nothing", async () => {
    const { prices, providers } = fakes();
    const { context, instrument, token } = await setup();
    prices.set("NOCUR.L", "100", { currency: null });
    prices.set("OLD.L", "100", { from: "2020-01-01", to: "2020-03-01" });
    expect(await failure(chooseListing(deps(providers), context.vault, { instrumentToken: token, kind: "LISTING", symbol: "NOPE.L", origin: "LOOKUP", expectedRevision: null }))).toMatchObject({ status: 422, code: "NO_DATA" });
    expect(await failure(chooseListing(deps(providers), context.vault, { instrumentToken: token, kind: "LISTING", symbol: "NOCUR.L", origin: "LOOKUP", expectedRevision: null }))).toMatchObject({ status: 422, code: "NO_CURRENCY" });
    expect(await failure(chooseListing(deps(providers), context.vault, { instrumentToken: token, kind: "LISTING", symbol: "OLD.L", origin: "LOOKUP", expectedRevision: null }))).toMatchObject({ status: 422, code: "NO_BARS_IN_RANGE" });
    expect(await getListingChoice(prisma, context.vault, instrument.id)).toBeNull();
    expect(await prisma.listingNeed.count()).toBe(0);
  });

  it("records no market price and clears a choice without a provider, writing only the user's row", async () => {
    const { context, instrument, token } = await setup();
    await setLink(instrument.id, { status: MarketLinkStatus.UNRESOLVED });
    const before = await linkRow(instrument.id);
    const none = await chooseListing(deps(null), context.vault, { instrumentToken: token, kind: "NO_MARKET_DATA", expectedRevision: null });
    expect(none.row).toMatchObject({ state: "NO_MARKET_PRICE", listing: null, choice: { kind: "NO_MARKET_DATA", origin: null }, attention: false });
    const cleared = await clearListingChoice(deps(null), context.vault, { instrumentToken: token, expectedRevision: newRevision(none.row.choice) });
    expect(cleared.row).toMatchObject({ state: "TO_REVIEW", reason: "NO_LISTING", choice: null, attention: true });
    expect(await linkRow(instrument.id)).toEqual(before);
    expect(await prisma.listingNeed.count()).toBe(0);
  });

  it("refuses with LISTING_CURRENCY_CHANGED when the listing's currency changes between the check and the write", async () => {
    const { prices, providers } = fakes();
    const { context, instrument, token } = await setup();
    // The chart states no currency; the listing records a provider's, which the check reads.
    prices.set("ABC.L", "100", { currency: null });
    await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: "ABC.L", quoteCurrency: "GBP", providerCurrencyRaw: "GBP" } });
    const racing = beforeNextTransaction(async () => {
      await prisma.marketSymbol.update({ where: { provider_symbol: { provider: "yahoo", symbol: "ABC.L" } }, data: { quoteCurrency: "GBX", providerCurrencyRaw: "GBp" } });
    });
    expect(await failure(chooseListing(deps(providers, racing), context.vault, { instrumentToken: token, kind: "LISTING", symbol: "ABC.L", origin: "LOOKUP", expectedRevision: null }))).toMatchObject({ status: 409, code: "LISTING_CURRENCY_CHANGED" });
    expect(await getListingChoice(prisma, context.vault, instrument.id)).toBeNull();
    expect(await prisma.listingNeed.count()).toBe(0);
    expect(await prisma.marketPrice.count()).toBe(0);
  });

  it("keeps a choice through a rollback and re-import of its rows", async () => {
    const { prices, providers } = fakes();
    const { context, instrument, token } = await setup();
    prices.set("ABC.L", "100");
    const chosen = await chooseListing(deps(providers), context.vault, { instrumentToken: token, kind: "LISTING", symbol: "ABC.L", origin: "LOOKUP", expectedRevision: null });
    await prisma.transaction.deleteMany({ where: { userId: context.vault.userId } });
    await expect(loadReviewRow(prisma, context.vault, instrument.id)).rejects.toMatchObject({ code: "INSTRUMENT_NOT_FOUND" });
    await trade(context, instrument.id, "2024-01-03", "BUY", "10", "100.5");
    expect((await loadReviewRow(prisma, context.vault, instrument.id)).choice).toMatchObject({ kind: "LISTING", revision: newRevision(chosen.row.choice) });
  });
});

describe("a currency an admin stated for a listing whose provider states none", () => {
  // The admin's statement: a currency with no provider text, not inferred (`listingCurrencyOrigin` "admin").
  const ADMIN_GBP = { quoteCurrency: "GBP", providerCurrencyRaw: null, currencyInferred: false };
  // An earlier build's inference from one user's trades: never a currency.
  const TRADE_INFERRED_GBP = { quoteCurrency: "GBP", providerCurrencyRaw: null, currencyInferred: true };
  const listingRow = (symbol: string) => prisma.marketSymbol.findUniqueOrThrow({ where: { provider_symbol: { provider: "yahoo", symbol } } });

  it("is read when a check must fetch the listing's history", async () => {
    const { prices, providers } = fakes();
    const { context, token } = await setup();
    prices.set("ABC.L", "100", { currency: null });
    await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: "ABC.L", ...ADMIN_GBP } });
    const { alternative } = await checkListing(deps(providers), context.vault, { instrumentToken: token, symbol: "ABC.L" });
    expect(prices.calls).toEqual(["ABC.L"]);
    expect(alternative).toMatchObject({ symbol: "ABC.L", quoteCurrency: "GBP", evidence: { outcome: "PASSED", anchors: 2 } });
    // The closes are stored, and the listing's currency stays the admin's.
    const listing = await listingRow("ABC.L");
    expect(listing).toMatchObject(ADMIN_GBP);
    expect(await prisma.marketPrice.count({ where: { marketSymbolId: listing.id } })).toBeGreaterThan(20);
  });

  it("is read when a choice must fetch the listing's history, and the choice is made", async () => {
    const { prices, providers } = fakes();
    const { context, instrument, token } = await setup();
    prices.set("ABC.L", "100", { currency: null });
    await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: "ABC.L", ...ADMIN_GBP } });
    const chosen = await chooseListing(deps(providers), context.vault, { instrumentToken: token, kind: "LISTING", symbol: "ABC.L", origin: "LOOKUP", expectedRevision: null });
    expect(prices.calls).toEqual(["ABC.L"]);
    expect(chosen.row).toMatchObject({ state: "CHOSEN", listing: { symbol: "ABC.L", source: "YOUR_CHOICE", quoteCurrency: "GBP" }, evidence: { outcome: "PASSED" } });
    expect(await getListingChoice(prisma, context.vault, instrument.id)).toMatchObject({ choice: { kind: "LISTING", symbol: "ABC.L" }, checkAtChoice: "PASSED" });
    const listing = await listingRow("ABC.L");
    expect(listing).toMatchObject(ADMIN_GBP);
    expect(await prisma.marketPrice.count({ where: { marketSymbolId: listing.id } })).toBeGreaterThan(20);
    expect(await prisma.listingNeed.count()).toBe(1);
  });

  it("is read by a lookup, which still stores nothing", async () => {
    const { prices, providers } = fakes();
    const { context, token } = await setup();
    prices.set("ABC.L", "100", { currency: null });
    await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: "ABC.L", ...ADMIN_GBP } });
    const answer = await lookupListings(deps(providers), context.vault, { instrumentToken: token, query: "ABC" });
    expect(answer.alternatives.find((alternative) => alternative.symbol === "ABC.L")).toMatchObject({ quoteCurrency: "GBP", evidence: { outcome: "PASSED" } });
    expect(await prisma.marketPrice.count()).toBe(0);
  });

  it("is not a trade-inferred currency, which still answers no currency", async () => {
    const { prices, providers } = fakes();
    const { context, instrument, token } = await setup();
    prices.set("ABC.L", "100", { currency: null });
    await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: "ABC.L", ...TRADE_INFERRED_GBP } });
    const { alternative } = await checkListing(deps(providers), context.vault, { instrumentToken: token, symbol: "ABC.L" });
    expect(alternative).toMatchObject({ quoteCurrency: null, evidence: { outcome: "NO_CURRENCY" } });
    expect(await failure(chooseListing(deps(providers), context.vault, { instrumentToken: token, kind: "LISTING", symbol: "ABC.L", origin: "LOOKUP", expectedRevision: null }))).toMatchObject({ status: 422, code: "NO_CURRENCY" });
    const lookedUp = await lookupListings(deps(providers), context.vault, { instrumentToken: token, query: "ABC" });
    expect(lookedUp.alternatives.find((alternative) => alternative.symbol === "ABC.L")?.evidence.outcome).toBe("NO_CURRENCY");
    expect(await getListingChoice(prisma, context.vault, instrument.id)).toBeNull();
    expect(await listingRow("ABC.L")).toMatchObject(TRADE_INFERRED_GBP);
    expect(await prisma.marketPrice.count()).toBe(0);
  });

  it("gives way to a currency the chart states, as before", async () => {
    const { prices, providers } = fakes();
    const { context, token } = await setup();
    // The admin said USD; the chart now says GBP, and the closes are read in the chart's.
    prices.set("ABC.L", "100", { currency: "GBP" });
    await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: "ABC.L", quoteCurrency: "USD", providerCurrencyRaw: null, currencyInferred: false } });
    const { alternative } = await checkListing(deps(providers), context.vault, { instrumentToken: token, symbol: "ABC.L" });
    expect(alternative).toMatchObject({ quoteCurrency: "GBP", evidence: { outcome: "PASSED", anchors: 2 } });
    expect(await listingRow("ABC.L")).toMatchObject({ quoteCurrency: "GBP", providerCurrencyRaw: "GBP", currencyInferred: false });
    await prisma.marketPrice.deleteMany();
    await prisma.marketSymbol.update({ where: { provider_symbol: { provider: "yahoo", symbol: "ABC.L" } }, data: { quoteCurrency: "USD", providerCurrencyRaw: null, historyFrom: null, historyTo: null } });
    const chosen = await chooseListing(deps(providers), context.vault, { instrumentToken: token, kind: "LISTING", symbol: "ABC.L", origin: "LOOKUP", expectedRevision: null });
    expect(prices.calls).toEqual(["ABC.L", "ABC.L"]);
    expect(chosen.row).toMatchObject({ state: "CHOSEN", listing: { quoteCurrency: "GBP" }, evidence: { outcome: "PASSED" } });
    expect(await listingRow("ABC.L")).toMatchObject({ quoteCurrency: "GBP", providerCurrencyRaw: "GBP", currencyInferred: false });
  });

  it("refuses the choice when the admin's currency changes between the check and the write", async () => {
    const { prices, providers } = fakes();
    const { context, instrument, token } = await setup();
    prices.set("ABC.L", "100", { currency: null });
    await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: "ABC.L", ...ADMIN_GBP } });
    const racing = beforeNextTransaction(async () => {
      await prisma.marketSymbol.update({ where: { provider_symbol: { provider: "yahoo", symbol: "ABC.L" } }, data: { quoteCurrency: "USD" } });
    });
    expect(await failure(chooseListing(deps(providers, racing), context.vault, { instrumentToken: token, kind: "LISTING", symbol: "ABC.L", origin: "LOOKUP", expectedRevision: null }))).toMatchObject({ status: 409, code: "LISTING_CURRENCY_CHANGED" });
    expect(await getListingChoice(prisma, context.vault, instrument.id)).toBeNull();
    expect(await prisma.marketPrice.count()).toBe(0);
  });

  it("answers no currency when the admin's statement is withdrawn while the chart is fetched", async () => {
    const { prices, providers } = fakes();
    const { context, instrument, token } = await setup();
    prices.set("ABC.L", "100", { currency: null });
    await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: "ABC.L", ...ADMIN_GBP } });
    const withdraw = async () => {
      await prisma.marketSymbol.update({ where: { provider_symbol: { provider: "yahoo", symbol: "ABC.L" } }, data: { quoteCurrency: null } });
    };
    prices.beforeAnswer = withdraw;
    expect(await failure(chooseListing(deps(providers), context.vault, { instrumentToken: token, kind: "LISTING", symbol: "ABC.L", origin: "LOOKUP", expectedRevision: null }))).toMatchObject({ status: 422, code: "NO_CURRENCY" });
    expect(await getListingChoice(prisma, context.vault, instrument.id)).toBeNull();
    await prisma.marketSymbol.update({ where: { provider_symbol: { provider: "yahoo", symbol: "ABC.L" } }, data: ADMIN_GBP });
    prices.beforeAnswer = withdraw;
    const { alternative } = await checkListing(deps(providers), context.vault, { instrumentToken: token, symbol: "ABC.L" });
    expect(alternative).toMatchObject({ quoteCurrency: null, evidence: { outcome: "NO_CURRENCY" } });
    expect(await prisma.marketPrice.count()).toBe(0);
  });
});

describe("looking up listings", () => {
  it("orders an ISIN's listings as resolution does, fetches at most three, and stores no closes", async () => {
    const { prices, ids, providers } = fakes();
    const { context, token } = await setup();
    prices.isinMatches.set(ISIN_LOOKUP, [
      { symbol: "0P0000LKP1.L", fund: true },
      { symbol: "LKPS.L", fund: false }
    ]);
    ids.listings.set(ISIN_LOOKUP, [
      { ticker: "LKP", exchCode: "LN", name: "Synthetic lookup fund", securityType: "ETP", marketSector: "Equity" },
      { ticker: "LKPU", exchCode: "LN", name: "Synthetic lookup fund", securityType: "ETP", marketSector: "Equity" }
    ]);
    prices.set("0P0000LKP1.L", "100");
    prices.set("LKP.L", "100");
    const answer = await lookupListings(deps(providers), context.vault, { instrumentToken: token, query: ` ${ISIN_LOOKUP.toLowerCase()} ` });
    expect(answer.query).toBe("ISIN");
    expect(answer.alternatives.map((alternative) => alternative.symbol)).toEqual(["0P0000LKP1.L", "LKP.L", "LKPU.L", "LKPS.L"]);
    expect(answer.alternatives.map((alternative) => alternative.evidence.outcome)).toEqual(["PASSED", "PASSED", "NO_DATA", "NOT_FETCHED"]);
    expect(answer.alternatives.every((alternative) => alternative.origin === "LOOKUP" && alternative.foundBy === "your search")).toBe(true);
    expect(answer.incomplete).toBe(false);
    expect(prices.searchCalls).toEqual([ISIN_LOOKUP]);
    expect(prices.calls).toEqual(["0P0000LKP1.L", "LKP.L", "LKPU.L"]);
    expect(await prisma.marketPrice.count()).toBe(0);
    expect(await prisma.marketSymbol.count({ where: { symbol: { in: ["0P0000LKP1.L", "LKP.L"] } } })).toBe(0);
    // The fetch audit is the one thing written.
    expect(await prisma.marketDataFetch.count({ where: { provider: "yahoo" } })).toBe(4);
  });

  it("gives a ticker and its exchange-suffix rewrite", async () => {
    const { prices, providers } = fakes();
    const { context, token } = await setup();
    prices.set("ABC.L", "100");
    const answer = await lookupListings(deps(providers), context.vault, { instrumentToken: token, query: "ABC" });
    expect(answer).toMatchObject({ query: "TICKER", incomplete: false });
    expect(answer.alternatives.map((alternative) => [alternative.symbol, alternative.evidence.outcome])).toEqual([
      ["ABC", "NO_DATA"],
      ["ABC.L", "PASSED"]
    ]);
  });
});

describe("another user's instrument", () => {
  it("is not found on every operation, and another user's batch is not found for the summary", async () => {
    const { prices, providers } = fakes();
    prices.set("ABC.L", "100");
    const owner = await setup();
    const other = await createContext("listings-other@example.test");
    const foreign = owner.token;
    const operations = [
      () => checkListing(deps(providers), other.vault, { instrumentToken: foreign, symbol: "ABC.L" }),
      () => chooseListing(deps(providers), other.vault, { instrumentToken: foreign, kind: "LISTING", symbol: "ABC.L", origin: "LOOKUP", expectedRevision: null }),
      () => chooseListing(deps(null), other.vault, { instrumentToken: foreign, kind: "NO_MARKET_DATA", expectedRevision: null }),
      () => clearListingChoice(deps(null), other.vault, { instrumentToken: foreign, expectedRevision: 1 }),
      () => lookupListings(deps(providers), other.vault, { instrumentToken: foreign, query: "ABC.L" })
    ];
    for (const operation of operations) expect(await failure(operation())).toMatchObject({ status: 404, code: "INSTRUMENT_NOT_FOUND" });
    expect(prices.calls).toEqual([]);
    const payload = await storeRawPayload({ prisma, vault: owner.context.vault, kind: RawPayloadKind.CSV_TEXT, provider: "test", content: "synthetic" });
    const batch = await seedCommittedBatch(prisma, owner.context.vault, payload.id);
    expect(await failure(loadListingSummary(prisma, other.vault, { batchId: batch.id }))).toMatchObject({ status: 404 });
    expect(await failure(loadListingSummary(prisma, owner.context.vault, { batchId: "unknown-batch" }))).toMatchObject({ status: 404 });
  });
});

describe("the review", () => {
  it("states each row, asks for attention only for held instruments to review, counts held ones, and sorts attention first", async () => {
    const { context, instrument: matched } = await setup();
    // A held instrument whose shared link found nothing.
    const unresolved = await createInstrument("ALT", ISIN_ALT);
    await trade(context, unresolved.id, "2024-01-04", "BUY", "3", "20");
    // A closed position, also unresolved.
    const closed = await createInstrument("CLS");
    await trade(context, closed.id, "2024-01-02", "BUY", "2", "50");
    await trade(context, closed.id, "2024-01-05", "SELL", "2", "51");
    // A held instrument resolution has not reached yet.
    const pending = await createInstrument("PND");
    await trade(context, pending.id, "2024-01-04", "BUY", "1", "10");

    const listing = await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: "ABC.L", quoteCurrency: "GBP", providerCurrencyRaw: "GBP", exchangeName: "LSE", exchangeTimezone: "Europe/London", historyFrom: new Date("2023-12-01"), historyTo: new Date("2024-01-10") } });
    await prisma.marketPrice.createMany({ data: weekdays("2023-12-01", "2024-01-10").map((day) => ({ marketSymbolId: listing.id, date: new Date(`${day}T00:00:00Z`), close: "100", fetchedAt: NOW })) });
    await setLink(matched.id, { status: MarketLinkStatus.RESOLVED, symbol: "ABC.L", priceCheckPassed: true, candidates: [{ symbol: "ABC.L", method: "openfigi_isin", outcome: "passed", detail: "price check passed" }, { symbol: "ABC.DE", method: "openfigi_isin", outcome: "not_found", detail: null }] });
    await setLink(unresolved.id, { status: MarketLinkStatus.UNRESOLVED, candidates: [{ symbol: "ALT.L", method: "yahoo_isin", outcome: "no_currency", detail: null }] });
    await setLink(closed.id, { status: MarketLinkStatus.UNRESOLVED });

    const page = await loadInstrumentReview(prisma, context.vault, { now: NOW });
    expect(page.rows.map((row) => [row.file.symbol, row.state, row.reason, row.held, row.attention])).toEqual([
      ["ALT", "TO_REVIEW", "NO_LISTING", true, true],
      ["PND", "PENDING", null, true, false],
      ["ABC", "MATCHED", null, true, false],
      ["CLS", "TO_REVIEW", "NO_LISTING", false, false]
    ]);
    expect(page.counts).toEqual({ total: 3, attention: 1, matched: 1, chosen: 0, noMarketPrice: 0, pending: 1 });
    const abc = page.rows[2];
    expect(abc.listing).toEqual({ symbol: "ABC.L", exchange: "LSE", quoteCurrency: "GBP", source: "AUTOMATIC", lastCloseDate: "2024-01-10" });
    expect(abc.evidence).toMatchObject({ outcome: "PASSED", anchors: 2 });
    expect(abc.alternatives).toEqual([{ symbol: "ABC.DE", exchange: null, quoteCurrency: null, origin: "CANDIDATE", foundBy: "identifier", evidence: expect.objectContaining({ outcome: "NO_DATA" }) }]);
    expect(abc.accounts).toEqual([{ id: context.accountId, name: "Synthetic account" }]);
    expect(abc.instrumentToken).toBe(instrumentToken(context.vault, matched.id));
    expect(page.rows[0].alternatives).toEqual([expect.objectContaining({ symbol: "ALT.L", foundBy: "fund search", evidence: expect.objectContaining({ outcome: "NO_CURRENCY" }) })]);
    expect(page.suggestionsEnabled).toBe(false);
    expect(page.rows.every((row) => row.suggestible === false)).toBe(true);
    // No catalogue id anywhere in the page.
    const text = JSON.stringify(page);
    for (const id of [matched.id, unresolved.id, closed.id, pending.id]) expect(text).not.toContain(id);

    expect(await loadListingSummary(prisma, context.vault, { now: NOW })).toEqual({ scope: "LEDGER", total: 3, matched: 1, attention: 1, pending: 1, suggestible: [] });
  });

  it("summarises one committed batch's instruments", async () => {
    const context = await createContext("listings-batch@example.test");
    const inBatch = await createInstrument("BAT");
    const outside = await createInstrument("OUT");
    const payload = await storeRawPayload({ prisma, vault: context.vault, kind: RawPayloadKind.CSV_TEXT, provider: "test", content: "synthetic batch" });
    const batch = await seedCommittedBatch(prisma, context.vault, payload.id);
    await trade(context, inBatch.id, "2024-01-04", "BUY", "1", "10", batch.id);
    await trade(context, outside.id, "2024-01-04", "BUY", "1", "10");
    await setLink(inBatch.id, { status: MarketLinkStatus.UNRESOLVED });
    expect(await loadListingSummary(prisma, context.vault, { batchId: batch.id })).toEqual({ scope: "BATCH", total: 1, matched: 0, attention: 1, pending: 0, suggestible: [] });
    expect(await loadListingSummary(prisma, context.vault)).toMatchObject({ scope: "LEDGER", total: 2, attention: 1, pending: 1 });
  });
});
