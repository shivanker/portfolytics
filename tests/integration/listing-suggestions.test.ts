/**
 * Model-suggested listings against Postgres (docs/PLAN.md WP29 "Tests"): the shared cache (one
 * answer per instrument for every user, asked again when a catalogue fact or the day says so),
 * the platform-wide daily cap, the audit row, what the model request carries (none of the user's
 * canaries, no catalogue id), the suggest route, and resolution's second pass (a passing
 * suggestion is published only over a link that is not usable).
 *
 * No request leaves the process: the source tests inject a fake provider, and the privacy and
 * route tests run the real Anthropic provider over a recording `fetch` that answers in the
 * Messages API's documented shape (every other host gets a 404). All values are synthetic.
 */
import { gunzipSync } from "node:zlib";
import { MarketDataFetchOutcome, MarketLinkStatus, PrismaClient, TransactionSource, TransactionType } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eachDay } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import { env } from "@/lib/env";
import { loadUserInstrumentFacts } from "@/lib/ledger/instrument-facts";
import { instrumentToken } from "@/lib/ledger/instrument-token";
import { timeBudget } from "@/lib/market-data/budget";
import { ANTHROPIC_MESSAGES_URL, createAnthropicSuggestionProvider, SUGGESTION_PROMPT_VERSION, type ListingSuggestionProvider, type ListingSuggestionResult } from "@/lib/market-data/providers/anthropic";
import type { DailyBarsResult, MarketDataProviders, RawExchange } from "@/lib/market-data/providers/types";
import { createSuggestionSource, suggestionFactsOf, suggestionRequestDigest } from "@/lib/market-data/suggestions";
import type { VaultContext } from "@/lib/vault/context";
import type { SuggestListingsResponse } from "@/lib/listings/types";
import * as resolution from "@/lib/market-data/resolution";
import { seedAccount, seedTransaction } from "./helpers/ledger-seed";
import { resetReferenceData } from "./helpers/reference-data";
import { createVaultUser } from "./helpers/vault-user";

const H = vi.hoisted(() => ({ vault: null as VaultContext | null }));
vi.mock("@/lib/security/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/security/auth")>()),
  requireApiVault: async () => {
    if (!H.vault) throw Object.assign(new Error("Not signed in"), { status: 401 });
    return H.vault;
  }
}));

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl || new URL(testDatabaseUrl).pathname.replace(/^\//, "") !== "portfolytics_test") {
  throw new Error("TEST_DATABASE_URL must point to the portfolytics_test database");
}
const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

/** Tests of resolution's second pass need package B's `resolveInstrumentLinks`; they skip while the stub stands in. */
const B_LANDED = !("WP29_STUB" in resolution);

const ISIN = "IE00B4L5Y983"; // check digit agrees; the instrument is invented
const TRADE_DAY = "2024-01-03";
const NOW = new Date("2024-02-01T12:00:00Z");

let sequence = 0;
async function makeInstrument(overrides: Partial<{ name: string; symbol: string | null; isin: string | null; currency: string; exchange: string | null; assetType: string | null }> = {}) {
  sequence += 1;
  const instrument = await prisma.instrument.create({
    data: { name: `Synthetic Equity ${sequence}`, symbol: `SYNX${sequence}`, isin: null, currency: "USD", exchange: "XNAS", assetType: "stock", ...overrides }
  });
  return instrument;
}

async function makeHolder(email: string, instrumentId: string, opts: { accountName?: string; price?: string; amount?: string } = {}) {
  const { user, vault } = await createVaultUser(prisma, { email });
  const account = await seedAccount(prisma, vault, { institutionSlug: "ibkr", name: opts.accountName ?? "Synthetic account", currency: "USD", durableKey: `acct-${email}` });
  await seedTransaction(prisma, vault, {
    accountId: account.id,
    instrumentId,
    source: TransactionSource.MANUAL,
    type: TransactionType.BUY,
    tradeDate: new Date(`${TRADE_DAY}T15:00:00Z`),
    currency: "USD",
    quantity: "10",
    price: opts.price ?? "40",
    amount: opts.amount ?? "-400",
    dedupKey: `buy-${email}`
  });
  return { user, vault, account };
}

function okResult(listings: Array<{ symbol: string; confidence?: "high" | "medium" | "low" }>): ListingSuggestionResult {
  return {
    kind: "ok",
    listings: listings.map((listing) => ({ symbol: listing.symbol, exchange: null, quoteCurrency: "USD", confidence: listing.confidence ?? "high" })),
    dropped: 0,
    raw: JSON.stringify({ id: "msg_01Synthetic", stop_reason: "end_turn" }),
    model: "claude-haiku-5-5",
    usage: { input: 300, output: 40 }
  };
}

function fakeProvider(answer: () => ListingSuggestionResult) {
  const calls: unknown[] = [];
  const provider: ListingSuggestionProvider = {
    async suggest(facts) {
      calls.push(facts);
      return answer();
    }
  };
  return { provider, calls };
}

// ---- The Messages API, answered in its documented shape --------------------------------------

type Outbound = { url: string; headers: string; body: string };
const outbound: Outbound[] = [];
let modelAnswer: () => Response = () => messagesResponse({ listings: [] });

function messagesResponse(answer: unknown, extra: Record<string, unknown> = {}): Response {
  const body = {
    id: "msg_01SyntheticRecorder",
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    content: [{ type: "thinking", thinking: "", signature: "c3ludGhldGlj" }, { type: "text", text: JSON.stringify(answer) }],
    stop_reason: "end_turn",
    stop_sequence: null,
    stop_details: null,
    usage: { input_tokens: 350, output_tokens: 61 },
    ...extra
  };
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", "request-id": "req_01SyntheticRecorder" } });
}

async function recordingFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  outbound.push({ url: request.url, headers: JSON.stringify([...request.headers]), body: await request.text() });
  if (request.url === ANTHROPIC_MESSAGES_URL) return modelAnswer();
  return new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
}
const modelRequests = () => outbound.filter((request) => request.url === ANTHROPIC_MESSAGES_URL);

// ---- Setup ------------------------------------------------------------------------------------

const savedEnv = { ...env };
function enableSuggestions(options: { withKey?: boolean } = {}) {
  const key = options.withKey === false ? undefined : "sk-ant-synthetic-test-key-0001";
  Object.assign(env, { MARKET_DATA_ENABLED: true, MARKET_DATA_ALLOW_NETWORK_IN_TESTS: true, MARKET_DATA_MIN_INTERVAL_MS: 0, ANTHROPIC_API_KEY: key, LISTING_SUGGESTIONS_DAILY_LIMIT: 500 });
}

async function reset() {
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
  await resetReferenceData(prisma);
  await prisma.institution.upsert({ where: { slug: "ibkr" }, update: {}, create: { slug: "ibkr", name: "Interactive Brokers", country: "US" } });
}

beforeAll(reset);
beforeEach(async () => {
  outbound.length = 0;
  modelAnswer = () => messagesResponse({ listings: [] });
  H.vault = null;
  await prisma.marketDataFetch.deleteMany();
});
afterEach(() => {
  Object.assign(env, savedEnv);
  vi.unstubAllGlobals();
});
afterAll(async () => {
  await reset();
  await prisma.$disconnect();
});

// ---- The source -------------------------------------------------------------------------------

describe("the suggestion source", () => {
  it("asks the model once per instrument and answers later requests from the shared cache", async () => {
    const instrument = await makeInstrument({ isin: ISIN });
    const { provider, calls } = fakeProvider(() => okResult([{ symbol: "SYNX.DE" }, { symbol: "SYNX.F", confidence: "low" }]));
    const source = createSuggestionSource({ prisma, provider, now: () => NOW });

    const first = await source.suggest(instrument.id, undefined);
    expect(first).toEqual({
      kind: "suggested",
      cached: false,
      listings: [
        { symbol: "SYNX.DE", exchange: null, quoteCurrency: "USD", confidence: "high" },
        { symbol: "SYNX.F", exchange: null, quoteCurrency: "USD", confidence: "low" }
      ]
    });
    // A second source (another request, another user) reads the same row.
    const again = await createSuggestionSource({ prisma, provider, now: () => new Date("2024-02-20T08:00:00Z") }).suggest(instrument.id, undefined);
    expect(again).toMatchObject({ kind: "suggested", cached: true });
    expect(calls).toHaveLength(1);

    const row = await prisma.listingSuggestion.findUniqueOrThrow({ where: { instrumentId: instrument.id } });
    expect(row).toMatchObject({ outcome: "SUGGESTED", model: "claude-haiku-5-5", askedOn: new Date("2024-02-01T00:00:00Z") });
    expect(row.requestDigest).toBe(suggestionRequestDigest(await suggestionFactsOf(prisma, instrument.id), SUGGESTION_PROMPT_VERSION));
    expect(row.suggestions).toEqual([
      { symbol: "SYNX.DE", exchange: null, quoteCurrency: "USD", confidence: "high" },
      { symbol: "SYNX.F", exchange: null, quoteCurrency: "USD", confidence: "low" }
    ]);
    expect(row.fetchId).not.toBeNull();
  });

  it("asks again when a catalogue fact changes, and replaces the row", async () => {
    const instrument = await makeInstrument();
    let answer = okResult([{ symbol: "SYNX.DE" }]);
    const { provider, calls } = fakeProvider(() => answer);
    const source = createSuggestionSource({ prisma, provider, now: () => NOW });
    await source.suggest(instrument.id, undefined);
    const before = await prisma.listingSuggestion.findUniqueOrThrow({ where: { instrumentId: instrument.id } });

    // An importer attaches the ISIN, and a broker's alias names the instrument.
    await prisma.instrument.update({ where: { id: instrument.id }, data: { isin: ISIN } });
    await prisma.instrumentAlias.create({ data: { instrumentId: instrument.id, source: "ibkr", aliasType: "symbol", aliasValue: `SYNX${sequence}` } });
    answer = okResult([]);
    expect(await source.suggest(instrument.id, undefined)).toEqual({ kind: "none", cached: false });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ isin: ISIN, brokers: ["Interactive Brokers"] });
    const after = await prisma.listingSuggestion.findUniqueOrThrow({ where: { instrumentId: instrument.id } });
    expect(after.requestDigest).not.toBe(before.requestDigest);
    expect(after).toMatchObject({ outcome: "NONE", suggestions: [] });
    expect(await source.suggest(instrument.id, undefined)).toEqual({ kind: "none", cached: true });
    expect(calls).toHaveLength(2);
  });

  it("keeps an answer 30 days and a failure one day, and caches no rate limit", async () => {
    const instrument = await makeInstrument();
    let answer: ListingSuggestionResult = { kind: "refused", errorType: "refusal", raw: JSON.stringify({ stop_reason: "refusal" }) };
    const { provider, calls } = fakeProvider(() => answer);
    const at = (iso: string) => createSuggestionSource({ prisma, provider, now: () => new Date(iso) });

    expect(await at("2024-02-01T10:00:00Z").suggest(instrument.id, undefined)).toEqual({ kind: "none", cached: false });
    expect(await at("2024-03-01T23:00:00Z").suggest(instrument.id, undefined)).toEqual({ kind: "none", cached: true });
    expect(calls).toHaveLength(1);

    answer = { kind: "failed", errorType: "overloaded_error", raw: null };
    expect(await at("2024-03-02T10:00:00Z").suggest(instrument.id, undefined)).toEqual({ kind: "unavailable", reason: "error" });
    expect(await at("2024-03-02T22:00:00Z").suggest(instrument.id, undefined)).toEqual({ kind: "unavailable", reason: "error" });
    expect(calls).toHaveLength(2);

    answer = { kind: "rate_limited", errorType: "rate_limit_error", raw: null };
    expect(await at("2024-03-03T10:00:00Z").suggest(instrument.id, undefined)).toEqual({ kind: "unavailable", reason: "rate_limited" });
    expect(await prisma.listingSuggestion.findUniqueOrThrow({ where: { instrumentId: instrument.id } })).toMatchObject({ outcome: "FAILED", askedOn: new Date("2024-03-02T00:00:00Z") });
    answer = okResult([{ symbol: "SYNX.DE" }]);
    expect(await at("2024-03-03T10:05:00Z").suggest(instrument.id, undefined)).toMatchObject({ kind: "suggested", cached: false });
    expect(calls).toHaveLength(4);
  });

  it("stops at the daily cap, counted from the audit per UTC day", async () => {
    const [a, b, c] = [await makeInstrument(), await makeInstrument(), await makeInstrument()];
    const { provider, calls } = fakeProvider(() => okResult([{ symbol: "SYNX.DE" }]));
    // A request made yesterday does not count.
    await prisma.marketDataFetch.create({
      data: { provider: "anthropic", requestKey: "suggest -", url: ANTHROPIC_MESSAGES_URL, outcome: MarketDataFetchOutcome.OK, startedAt: new Date("2024-01-31T23:59:00Z"), durationMs: 1 }
    });
    const source = createSuggestionSource({ prisma, provider, now: () => NOW, dailyLimit: 2 });
    await source.suggest(a.id, undefined);
    await source.suggest(b.id, undefined);
    expect(await source.suggest(c.id, undefined)).toEqual({ kind: "unavailable", reason: "daily_limit" });
    expect(calls).toHaveLength(2);
    // A cached answer is still served at the cap.
    expect(await source.suggest(a.id, undefined)).toMatchObject({ kind: "suggested", cached: true });
    // The next UTC day starts a new count.
    expect(await createSuggestionSource({ prisma, provider, now: () => new Date("2024-02-02T00:01:00Z"), dailyLimit: 2 }).suggest(c.id, undefined)).toMatchObject({ kind: "suggested" });
    expect(await createSuggestionSource({ prisma, provider, now: () => NOW, dailyLimit: 0 }).suggest((await makeInstrument()).id, undefined)).toEqual({ kind: "unavailable", reason: "daily_limit" });
  });

  it("reserves its place under the cap before it calls the model, so concurrent requests one below the limit make exactly one call", async () => {
    const instruments = [];
    for (let index = 0; index < 5; index += 1) instruments.push(await makeInstrument());
    // One request already made today; the limit is two.
    await prisma.marketDataFetch.create({
      data: { provider: "anthropic", requestKey: "suggest -", url: ANTHROPIC_MESSAGES_URL, outcome: MarketDataFetchOutcome.OK, startedAt: new Date("2024-02-01T01:00:00Z"), durationMs: 1 }
    });
    const calls: unknown[] = [];
    const provider: ListingSuggestionProvider = {
      async suggest(facts) {
        calls.push(facts);
        // Slow enough that every request has counted before any answer comes back.
        await new Promise((resolve) => setTimeout(resolve, 200));
        return okResult([{ symbol: "SYNX.DE" }]);
      }
    };
    const answers = await Promise.all(instruments.map((instrument) => createSuggestionSource({ prisma, provider, now: () => NOW, dailyLimit: 2 }).suggest(instrument.id, undefined)));
    expect(calls).toHaveLength(1);
    expect(answers.filter((answer) => answer.kind === "suggested")).toHaveLength(1);
    expect(answers.filter((answer) => answer.kind === "unavailable" && answer.reason === "daily_limit")).toHaveLength(4);
    // The reservation became the request's audit row: two rows today, the new one with its answer.
    const rows = await prisma.marketDataFetch.findMany({ where: { provider: "anthropic" }, orderBy: { startedAt: "asc" } });
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ outcome: "OK", httpStatus: 200, errorMessage: null });
    expect(rows[1].report).not.toHaveProperty("pending");
  });

  it("keeps a reservation counted when its request never records an answer", async () => {
    const [first, second] = [await makeInstrument(), await makeInstrument()];
    const crashing: ListingSuggestionProvider = {
      async suggest() {
        throw new Error("the process stopped mid-request");
      }
    };
    await expect(createSuggestionSource({ prisma, provider: crashing, now: () => NOW, dailyLimit: 1 }).suggest(first.id, undefined)).rejects.toThrow("mid-request");
    const [reserved] = await prisma.marketDataFetch.findMany({ where: { provider: "anthropic" } });
    expect(reserved).toMatchObject({ requestKey: `suggest ${first.symbol}`, outcome: "NETWORK_ERROR", httpStatus: null, errorMessage: "pending", responseGzip: null });
    expect(reserved.report).toMatchObject({ purpose: "listing-suggestion", pending: true });
    // The cap counts it: the next request at a limit of one is refused without a call.
    const { provider, calls } = fakeProvider(() => okResult([{ symbol: "SYNX.DE" }]));
    expect(await createSuggestionSource({ prisma, provider, now: () => NOW, dailyLimit: 1 }).suggest(second.id, undefined)).toEqual({ kind: "unavailable", reason: "daily_limit" });
    expect(calls).toHaveLength(0);
    expect(await prisma.listingSuggestion.count({ where: { instrumentId: { in: [first.id, second.id] } } })).toBe(0);
  });

  it("starts a model request only with 25 s left on the budget", async () => {
    const instrument = await makeInstrument();
    const { provider, calls } = fakeProvider(() => okResult([{ symbol: "SYNX.DE" }]));
    const source = createSuggestionSource({ prisma, provider, now: () => NOW });
    let clock = 0;
    const budget = timeBudget(45_000, { reserveMs: 4_000, now: () => clock });
    clock = 21_000;
    expect(await source.suggest(instrument.id, budget)).toEqual({ kind: "unavailable", reason: "no_time" });
    expect(calls).toHaveLength(0);
    clock = 20_000;
    expect(await source.suggest(instrument.id, budget)).toMatchObject({ kind: "suggested", cached: false });
    clock = 44_000;
    expect(await source.suggest(instrument.id, budget)).toMatchObject({ kind: "suggested", cached: true });
  });

  it("writes one audit row per model request: the response, the facts sent, and the failure's type only", async () => {
    const instrument = await makeInstrument({ isin: ISIN, name: "Synthetic Audit Equity" });
    const ok = okResult([{ symbol: "SYNX.DE" }]);
    const { provider } = fakeProvider(() => ({ ...ok, dropped: 2 }));
    await createSuggestionSource({ prisma, provider, now: () => NOW }).suggest(instrument.id, undefined);
    const [row] = await prisma.marketDataFetch.findMany({ where: { provider: "anthropic" } });
    expect(row).toMatchObject({ requestKey: `suggest ${ISIN}`, url: ANTHROPIC_MESSAGES_URL, outcome: "OK", httpStatus: 200, errorMessage: null, marketSymbolId: null });
    expect(gunzipSync(row.responseGzip!).toString("utf8")).toBe(ok.raw);
    expect(row.report).toEqual({
      purpose: "listing-suggestion",
      model: "claude-haiku-5-5",
      promptVersion: SUGGESTION_PROMPT_VERSION,
      request: { name: "Synthetic Audit Equity", ticker: instrument.symbol, isin: ISIN, currency: "USD", exchange: "XNAS", assetType: "stock", brokers: [] },
      symbols: ["SYNX.DE"],
      dropped: 2,
      usage: { input: 300, output: 40 }
    });
    const suggestion = await prisma.listingSuggestion.findUniqueOrThrow({ where: { instrumentId: instrument.id } });
    expect(suggestion.fetchId).toBe(row.id);

    const failing = await makeInstrument();
    const failed = fakeProvider(() => ({ kind: "failed", errorType: "timeout", raw: null }));
    await createSuggestionSource({ prisma, provider: failed.provider, now: () => NOW }).suggest(failing.id, undefined);
    const failure = await prisma.marketDataFetch.findFirstOrThrow({ where: { provider: "anthropic", requestKey: `suggest ${failing.symbol}` } });
    expect(failure).toMatchObject({ outcome: "NETWORK_ERROR", httpStatus: null, errorMessage: "timeout", responseGzip: null });
  });
});

// ---- Privacy ----------------------------------------------------------------------------------

describe("the model request", () => {
  it("carries the instrument's catalogue facts and nothing of the user's: no account, amount, date, email, or id", async () => {
    const canary = {
      email: "canary-7q2x@example.test",
      accountName: "Canary Account Name 7Q2X",
      amount: "-4013.37",
      price: "401.337"
    };
    const instrument = await makeInstrument({ isin: ISIN, name: "Synthetic Privacy Equity" });
    await prisma.instrumentAlias.create({ data: { instrumentId: instrument.id, source: "ibkr", aliasType: "symbol", aliasValue: instrument.symbol! } });
    const { user, account } = await makeHolder(canary.email, instrument.id, { accountName: canary.accountName, amount: canary.amount, price: canary.price });
    modelAnswer = () => messagesResponse({ listings: [{ yahooSymbol: "SYNX.DE", exchange: "XETRA", quoteCurrency: "EUR", confidence: "medium" }] });
    const provider = createAnthropicSuggestionProvider({ ANTHROPIC_API_KEY: "sk-ant-synthetic-test-key-0002" }, { fetch: recordingFetch as typeof fetch });

    const answer = await createSuggestionSource({ prisma, provider, now: () => NOW }).suggest(instrument.id, undefined);
    expect(answer).toMatchObject({ kind: "suggested", listings: [{ symbol: "SYNX.DE", exchange: "XETRA", quoteCurrency: "EUR", confidence: "medium" }] });
    expect(outbound).toHaveLength(1);
    const sent = JSON.stringify(outbound);
    for (const value of [...Object.values(canary), canary.amount.replace("-", ""), TRADE_DAY, "2024", user.id, account.id, instrument.id]) {
      expect(sent.includes(value), value).toBe(false);
    }
    const body = JSON.parse(outbound[0].body) as { messages: Array<{ content: string }> };
    expect(body.messages[0].content).toContain('"name":"Synthetic Privacy Equity"');
    expect(body.messages[0].content).toContain('"brokers":["Interactive Brokers"]');
    // The audit row and the cache row hold no canary either.
    const stored = JSON.stringify([await prisma.marketDataFetch.findMany(), await prisma.listingSuggestion.findMany()], (_, v) => (v instanceof Uint8Array ? gunzipSync(v).toString("utf8") : v));
    for (const value of [...Object.values(canary), user.id, account.id]) expect(stored.includes(value), value).toBe(false);
  });
});

// ---- The route --------------------------------------------------------------------------------

async function postSuggest(vault: VaultContext | null, body: unknown, headers: Record<string, string> = { "content-type": "application/json" }) {
  H.vault = vault;
  const { POST } = await import("@/app/api/listings/suggest/route");
  const response = await POST(new Request("https://portfolytics.example.test/api/listings/suggest", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) }));
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

describe("POST /api/listings/suggest", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(recordingFetch));
  });

  it("answers 503 SUGGESTIONS_DISABLED and sends nothing without a key", async () => {
    enableSuggestions({ withKey: false });
    const instrument = await makeInstrument();
    const { vault } = await makeHolder("disabled@example.test", instrument.id);
    const { status, json } = await postSuggest(vault, { instrumentToken: instrumentToken(vault, instrument.id) });
    expect(status).toBe(503);
    expect(json).toMatchObject({ code: "SUGGESTIONS_DISABLED" });
    expect(outbound).toEqual([]);
  });

  it("refuses a malformed body and a token that names nothing of the user's", async () => {
    enableSuggestions();
    const instrument = await makeInstrument();
    const { vault } = await makeHolder("owner@example.test", instrument.id);
    const { vault: other } = await makeHolder("other@example.test", (await makeInstrument()).id);
    expect(await postSuggest(vault, "{", { "content-type": "application/json" })).toMatchObject({ status: 400, json: { code: "INVALID_REQUEST" } });
    expect(await postSuggest(vault, { instrumentToken: instrumentToken(vault, instrument.id), extra: 1 })).toMatchObject({ status: 400, json: { code: "INVALID_REQUEST" } });
    expect(await postSuggest(vault, { instrumentToken: instrumentToken(vault, instrument.id) }, { "content-type": "text/plain" })).toMatchObject({ status: 415, json: { code: "INVALID_REQUEST" } });
    expect(await postSuggest(other, { instrumentToken: instrumentToken(other, instrument.id) })).toMatchObject({ status: 404, json: { code: "INSTRUMENT_NOT_FOUND" } });
    expect(await postSuggest(other, { instrumentToken: instrumentToken(vault, instrument.id) })).toMatchObject({ status: 404, json: { code: "INSTRUMENT_NOT_FOUND" } });
    expect(await postSuggest(null, { instrumentToken: instrumentToken(vault, instrument.id) })).toMatchObject({ status: 401 });
    expect(modelRequests()).toEqual([]);
  });

  it("offers suggestions for a usable link without publishing, and a second user is answered from the cache", async () => {
    enableSuggestions();
    const instrument = await makeInstrument({ isin: ISIN });
    const listing = await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: "SYNX.L", quoteCurrency: "USD" } });
    await prisma.instrumentMarketLink.create({ data: { instrumentId: instrument.id, marketSymbolId: listing.id, status: MarketLinkStatus.MANUAL, method: "manual", neededFrom: new Date("2024-01-01T00:00:00Z"), candidates: [], checkedAt: new Date("2024-02-01T00:00:00Z") } });
    const { vault } = await makeHolder("usable-a@example.test", instrument.id);
    const { vault: second } = await makeHolder("usable-b@example.test", instrument.id);
    modelAnswer = () => messagesResponse({ listings: [{ yahooSymbol: "SYNX.L", exchange: null, quoteCurrency: "USD", confidence: "high" }, { yahooSymbol: "SYNX.DE", exchange: "XETRA", quoteCurrency: "EUR", confidence: "medium" }] });

    const first = await postSuggest(vault, { instrumentToken: instrumentToken(vault, instrument.id) });
    expect(first.status).toBe(200);
    const body = first.json as unknown as SuggestListingsResponse;
    expect(body).toMatchObject({ answer: "SUGGESTED", unavailableReason: null, published: false });
    expect(body.row.instrumentToken).toBe(instrumentToken(vault, instrument.id));
    // The listing already used is not offered again; the other comes as a model suggestion.
    expect(body.alternatives.map(({ symbol, origin, foundBy, confidence }) => ({ symbol, origin, foundBy, confidence }))).toEqual([
      { symbol: "SYNX.DE", origin: "SUGGESTION", foundBy: "model suggestion", confidence: "medium" }
    ]);
    expect(await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id } })).toMatchObject({ status: "MANUAL", marketSymbolId: listing.id });

    const again = await postSuggest(second, { instrumentToken: instrumentToken(second, instrument.id) });
    expect(again.json).toMatchObject({ answer: "SUGGESTED", published: false });
    expect(modelRequests()).toHaveLength(1);
    expect(modelRequests()[0].body).not.toContain(instrument.id);
  });

  it("runs resolution's second pass for an instrument without a usable link", async () => {
    enableSuggestions();
    const instrument = await makeInstrument({ isin: ISIN });
    const { vault } = await makeHolder("unresolved@example.test", instrument.id);
    modelAnswer = () => messagesResponse({ listings: [{ yahooSymbol: "SYNX.DE", exchange: null, quoteCurrency: "USD", confidence: "low" }] });
    const { status, json } = await postSuggest(vault, { instrumentToken: instrumentToken(vault, instrument.id) });
    expect(status).toBe(200);
    // Every price request answers 404 here, so nothing passes and nothing is published. The user
    // has no valuation yet, which the answer says as it would after a publication.
    expect(json).toMatchObject({ answer: "SUGGESTED", published: false, valuationStale: true, alternatives: [{ symbol: "SYNX.DE", origin: "SUGGESTION", foundBy: "model suggestion", confidence: "low" }] });
    expect(modelRequests()).toHaveLength(1);
    const link = await prisma.instrumentMarketLink.findUnique({ where: { instrumentId: instrument.id } });
    expect(link?.method).not.toBe("model_suggestion");
  });

  it("answers UNAVAILABLE daily_limit at the cap, with no model request", async () => {
    enableSuggestions();
    Object.assign(env, { LISTING_SUGGESTIONS_DAILY_LIMIT: 0 });
    const instrument = await makeInstrument();
    const listing = await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: `SYNX${sequence}.L`, quoteCurrency: "USD" } });
    await prisma.instrumentMarketLink.create({ data: { instrumentId: instrument.id, marketSymbolId: listing.id, status: MarketLinkStatus.MANUAL, method: "manual", neededFrom: new Date("2024-01-01T00:00:00Z"), candidates: [], checkedAt: new Date("2024-02-01T00:00:00Z") } });
    const { vault } = await makeHolder("cap@example.test", instrument.id);
    const { status, json } = await postSuggest(vault, { instrumentToken: instrumentToken(vault, instrument.id) });
    expect(status).toBe(200);
    expect(json).toMatchObject({ answer: "UNAVAILABLE", unavailableReason: "daily_limit", published: false, alternatives: [] });
    expect(modelRequests()).toEqual([]);
  });
});

// ---- Resolution's second pass (package B's resolveInstrumentLinks) ------------------------------

function raw(status: number, body: string): RawExchange {
  return { url: "https://prices.example.invalid/", status, body, startedAt: new Date(), durationMs: 1, attempts: 1 };
}

function weekdays(from: LocalDate, to: LocalDate): LocalDate[] {
  return [...eachDay(from, to)].filter((day) => ![0, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay()));
}

/** Prices for the listed symbols only (every other symbol is not found); no identifier listings. */
function fakeMarketData(series: Record<string, { currency: string; close: string }>): MarketDataProviders {
  return {
    prices: {
      id: "yahoo",
      async fetchDaily(symbol, range): Promise<DailyBarsResult> {
        const entry = series[symbol];
        if (!entry) return { kind: "not_found", raw: raw(404, "{}") };
        const bars = weekdays(range.from, range.to).filter((d) => d <= "2024-01-31").map((date) => ({ date, adjustedClose: entry.close }));
        return { kind: "ok", symbol, meta: { currencyRaw: entry.currency, exchangeName: "FAKE", exchangeTimezone: "UTC", instrumentType: "EQUITY", firstTradeDate: null, regularSessionEnd: null }, bars, splits: [], raw: raw(200, "{}") };
      }
    },
    fx: { id: "frankfurter", async fetchRange() { return { kind: "ok", base: "EUR", rates: [], raw: raw(200, "{}"), missingQuotes: [] }; } },
    ids: { id: "openfigi", async map(jobs) { return { results: jobs.map(() => []), raw: [raw(200, "[]")] }; } }
  };
}

describe.skipIf(!B_LANDED)("resolution's second pass", () => {
  const providers = fakeMarketData({ "SYNP.DE": { currency: "USD", close: "40" }, "SYNF.DE": { currency: "USD", close: "80" }, "SYNU.L": { currency: "USD", close: "40" } });

  async function resolveWith(vault: VaultContext, instrumentId: string, symbols: string[]) {
    const { provider, calls } = fakeProvider(() => okResult(symbols.map((symbol) => ({ symbol }))));
    const facts = await loadUserInstrumentFacts(prisma, vault);
    const report = await resolution.resolveInstrumentLinks({ prisma, providers, now: NOW, instrumentIds: [instrumentId], facts, suggest: createSuggestionSource({ prisma, provider, now: () => NOW }) });
    return { report, calls, link: await prisma.instrumentMarketLink.findUnique({ where: { instrumentId }, include: { marketSymbol: true } }) };
  }

  it("publishes a suggestion that passes the user's check over an unresolved link, with method model_suggestion", async () => {
    const instrument = await makeInstrument({ symbol: "SYNP" });
    const { vault } = await makeHolder("publish@example.test", instrument.id);
    const { calls, link } = await resolveWith(vault, instrument.id, ["SYNP.DE"]);
    expect(calls).toHaveLength(1);
    expect(link).toMatchObject({ status: "RESOLVED", method: "model_suggestion", marketSymbol: { symbol: "SYNP.DE" } });
  });

  it("only offers a suggestion that fails the check", async () => {
    const instrument = await makeInstrument({ symbol: "SYNF" });
    const { vault } = await makeHolder("offer@example.test", instrument.id);
    const { report, link } = await resolveWith(vault, instrument.id, ["SYNF.DE"]);
    expect(link?.method).not.toBe("model_suggestion");
    expect(link?.status).not.toBe("RESOLVED");
    const evaluation = report.results[0].evaluations.find((item) => item.symbol === "SYNF.DE");
    expect(evaluation).toMatchObject({ method: "model_suggestion" });
    expect(evaluation?.priceCheck?.passed).toBe(false);
  });

  it.each([MarketLinkStatus.MANUAL, MarketLinkStatus.NO_MARKET_DATA, MarketLinkStatus.RESOLVED])("never publishes over a %s link", async (status) => {
    const instrument = await makeInstrument({ symbol: "SYNU" });
    const listing = status === MarketLinkStatus.NO_MARKET_DATA ? null : await prisma.marketSymbol.upsert({ where: { provider_symbol: { provider: "yahoo", symbol: "SYNU.L" } }, update: {}, create: { provider: "yahoo", symbol: "SYNU.L", quoteCurrency: "USD" } });
    await prisma.instrumentMarketLink.create({
      data: { instrumentId: instrument.id, marketSymbolId: listing?.id ?? null, status, method: status === MarketLinkStatus.RESOLVED ? "ledger_symbol" : "manual", neededFrom: new Date("2024-01-01T00:00:00Z"), priceCheckPassed: status === MarketLinkStatus.RESOLVED ? true : null, candidates: [], checkedAt: new Date("2024-02-01T00:00:00Z") }
    });
    const { vault } = await makeHolder(`never-${status}@example.test`, instrument.id);
    const { link } = await resolveWith(vault, instrument.id, ["SYNP.DE"]);
    expect(link?.method).not.toBe("model_suggestion");
    expect(link?.status).toBe(status);
  });

  // A usable link whose listing no identifier provider named this time: the model suggesting that
  // same listing, and its check failing, is no verdict on the link.
  it.each([
    ["the provider has no data for it", "SYNK", "SYNK.L"],
    ["its price check fails", "SYNF", "SYNF.DE"]
  ])("keeps a usable link when only a model's suggestion of its listing is rejected (%s)", async (_case, ticker, linked) => {
    const instrument = await makeInstrument({ symbol: ticker });
    const listing = await prisma.marketSymbol.upsert({ where: { provider_symbol: { provider: "yahoo", symbol: linked } }, update: {}, create: { provider: "yahoo", symbol: linked, quoteCurrency: "USD", providerCurrencyRaw: "USD" } });
    await prisma.instrumentMarketLink.create({
      data: { instrumentId: instrument.id, marketSymbolId: listing.id, status: MarketLinkStatus.RESOLVED, method: "openfigi_isin", neededFrom: new Date("2024-01-01T00:00:00Z"), priceCheckPassed: true, candidates: [], checkedAt: new Date("2024-01-20T00:00:00Z") }
    });
    const { vault } = await makeHolder(`kept-${ticker.toLowerCase()}@example.test`, instrument.id);
    const { report, calls, link } = await resolveWith(vault, instrument.id, [linked]);
    expect(calls).toHaveLength(1);
    // The model's listing was evaluated and rejected...
    expect(report.results[0].evaluations.find((item) => item.symbol === linked)).toMatchObject({ method: "model_suggestion" });
    expect(report.results[0].evaluations.find((item) => item.symbol === linked)?.priceCheck?.passed ?? false).toBe(false);
    // ...and the link stays for every holder.
    expect(report.results[0]).toMatchObject({ publication: "kept", status: MarketLinkStatus.RESOLVED, symbol: linked });
    expect(link).toMatchObject({ status: MarketLinkStatus.RESOLVED, marketSymbolId: listing.id, method: "openfigi_isin" });
  });

  it("still lets an identifier provider's rejection of the linked listing replace the link", async () => {
    const instrument = await makeInstrument({ symbol: "SYNM" });
    const listing = await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: "SYNM", quoteCurrency: "USD", providerCurrencyRaw: "USD" } });
    await prisma.instrumentMarketLink.create({
      data: { instrumentId: instrument.id, marketSymbolId: listing.id, status: MarketLinkStatus.RESOLVED, method: "ledger_symbol", neededFrom: new Date("2024-01-01T00:00:00Z"), priceCheckPassed: true, candidates: [], checkedAt: new Date("2024-01-20T00:00:00Z") }
    });
    const { vault } = await makeHolder("replaced@example.test", instrument.id);
    // The file's ticker (the linked listing) now has no data, and the model's guess fails too.
    const { report, link } = await resolveWith(vault, instrument.id, ["SYNF.DE"]);
    expect(report.results[0]).toMatchObject({ publication: "published", status: MarketLinkStatus.UNRESOLVED });
    expect(link).toMatchObject({ status: MarketLinkStatus.UNRESOLVED, marketSymbolId: null });
  });
});

// ---- A budget that runs out inside an instrument's first pass ---------------------------------

describe.skipIf(!B_LANDED)("a budget spent inside an instrument's identifier pass", () => {
  const SEARCHED = ["SYNB1.DE", "SYNB2.DE", "SYNB3.DE", "SYNB4.DE"];

  /** The search lists four listings; each price fetch moves the budget clock 10 s. */
  function searchedMarketData(series: Record<string, { currency: string; close: string }>) {
    const base = fakeMarketData(series);
    const clock = { elapsed: 0 };
    const fetched: string[] = [];
    const providers: MarketDataProviders = {
      ...base,
      prices: {
        id: "yahoo",
        async searchIsin() {
          return { kind: "ok", matches: SEARCHED.map((symbol) => ({ symbol, fund: false })), raw: raw(200, "{}") };
        },
        async fetchDaily(symbol, range) {
          fetched.push(symbol);
          clock.elapsed += 10_000;
          return base.prices.fetchDaily(symbol, range);
        }
      }
    };
    // 30 s with a 4 s reserve: fetches start at 0, 10, and 20 s; the fourth would start at 30 s.
    const budget = () => timeBudget(30_000, { reserveMs: 4_000, now: () => clock.elapsed });
    return { providers, fetched, clock, budget };
  }

  async function setup(email: string) {
    const instrument = await makeInstrument({ isin: ISIN, symbol: `SYNB${sequence + 1}` });
    const { vault } = await makeHolder(email, instrument.id);
    return { instrument, vault, facts: await loadUserInstrumentFacts(prisma, vault) };
  }

  it("records the run's first instrument as an incomplete comparison, asks no model, and finishes it the next day", async () => {
    const { instrument, vault, facts } = await setup("cut-unlinked@example.test");
    const { providers, fetched, budget } = searchedMarketData({ "SYNP.DE": { currency: "USD", close: "40" } });
    const { provider, calls } = fakeProvider(() => okResult([{ symbol: "SYNP.DE" }]));
    const suggest = createSuggestionSource({ prisma, provider, now: () => NOW });

    // It had the whole budget, so a second run of the same length would stop at the same place:
    // what was tried is recorded and the retry is tomorrow, and later runs today move on.
    const report = await resolution.resolveInstrumentLinks({ prisma, providers, now: NOW, instrumentIds: [instrument.id], facts, suggest, budget: budget() });
    expect(fetched).toEqual(SEARCHED.slice(0, 3));
    expect(report).toMatchObject({ budgetExhausted: true, deferred: 0, published: 1 });
    expect(report.results[0]).toMatchObject({ publication: "published", status: MarketLinkStatus.UNRESOLVED });
    expect(calls).toHaveLength(0);
    expect(await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id } })).toMatchObject({
      status: MarketLinkStatus.UNRESOLVED,
      marketSymbolId: null,
      nextAttemptAt: resolution.retryDay(NOW, 1)
    });
    const { pendingInstruments } = await import("@/lib/market-data/jobs");
    expect(await pendingInstruments(prisma, facts, NOW)).toBe(0);

    // The next day it is due again; a run with time compares every candidate, asks the model, and records the outcome.
    const tomorrow = new Date(resolution.retryDay(NOW, 1).getTime() + 3_600_000);
    const tomorrowFacts = await loadUserInstrumentFacts(prisma, vault);
    expect(await pendingInstruments(prisma, tomorrowFacts, tomorrow)).toBe(1);
    fetched.length = 0;
    const later = createSuggestionSource({ prisma, provider, now: () => tomorrow });
    const next = await resolution.resolveInstrumentLinks({ prisma, providers, now: tomorrow, facts: tomorrowFacts, suggest: later });
    expect(fetched).toEqual([...SEARCHED, "SYNP.DE"]);
    expect(next.results[0]).toMatchObject({ publication: "published", status: MarketLinkStatus.RESOLVED, symbol: "SYNP.DE" });
  });

  it("records a first instrument whose link was not usable the same way", async () => {
    const { instrument, vault } = await setup("cut-unresolved@example.test");
    const before = await prisma.instrumentMarketLink.create({
      data: { instrumentId: instrument.id, status: MarketLinkStatus.UNRESOLVED, neededFrom: new Date("2024-01-01T00:00:00Z"), candidates: [], checkedAt: new Date("2024-01-20T00:00:00Z"), nextAttemptAt: new Date("2024-01-27T00:00:00Z") }
    });
    const facts = await loadUserInstrumentFacts(prisma, vault);
    const { providers, budget } = searchedMarketData({});
    const report = await resolution.resolveInstrumentLinks({ prisma, providers, now: NOW, facts, budget: budget() });
    expect(report).toMatchObject({ budgetExhausted: true, deferred: 0, published: 1 });
    const after = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id } });
    expect(after).toMatchObject({ status: MarketLinkStatus.UNRESOLVED, nextAttemptAt: resolution.retryDay(NOW, 1) });
    expect(after.revision).toBeGreaterThan(before.revision);
  });

  it("leaves a later instrument that was cut short unwritten and due, so the next run starts with it", async () => {
    // The first instrument has no ISIN: one candidate, the file's own ticker, fetched at 0 s.
    const first = await makeInstrument({ isin: null });
    const { vault, account } = await makeHolder("cut-later@example.test", first.id);
    // The second has four searched listings and a link that is due but not usable, which sorts it second.
    const second = await makeInstrument({ isin: ISIN, symbol: `SYNB${sequence + 1}` });
    await seedTransaction(prisma, vault, {
      accountId: account.id,
      instrumentId: second.id,
      source: TransactionSource.MANUAL,
      type: TransactionType.BUY,
      tradeDate: new Date(`${TRADE_DAY}T15:00:00Z`),
      currency: "USD",
      quantity: "10",
      price: "40",
      amount: "-400",
      dedupKey: "buy-cut-later-second"
    });
    const before = await prisma.instrumentMarketLink.create({
      data: { instrumentId: second.id, status: MarketLinkStatus.UNRESOLVED, neededFrom: new Date("2024-01-01T00:00:00Z"), candidates: [], checkedAt: new Date("2024-01-20T00:00:00Z"), nextAttemptAt: new Date("2024-01-27T00:00:00Z") }
    });
    const facts = await loadUserInstrumentFacts(prisma, vault);
    const { providers, fetched, budget } = searchedMarketData({});

    const report = await resolution.resolveInstrumentLinks({ prisma, providers, now: NOW, facts, budget: budget() });
    // The first: its one fetch. The second: fetches at 10 and 20 s, and the third would start at 30 s.
    expect(fetched).toEqual([first.symbol, ...SEARCHED.slice(0, 2)]);
    expect(report).toMatchObject({ budgetExhausted: true, deferred: 1 });
    expect(report.results.map((result) => result.instrumentId)).toEqual([first.id]);
    expect(await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: second.id } })).toMatchObject({ revision: before.revision, nextAttemptAt: before.nextAttemptAt, status: MarketLinkStatus.UNRESOLVED });
    const { pendingInstruments } = await import("@/lib/market-data/jobs");
    expect(await pendingInstruments(prisma, await loadUserInstrumentFacts(prisma, vault), NOW)).toBe(1);

    // The next run of the same length starts with it; cut short again, it is recorded, and the run after has nothing due.
    fetched.length = 0;
    const again = await resolution.resolveInstrumentLinks({ prisma, providers, now: NOW, facts: await loadUserInstrumentFacts(prisma, vault), budget: budget() });
    expect(again.results.map((result) => result.instrumentId)).toEqual([second.id]);
    expect(fetched).toEqual(SEARCHED.slice(0, 3));
    expect(await pendingInstruments(prisma, await loadUserInstrumentFacts(prisma, vault), NOW)).toBe(0);
  });

  it("asks again by itself for a suggestion the run had no time to fetch, at no second model request", async () => {
    enableSuggestions();
    // No ISIN: the identifier pass is one fetch of the file's own ticker, which moves the clock to 10 s.
    const instrument = await makeInstrument({ isin: null });
    const { vault } = await makeHolder("cut-suggestion@example.test", instrument.id);
    const facts = await loadUserInstrumentFacts(prisma, vault);
    const { providers, fetched, clock } = searchedMarketData({});
    // The model answers in 25 s: with 15 s left and a 20 s reserve, its listing is not fetched.
    const { provider, calls } = fakeProvider(() => {
      clock.elapsed += 25_000;
      return okResult([{ symbol: "SYNP.DE" }]);
    });
    const suggest = createSuggestionSource({ prisma, provider, now: () => NOW });
    const budget = timeBudget(50_000, { reserveMs: 20_000, now: () => clock.elapsed });
    const report = await resolution.resolveInstrumentLinks({ prisma, providers, now: NOW, facts, suggest, budget });
    expect(calls).toHaveLength(1);
    expect(fetched).toEqual([instrument.symbol]);
    expect(report.results[0]).toMatchObject({ publication: "published", status: MarketLinkStatus.UNRESOLVED });
    expect(await prisma.listingSuggestion.findUniqueOrThrow({ where: { instrumentId: instrument.id } })).toMatchObject({ outcome: "SUGGESTED" });

    // The answer is cached and fresh, yet its listing was never checked: the review still offers the row.
    const { loadInstrumentReview } = await import("@/lib/listings/review");
    const rowOf = async () => (await loadInstrumentReview(prisma, vault, { now: NOW })).rows.find((row) => row.instrumentToken === instrumentToken(vault, instrument.id))!;
    expect(await rowOf()).toMatchObject({ attention: true, reason: "NO_LISTING", suggestible: true });

    // The next request fetches it from the cached answer; once checked, the row is not offered again.
    fetched.length = 0;
    await resolution.resolveInstrumentLinks({ prisma, providers, now: NOW, instrumentIds: [instrument.id], facts: await loadUserInstrumentFacts(prisma, vault), suggest });
    expect(calls).toHaveLength(1);
    expect(fetched).toEqual([instrument.symbol, "SYNP.DE"]);
    expect(await rowOf()).toMatchObject({ attention: true, suggestible: false });
  });

  it("keeps a usable link and retries the next day, as after a provider failure", async () => {
    const { instrument, vault } = await setup("cut-usable@example.test");
    const listing = await prisma.marketSymbol.upsert({ where: { provider_symbol: { provider: "yahoo", symbol: "SYNB0.L" } }, update: {}, create: { provider: "yahoo", symbol: "SYNB0.L", quoteCurrency: "USD", providerCurrencyRaw: "USD" } });
    await prisma.instrumentMarketLink.create({
      data: { instrumentId: instrument.id, marketSymbolId: listing.id, status: MarketLinkStatus.RESOLVED, method: "openfigi_isin", neededFrom: new Date("2024-01-01T00:00:00Z"), priceCheckPassed: true, candidates: [], checkedAt: new Date("2024-01-20T00:00:00Z") }
    });
    // The facts carry the link revision the decision is made over: read them with the link in place.
    const facts = await loadUserInstrumentFacts(prisma, vault);
    const { providers, budget } = searchedMarketData({});
    const report = await resolution.resolveInstrumentLinks({ prisma, providers, now: NOW, instrumentIds: [instrument.id], facts, budget: budget() });
    expect(report.budgetExhausted).toBe(true);
    expect(report.results[0]).toMatchObject({ publication: "kept", symbol: "SYNB0.L" });
    expect(await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id } })).toMatchObject({
      status: MarketLinkStatus.RESOLVED,
      marketSymbolId: listing.id,
      nextAttemptAt: resolution.retryDay(NOW, 1)
    });
  });

  it("publishes a listing that passed before the budget ran out, and retries the next day", async () => {
    const { instrument, facts } = await setup("cut-passed@example.test");
    const { providers, fetched, budget } = searchedMarketData({ "SYNB2.DE": { currency: "USD", close: "40" } });
    const report = await resolution.resolveInstrumentLinks({ prisma, providers, now: NOW, facts, budget: budget() });
    expect(fetched).toEqual(SEARCHED.slice(0, 3));
    expect(report).toMatchObject({ budgetExhausted: true, published: 1 });
    expect(await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id }, include: { marketSymbol: true } })).toMatchObject({
      status: MarketLinkStatus.RESOLVED,
      marketSymbol: { symbol: "SYNB2.DE" },
      nextAttemptAt: resolution.retryDay(NOW, 1)
    });
  });
});
