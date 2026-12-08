/**
 * The log canary guardrail (docs/PRIVACY_MODEL.md "Guardrail tests"; "Rules for code" 2 to 5).
 * One synthetic user, whose data is full of unique canary values, is driven through every API
 * route and every page loader in `src/app`, signed out and signed in, including forced
 * failures. Everything written to stdout and stderr and every outbound request is captured,
 * and the test asserts that no canary and no key bytes appear anywhere.
 *
 * How the harness works (read this before adding a route or page):
 *
 * - **Production mode.** `NODE_ENV` is "production" before any module loads (`vi.hoisted`),
 *   so the logger writes only its redacted always-on lines, cookies get their production names,
 *   and Prisma's error log is the production one. `register()` from `src/instrumentation.ts`
 *   installs the console guard exactly as Next.js does at server start. Only scrypt's cost is
 *   lowered (`fast-kdf`), as in the auth suite.
 * - **Routes** are imported from their files and called directly with a `Request` and their
 *   `params`, as Next.js calls them. The session cookie travels both in the request's `Cookie`
 *   header and through the mocked `cookies()` of `next/headers`; `Set-Cookie` responses update
 *   the jar. Every API response must carry `Cache-Control: private, no-store`.
 * - **Page loaders** are called with `params` and `searchParams`, and the element tree they
 *   return is walked: every async (server) component in it is awaited and walked in turn, so
 *   all server-side data loading runs; synchronous components (client components) are not
 *   rendered, only their element props are walked. A Next.js redirect or not-found is an
 *   expected outcome. Any other error that escapes a page is passed to `console.error`, which
 *   is what Next.js does with it.
 * - **Outbound requests**: `fetch` is replaced by a recorder that answers like the market-data
 *   providers (market data is enabled for this test, so imports, the prepare route, the
 *   page-open refresh, the cron, and the admin link route make real provider calls); `http.request` and `https.request`
 *   are tripwires. Every URL, header, and body is kept.
 * - **Forced failures**: a malformed upload and malformed evidence; database calls that fail
 *   with Prisma errors whose messages and metadata embed canaries; a Decimal error carrying a
 *   canary; a decrypt failure (a ciphertext moved to another row) and an integrity failure (a
 *   tampered plaintext column), each across the pages and routes that read the ledger.
 * - **Coverage**: the list of routes (with their exported methods) and pages is derived from
 *   the `src/app` tree, and the test fails if one of them was not driven. To add a route or
 *   page, add a step to `run()` that calls it through `route(...)` or `page(...)`, and add it
 *   to `readers` if it reads the ledger, so the forced failures reach it too.
 * - `LOG_CANARY_REPORT=<file>` writes each step's outcome, the errors that escaped pages, and
 *   the outbound requests to that file, for debugging the harness.
 *
 * All values are synthetic.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { format } from "node:util";
import { gzipSync } from "node:zlib";
import { createElement, isValidElement, type ReactElement } from "react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isTestDatabase } from "./helpers/test-database";

const H = vi.hoisted(() => {
  const random = (bytes: number) => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
  const secrets = { auth: `auth-${random(32)}`, cron: `cron-${random(24)}`, model: `sk-ant-synthetic-${random(24)}` };
  const names = ["NODE_ENV", "APP_URL", "AUTH_SECRET", "CRON_SECRET", "SIGNUP_MODE", "MARKET_DATA_ENABLED", "MARKET_DATA_ALLOW_NETWORK_IN_TESTS", "MARKET_DATA_MIN_INTERVAL_MS", "YAHOO_CHART_BASE_URL", "FRANKFURTER_BASE_URL", "OPENFIGI_BASE_URL", "ANALYTICS_DEMO_DATA", "ANTHROPIC_API_KEY"];
  const savedEnv = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  Object.assign(process.env, {
    NODE_ENV: "production",
    APP_URL: "https://portfolytics.example.test",
    AUTH_SECRET: secrets.auth,
    CRON_SECRET: secrets.cron,
    SIGNUP_MODE: "open",
    MARKET_DATA_ENABLED: "true",
    MARKET_DATA_ALLOW_NETWORK_IN_TESTS: "true",
    MARKET_DATA_MIN_INTERVAL_MS: "0",
    YAHOO_CHART_BASE_URL: "https://yahoo.example.invalid",
    FRANKFURTER_BASE_URL: "https://frankfurter.example.invalid",
    OPENFIGI_BASE_URL: "https://openfigi.example.invalid",
    ANTHROPIC_API_KEY: secrets.model
  });
  delete process.env.ANALYTICS_DEMO_DATA;
  type Fault = { match: (model: string | undefined, operation: string) => boolean; error: () => unknown };
  type RawClient = { $queryRawUnsafe: (query: string, ...values: unknown[]) => Promise<unknown> };
  return {
    secrets,
    savedEnv,
    jar: new Map<string, string>(),
    faults: [] as Fault[],
    /** The application's own client without the fault hook, for real engine errors. */
    appClient: null as RawClient | null,
    async maybeFault(model: string | undefined, operation: string) {
      const index = this.faults.findIndex((fault) => fault.match(model, operation));
      if (index === -1) return;
      const [fault] = this.faults.splice(index, 1);
      // A fault is an error to throw, or a promise of a real failing query whose rejection propagates.
      throw await fault.error();
    }
  };
});

// The test transform compiles JSX for React's development runtime, which a production React
// build does not provide; map it onto the production runtime.
vi.mock("react/jsx-dev-runtime", async () => {
  const runtime = await import("react/jsx-runtime");
  return { Fragment: runtime.Fragment, jsxDEV: (type: never, props: never, key: never) => runtime.jsx(type, props, key) };
});
vi.mock("@/lib/vault/crypto", async (importOriginal) => (await import("@/lib/security/__tests__/fast-kdf")).fastKdfCryptoMock(importOriginal as never));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (H.jar.has(name) ? { name, value: H.jar.get(name)! } : undefined),
    getAll: () => [...H.jar].map(([name, value]) => ({ name, value })),
    has: (name: string) => H.jar.has(name)
  }),
  headers: async () => new Headers()
}));
// The application's own client (production logging), with a hook that can make the next
// matching database call fail.
vi.mock("@/lib/prisma", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/prisma")>();
  H.appClient = actual.prisma;
  const faulty = actual.prisma.$extends({
    query: {
      async $allOperations({ model, operation, args, query }) {
        await H.maybeFault(model, operation);
        return query(args);
      }
    }
  });
  return { prisma: faulty, unfaultedPrisma: actual.prisma };
});

import { Prisma, PrismaClient } from "@prisma/client";
import { NextRequest } from "next/server";
import { register } from "@/instrumentation";
import { Decimal } from "@/lib/decimal";
import { sessionCookieName } from "@/lib/security/config";
import { unlockWithPassword } from "@/lib/security/ceremony";
import { proxy } from "@/proxy";
import { deriveVaultKeys, type VaultKeys } from "@/lib/vault/crypto";
import { VaultContext } from "@/lib/vault/context";
import { instrumentIndex } from "@/lib/vault/indexes";
import { seedTransaction } from "./helpers/ledger-seed";

/** A context over the canary user's keys, to compute their instrument token as the server does. */
function canaryVault(keys: VaultKeys): VaultContext {
  return new VaultContext({ userId, role: "ADMIN", keys, debug: false });
}

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl || !isTestDatabase(new URL(testDatabaseUrl).pathname.replace(/^\//, ""))) {
  throw new Error("TEST_DATABASE_URL must point to the portfolytics_test database");
}
const db = new PrismaClient({ datasourceUrl: testDatabaseUrl });

const ORIGIN = "https://portfolytics.example.test";
const EMAIL = "log-canary-owner-e41f@example.test";
const PASSWORD = "canary passphrase 9b1c alpha";
const NEW_PASSWORD = "canary passphrase 9b1c bravo";
const RECOVERED_PASSWORD = "canary passphrase 9b1c charlie";

/** Private values that must never reach a log line or an outbound request. */
const CANARY = {
  accountName: "LogCanary Account 5c2e",
  durableKey: "logcanary-durable-71aa",
  filename: "logcanary-statement-0d93.csv",
  institution: "logcanary-broker-2f6b",
  description: "Market buy logcanary-desc-8e40",
  externalId: "logcanary-ext-3b17",
  note: "logcanary-note-a9c4",
  quantity: "24681.357913579",
  price: "97531.86420",
  total: "2407231776.2915",
  fee: "3.141592",
  deposit: "5432109876.54",
  brokerQuantity: "35791.246802468",
  brokerMarketValue: "4681357913.5791",
  brokerCash: "86420.135797531",
  malformed: "logcanary-malformed-c6d2",
  prismaValue: "logcanary-prisma-value-47e9",
  decimalValue: "logcanary-decimal-1f08",
  instrumentName: "LogCanary Instrument Name 64bd",
  statementAccount: "ULOGC7310",
  statementDeposit: "7531902468.13",
  statementQuantity: "86429.753108642",
  statementValue: "3197531086.42",
  statementInstrument: "LogCanary Statement Holding 2d7e",
  nextOpening: "4826037159.26",
  rejectedConid: "logcanary-conid-5d1f",
  rejectedExchange: "LOGCANARY EXCH 7B3E",
  email: EMAIL,
  password: PASSWORD,
  newPassword: NEW_PASSWORD,
  recoveredPassword: RECOVERED_PASSWORD
};
const TICKER = "LCNRY";
const ISIN = "XS0LOGCANAR9";

const CSV = [
  "Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),Total,Currency (Total),Fee,ID,Note",
  `Deposit,2024-05-01T09:00:00Z,,,,,,GBP,${CANARY.deposit},GBP,,${CANARY.externalId}-0,${CANARY.note}`,
  `${CANARY.description},2024-05-02T10:00:00Z,${ISIN},${TICKER},${CANARY.instrumentName},${CANARY.quantity},${CANARY.price},GBP,${CANARY.total},GBP,${CANARY.fee},${CANARY.externalId}-1,${CANARY.note}`
].join("\n");

/**
 * An Interactive Brokers activity statement full of canaries: one deposit and a position the
 * rows do not explain, so its self-check fails and the commit needs the user's confirmation.
 */
const STATEMENT = [
  "Statement,Header,Field Name,Field Value",
  "Statement,Data,Title,Activity Statement",
  'Statement,Data,Period,"May 1, 2024 - May 31, 2024"',
  "Account Information,Header,Field Name,Field Value",
  `Account Information,Data,Account,${CANARY.statementAccount}`,
  "Account Information,Data,Base Currency,GBP",
  "Cash Report,Header,Currency Summary,Currency,Total",
  "Cash Report,Data,Starting Cash,GBP,0",
  `Cash Report,Data,Ending Cash,GBP,${CANARY.statementDeposit}`,
  "Open Positions,Header,DataDiscriminator,Asset Category,Currency,Symbol,Quantity,Mult,Value",
  `Open Positions,Data,Summary,Stocks,GBP,LCSTM,${CANARY.statementQuantity},1,${CANARY.statementValue}`,
  "Deposits & Withdrawals,Header,Currency,Settle Date,Description,Amount",
  `Deposits & Withdrawals,Data,GBP,2024-05-02,${CANARY.note} transfer,${CANARY.statementDeposit}`,
  `${CANARY.malformed} Section,Header,Value`,
  `${CANARY.malformed} Section,Data,${CANARY.total}`,
  "Financial Instrument Information,Header,Asset Category,Symbol,Description,Conid,Security ID,Underlying,Listing Exch,Multiplier,Type,Code",
  `Financial Instrument Information,Data,Stocks,LCSTM,${CANARY.statementInstrument},987650001,XS0LOGCNRY09,LCSTM,LSE,1,COMMON,`
].join("\n");

/**
 * The same account's next statement: it opens with other cash than the first one ended with (so
 * the upload warns, quoting both), and names a contract id and an exchange that are not of their
 * shape (so those rows are held out, never written).
 */
const NEXT_STATEMENT = [
  "Statement,Header,Field Name,Field Value",
  "Statement,Data,Title,Activity Statement",
  'Statement,Data,Period,"June 1, 2024 - June 30, 2024"',
  "Account Information,Header,Field Name,Field Value",
  `Account Information,Data,Account,${CANARY.statementAccount}`,
  "Account Information,Data,Base Currency,GBP",
  "Cash Report,Header,Currency Summary,Currency,Total",
  `Cash Report,Data,Starting Cash,GBP,${CANARY.nextOpening}`,
  `Cash Report,Data,Ending Cash,GBP,${CANARY.nextOpening}`,
  "Open Positions,Header,DataDiscriminator,Asset Category,Currency,Symbol,Quantity,Mult,Value",
  "Open Positions,Data,Summary,Stocks,GBP,LCRJC,5,1,50",
  "Open Positions,Data,Summary,Stocks,GBP,LCRJX,7,1,70",
  "Financial Instrument Information,Header,Asset Category,Symbol,Description,Conid,Security ID,Underlying,Listing Exch,Multiplier,Type,Code",
  `Financial Instrument Information,Data,Stocks,LCRJC,LOGCANARY REJECTED ONE,${CANARY.rejectedConid},,LCRJC,LSE,1,COMMON,`,
  `Financial Instrument Information,Data,Stocks,LCRJX,LOGCANARY REJECTED TWO,987650002,,LCRJX,${CANARY.rejectedExchange},1,COMMON,`
].join("\n");

/** The upload form as the browser sends it: the file gzipped, its name, and the account fields. */
function uploadForm(content: string | Uint8Array, fileName: string, fields: Record<string, string> = {}, options: { gzip?: boolean } = {}): FormData {
  const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
  const form = new FormData();
  form.set("file", new Blob([options.gzip === false ? bytes : gzipSync(bytes)]), "upload.gz");
  form.set("fileName", fileName);
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  return form;
}

// ---------------------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------------------

const captured: string[] = [];
type Outbound = { via: string; url: string; method: string; headers: string; body: string };
const outbound: Outbound[] = [];
const restorers: Array<() => void> = [];
/** Secrets seen during the run (cookies, recovery codes, key bytes), checked at the end. */
const secrets = new Set<string>([H.secrets.auth, H.secrets.cron]);

function startCapture() {
  // Console calls are captured too (vitest would otherwise forward them elsewhere). The guard
  // that register() installs replaces these in production; if it did not, raw console output
  // would land here and fail the test.
  for (const method of ["log", "info", "debug", "trace", "warn", "error"] as const) {
    console[method] = (...args: unknown[]) => void captured.push(`${format(...args)}\n`);
  }
  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write.bind(stream);
    stream.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      captured.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      void rest;
      return true;
    }) as typeof stream.write;
    restorers.push(() => {
      stream.write = original;
    });
  }
}

function bodyText(body: unknown): string {
  if (body === undefined || body === null) return "";
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof Uint8Array) return Buffer.from(body).toString("utf8");
  return String(body);
}

/** The model provider's fixed host: the only one that is not a market-data provider's. */
const MODEL_HOST = "api.anthropic.com";
/** The listing the recorder's model answer suggests (synthetic), and the only one Yahoo has a chart for. */
const SUGGESTED_SYMBOL = "SYNP.L";

/** A daily chart in Yahoo's shape: a flat close on every weekday of the requested period, in pounds. */
function suggestedChart(url: URL): Response {
  const from = Number(url.searchParams.get("period1"));
  const to = Number(url.searchParams.get("period2"));
  const timestamp: number[] = [];
  for (let stamp = from - (from % 86_400) + 14 * 3_600; stamp <= to; stamp += 86_400) {
    const weekday = new Date(stamp * 1_000).getUTCDay();
    if (weekday !== 0 && weekday !== 6) timestamp.push(stamp);
  }
  const result = {
    meta: { currency: "GBP", symbol: SUGGESTED_SYMBOL, exchangeName: "LSE", exchangeTimezoneName: "Europe/London", instrumentType: "EQUITY", priceHint: 2 },
    timestamp,
    indicators: { quote: [{ close: timestamp.map(() => 1.5) }] }
  };
  return new Response(JSON.stringify({ chart: { result: [result], error: null } }), { status: 200 });
}

/**
 * Answers like the providers: Yahoo has no such symbol (except the model's suggested listing),
 * OpenFIGI finds nothing, Frankfurter has no rates.
 */
async function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  outbound.push({ via: "fetch", url, method: init?.method ?? "GET", headers: JSON.stringify([...headers]), body: bodyText(init?.body) });
  const host = new URL(url).hostname;
  if (host.startsWith("yahoo")) {
    const parsed = new URL(url);
    // The recent-sessions request (WP30): the provider's answer when it knows none of the symbols;
    // with euro pairs in it (WP31), malformed pairs the live-rate rules drop (another currency, no day's end).
    if (parsed.pathname === "/v7/finance/spark") {
      const pairs = (parsed.searchParams.get("symbols") ?? "").split(",").filter((symbol) => /^EUR[A-Z]{3}=X$/.test(symbol));
      if (pairs.length === 0) return new Response(JSON.stringify({ spark: { result: null, error: { code: "Not Found", description: "No data found for spark symbols" } } }), { status: 404 });
      const now = Math.floor(Date.now() / 1_000);
      const result = pairs.map((symbol, i) => ({
        symbol,
        response: [
          {
            meta: {
              currency: i % 2 === 0 ? "EUR" : symbol.slice(3, 6),
              symbol: symbol.slice(3),
              exchangeTimezoneName: "Europe/London",
              instrumentType: "CURRENCY",
              priceHint: 4,
              regularMarketPrice: 1.2345,
              regularMarketTime: now
            },
            timestamp: [now - 3_600],
            indicators: { quote: [{ close: [1.2345] }] }
          }
        ]
      }));
      return new Response(JSON.stringify({ spark: { result, error: null } }), { status: 200 });
    }
    if (decodeURIComponent(parsed.pathname.split("/").pop() ?? "") === SUGGESTED_SYMBOL) return suggestedChart(parsed);
    return new Response(JSON.stringify({ chart: { result: null, error: { code: "Not Found", description: "No data found, symbol may be delisted" } } }), { status: 404 });
  }
  if (host.startsWith("openfigi")) {
    const jobs = JSON.parse(bodyText(init?.body) || "[]") as unknown[];
    return new Response(JSON.stringify(jobs.map(() => ({ warning: "No identifier found." }))), { status: 200 });
  }
  if (host.startsWith("frankfurter")) return new Response(JSON.stringify({ amount: 1, base: "EUR", rates: {} }), { status: 200 });
  // The model provider (WP29): one synthetic suggestion, in the Messages API's shape.
  if (host === MODEL_HOST) {
    const message = {
      id: "msg_01SyntheticRecorder",
      type: "message",
      role: "assistant",
      model: "claude-haiku-5-5",
      content: [
        { type: "thinking", thinking: "", signature: "c3ludGhldGlj" },
        // The contracted shape (`providers/anthropic.ts` checks each entry): a synthetic listing.
        { type: "text", text: JSON.stringify({ listings: [{ yahooSymbol: SUGGESTED_SYMBOL, exchange: null, quoteCurrency: "GBP", confidence: "medium" }] }) }
      ],
      stop_reason: "end_turn",
      stop_sequence: null,
      stop_details: null,
      usage: { input_tokens: 350, output_tokens: 61 }
    };
    return new Response(JSON.stringify(message), { status: 200, headers: { "content-type": "application/json", "request-id": "req_01SyntheticRecorder" } });
  }
  return new Response("unexpected host", { status: 599 });
}

function tripwire(module: typeof http | typeof https, name: string) {
  const request = vi.spyOn(module, "request").mockImplementation(((...args: unknown[]) => {
    outbound.push({ via: name, url: JSON.stringify(args[0]), method: "", headers: "", body: "" });
    throw new Error(`Unexpected ${name}.request`);
  }) as never);
  const get = vi.spyOn(module, "get").mockImplementation(((...args: unknown[]) => {
    outbound.push({ via: name, url: JSON.stringify(args[0]), method: "", headers: "", body: "" });
    throw new Error(`Unexpected ${name}.get`);
  }) as never);
  restorers.push(() => {
    request.mockRestore();
    get.mockRestore();
  });
}

// ---------------------------------------------------------------------------------------
// Driving routes and pages
// ---------------------------------------------------------------------------------------

const APP = path.join(process.cwd(), "src/app");
const driven = new Set<string>();
/** Every path and query string a request or page was addressed with, and every href rendered. */
const addressed: string[] = [];
const responses: Array<{ entry: string; status: number; cacheControl: string | null }> = [];

function relative(file: string): string {
  return path.relative(process.cwd(), path.join(APP, file));
}

function updateJar(response: Response) {
  for (const header of response.headers.getSetCookie()) {
    const [pair] = header.split(";");
    const index = pair.indexOf("=");
    const name = pair.slice(0, index).trim();
    const value = decodeURIComponent(pair.slice(index + 1).trim());
    if (value === "" || /max-age=0/i.test(header)) H.jar.delete(name);
    else {
      H.jar.set(name, value);
      secrets.add(value);
    }
  }
}

type RouteCall = { params?: Record<string, string>; json?: unknown; text?: string; form?: FormData; contentType?: string; headers?: Record<string, string>; query?: string };

/** Calls one exported handler of one route file (path relative to src/app) as Next.js would. */
async function route(file: string, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", call: RouteCall = {}): Promise<Response> {
  const entry = `${relative(file)} ${method}`;
  driven.add(entry);
  const mod = (await import(path.join(APP, file))) as Record<string, (request: Request, context: unknown) => Promise<Response>>;
  const handler = mod[method];
  if (!handler) throw new Error(`${entry} is not exported`);
  const cookie = [...H.jar].map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("; ");
  // As a browser sends them for a fetch from this application's own pages.
  const headers: Record<string, string> = { origin: ORIGIN, "sec-fetch-site": "same-origin", ...(cookie ? { cookie } : {}), ...call.headers };
  let body: BodyInit | undefined;
  if (call.json !== undefined) {
    body = JSON.stringify(call.json);
    headers["content-type"] = call.contentType ?? "application/json";
  } else if (call.text !== undefined) {
    body = call.text;
    headers["content-type"] = call.contentType ?? "application/json";
  } else if (call.form) {
    body = call.form;
  }
  const urlPath = `/${path.dirname(file)}`.replace(/\[(\w+)\]/g, (_m, name: string) => encodeURIComponent(call.params?.[name] ?? name));
  const request = new Request(`${ORIGIN}${urlPath}${call.query ?? ""}`, { method, headers, body });
  addressed.push(`${urlPath}${call.query ?? ""}`);
  const response = await handler(request, { params: Promise.resolve(call.params ?? {}) });
  responses.push({ entry, status: response.status, cacheControl: response.headers.get("cache-control") });
  updateJar(response);
  return response;
}

const isNextControlFlow = (error: unknown) =>
  typeof error === "object" && error !== null && typeof (error as { digest?: unknown }).digest === "string" && /^NEXT_(REDIRECT|HTTP_ERROR_FALLBACK)/.test((error as { digest: string }).digest);

const escaped: string[] = [];
const escapedDetail: string[] = [];

/** Awaits every async (server) component in the tree and walks element props. */
async function walk(node: unknown, depth = 0): Promise<void> {
  if (depth > 200 || node === null || node === undefined || typeof node !== "object") return;
  if (node instanceof Promise) return walk(await node, depth + 1);
  if (Array.isArray(node)) {
    for (const child of node) await walk(child, depth + 1);
    return;
  }
  if (!isValidElement(node)) return;
  const element = node as ReactElement<Record<string, unknown>>;
  for (const key of ["href", "action", "formAction"]) {
    const value = element.props?.[key];
    if (typeof value === "string") addressed.push(value);
  }
  const type = element.type as unknown;
  if (typeof type === "function" && (type as { constructor: { name: string } }).constructor.name === "AsyncFunction") {
    await walk(await (type as (props: unknown) => Promise<unknown>)(element.props), depth + 1);
    return;
  }
  for (const value of Object.values(element.props ?? {})) {
    if (isValidElement(value) || Array.isArray(value) || value instanceof Promise) await walk(value, depth + 1);
  }
}

/** Runs one page loader (path relative to src/app) and its server components, as Next.js would. */
async function page(file: string, props: { params?: Record<string, string>; searchParams?: Record<string, string> } = {}): Promise<"ok" | "redirect" | "not-found" | "error"> {
  driven.add(relative(file));
  addressed.push(`/${path.dirname(file)} ${JSON.stringify(props.params ?? {})} ${new URLSearchParams(props.searchParams ?? {}).toString()}`);
  const mod = (await import(path.join(APP, file))) as { default: (props: unknown) => unknown };
  try {
    await walk(await mod.default({ params: Promise.resolve(props.params ?? {}), searchParams: Promise.resolve(props.searchParams ?? {}), children: createElement("div") }));
    return "ok";
  } catch (error) {
    if (isNextControlFlow(error)) return String((error as { digest: string }).digest).startsWith("NEXT_REDIRECT") ? "redirect" : "not-found";
    escaped.push(`${relative(file)}: ${(error as Error)?.constructor?.name}`);
    if (process.env.LOG_CANARY_REPORT) escapedDetail.push(`${relative(file)}: ${(error as Error)?.stack?.split("\n").slice(0, 6).join(" | ")}`);
    // What Next.js does with an error that escapes a server component.
    console.error("⨯", error);
    return "error";
  }
}

/** The HTTP methods a Next.js route module can export. */
const ROUTE_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;

/**
 * Every route (with each exported method) and page loader in src/app. Route methods are read from
 * each module's exports (review guardrail gap: a source regex missed `export const GET =` and
 * re-exports), so any exported handler, however written, must be driven.
 */
async function discover(): Promise<string[]> {
  const out: string[] = [];
  const visit = async (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(full);
      else if (entry.name === "route.ts") {
        const mod = (await import(full)) as Record<string, unknown>;
        for (const method of ROUTE_METHODS) if (typeof mod[method] === "function") out.push(`${path.relative(process.cwd(), full)} ${method}`);
      } else if (/^(page|layout|not-found|error|loading|template|default)\.tsx$/.test(entry.name)) {
        out.push(path.relative(process.cwd(), full));
      }
    }
  };
  await visit(APP);
  return out.sort();
}

// ---------------------------------------------------------------------------------------
// Forced failures
// ---------------------------------------------------------------------------------------

function prismaFailure(): Error {
  return new Prisma.PrismaClientKnownRequestError(`Unique constraint failed on the fields: (\`payload\`) value '${CANARY.prismaValue}' amount ${CANARY.total}`, {
    code: "P2002",
    clientVersion: "synthetic",
    meta: { target: [CANARY.prismaValue], value: CANARY.accountName }
  });
}

/** A real Postgres error, raised through the application's client, whose message embeds a canary. */
function engineFailure(): Promise<unknown> {
  return H.appClient!.$queryRawUnsafe(`SELECT $1::numeric AS value`, `${CANARY.prismaValue} ${CANARY.total}`);
}

function decimalFailure(): unknown {
  try {
    return new Decimal(`${CANARY.decimalValue} ${CANARY.quantity}`);
  } catch (error) {
    return error;
  }
}

const anyCall = () => true;
const ledgerCall = (model: string | undefined, operation: string) => model === "Transaction" || operation === "$queryRaw" || operation === "$queryRawUnsafe";

function failNext(match: (model: string | undefined, operation: string) => boolean, error: () => unknown) {
  H.faults.push({ match, error });
}

// ---------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------

let userId = "";
const outcomes: Record<string, unknown> = {};
/** Every catalogue instrument id at the end of the run (read before clean-up). */
let catalogueIds: string[] = [];

async function cleanUp() {
  await db.user.deleteMany({ where: { email: EMAIL } });
  await db.instrument.deleteMany({ where: { isin: ISIN } });
  await db.institution.deleteMany({ where: { slug: CANARY.institution } });
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

async function run() {
  // Signed out.
  expect((await route("api/health/route.ts", "GET")).status).toBe(200);
  expect((await route("api/auth/me/route.ts", "GET")).status).toBe(401);
  for (const file of ["login/page.tsx", "signup/page.tsx", "recover/page.tsx"]) outcomes[`${file} signed out`] = await page(file);
  outcomes["transactions signed out"] = await page("transactions/page.tsx");
  const refused = proxy(new NextRequest(`${ORIGIN}/api/export`, { method: "POST", headers: { origin: "https://elsewhere.example.invalid" } }));
  expect(refused.status).toBe(403);
  expect(refused.headers.get("cache-control")).toBe("private, no-store");

  // Sign up (open mode), become the admin, sign in again.
  const signup = await route("api/auth/signup/route.ts", "POST", { json: { email: EMAIL, password: PASSWORD } });
  expect(signup.status).toBe(201);
  const firstRecovery = String((await json(signup)).recoveryCode);
  secrets.add(firstRecovery);
  const user = await db.user.update({ where: { email: EMAIL }, data: { role: "ADMIN" } });
  userId = user.id;
  const unlocked = await unlockWithPassword(user, PASSWORD);
  if (!unlocked.ok) throw new Error("could not unlock the canary user");
  const keys = deriveVaultKeys(unlocked.dataKey);
  for (const key of [unlocked.dataKey, keys.payloadKey, keys.indexKey, keys.privateKeyWrappingKey]) {
    for (const encoding of ["hex", "base64", "base64url"] as const) secrets.add(key.toString(encoding));
  }
  expect((await route("api/auth/login/route.ts", "POST", { json: { email: EMAIL, password: `${PASSWORD} wrong` } })).status).toBe(401);
  expect((await route("api/auth/login/route.ts", "POST", { json: { email: EMAIL, password: PASSWORD } })).status).toBe(200);
  expect((await route("api/auth/me/route.ts", "GET")).status).toBe(200);
  // A new recovery code from Settings (wrong password first); the first code stops working.
  expect((await route("api/auth/recovery-code/route.ts", "POST", { json: { currentPassword: `${PASSWORD} wrong` } })).status).toBe(400);
  const reissued = await route("api/auth/recovery-code/route.ts", "POST", { json: { currentPassword: PASSWORD } });
  expect(reissued.status).toBe(200);
  const reissuedRecovery = String((await json(reissued)).recoveryCode);
  secrets.add(reissuedRecovery);
  // The debug switch, on and straight off again: the run below is the always-on logging.
  expect((await route("api/auth/debug/route.ts", "POST", { json: { enabled: true, minutes: 30 } })).status).toBe(200);
  expect((await route("api/auth/debug/route.ts", "POST", { json: { enabled: false } })).status).toBe(200);

  // Import a file full of canaries, then the follow-up market-data steps.
  const form = uploadForm(CSV, CANARY.filename, {
    format: "generic-csv",
    accountMode: "new",
    institutionSlug: CANARY.institution,
    accountName: CANARY.accountName,
    accountCurrency: "GBP",
    accountType: "ISA",
    accountNumber: CANARY.durableKey
  });
  const preview = await route("api/imports/preview/route.ts", "POST", { form });
  expect(preview.status).toBe(200);
  const batchId = String((await json(preview)).id);
  expect((await route("api/imports/[id]/commit/route.ts", "POST", { params: { id: batchId } })).status).toBe(200);
  expect((await route("api/market-data/prepare/route.ts", "POST")).status).toBe(200);
  expect((await route("api/market-data/refresh/route.ts", "POST")).status).toBe(200);
  // WP31: both triggers, and bodies the route refuses.
  expect((await route("api/market-data/refresh/route.ts", "POST", { json: { trigger: "manual" } })).status).toBe(200);
  expect((await route("api/market-data/refresh/route.ts", "POST", { json: { trigger: "open" } })).status).toBe(200);
  outcomes["refresh with a malformed body"] = (await route("api/market-data/refresh/route.ts", "POST", { text: `{"trigger": "${CANARY.malformed}"` })).status;
  outcomes["refresh with an unknown trigger"] = (await route("api/market-data/refresh/route.ts", "POST", { json: { trigger: CANARY.malformed } })).status;
  expect(outcomes).toMatchObject({ "refresh with a malformed body": 400, "refresh with an unknown trigger": 400 });

  const instrument = await db.instrument.findFirstOrThrow({ where: { isin: ISIN } });
  const account = await db.account.findFirstOrThrow({ where: { userId }, select: { id: true } });
  const token = instrumentIndex(canaryVault(keys), instrument.id);

  // Evidence, labels, classification, settings, valuation, reconciliation.
  const evidence = { asOf: "2024-05-03T12:00:00.000Z", positions: [{ instrumentId: instrument.id, quantity: CANARY.brokerQuantity, marketValue: CANARY.brokerMarketValue, currency: "GBP" }], cashBalances: [{ currency: "GBP", balance: CANARY.brokerCash }] };
  expect((await route("api/accounts/[accountId]/snapshots/manual/route.ts", "POST", { params: { accountId: account.id }, json: evidence })).status).toBe(201);
  expect((await route("api/accounts/[accountId]/route.ts", "PATCH", { params: { accountId: account.id }, json: { accountType: "GIA" } })).status).toBe(200);
  // Instruments are addressed by the user's own token (review finding 12).
  expect((await route("api/analytics/classifications/[instrumentToken]/route.ts", "PUT", { params: { instrumentToken: token }, json: { sector: "ENERGY" } })).status).toBe(200);
  expect((await route("api/analytics/classifications/[instrumentToken]/route.ts", "DELETE", { params: { instrumentToken: token } })).status).toBe(200);
  expect((await route("api/analytics/classifications/[instrumentToken]/route.ts", "PUT", { params: { instrumentToken: token }, json: { region: "UK" } })).status).toBe(200);
  outcomes["classification by catalogue id"] = (await route("api/analytics/classifications/[instrumentToken]/route.ts", "PUT", { params: { instrumentToken: "AAAAAAAAAAAAAAAAAAAAAA" }, json: { region: "UK" } })).status;
  expect((await route("api/analytics/settings/route.ts", "GET")).status).toBe(200);
  expect((await route("api/analytics/settings/route.ts", "PUT", { json: { timeZone: "Europe/London", concentrationThreshold: 0.2 } })).status).toBe(200);
  expect((await route("api/analytics/recompute/route.ts", "POST")).status).toBe(200);
  // The automatic update a page starts when it opens: unforced, so the build just stored is kept.
  expect((await route("api/analytics/recompute/route.ts", "POST", { json: { force: false } })).status).toBe(200);
  outcomes["malformed recompute"] = (await route("api/analytics/recompute/route.ts", "POST", { text: `{"force": "${CANARY.malformed}"` })).status;
  outcomes["recompute body with an extra field"] = (await route("api/analytics/recompute/route.ts", "POST", { json: { force: false, note: CANARY.malformed } })).status;
  expect(outcomes).toMatchObject({ "malformed recompute": 400, "recompute body with an extra field": 400 });
  expect((await route("api/analytics/status/route.ts", "GET")).status).toBe(200);
  // An activity statement: its evidence is stored with its batch, after the user confirms the
  // failed self-check (the first commit, without confirmation, is refused).
  const statementPreview = await route("api/imports/preview/route.ts", "POST", { form: uploadForm(STATEMENT, `${CANARY.filename}.statement.csv`, { identifiedAccountType: "GIA" }) });
  expect(statementPreview.status).toBe(200);
  const statementBatchId = String((await json(statementPreview)).id);
  expect((await route("api/imports/[id]/commit/route.ts", "POST", { params: { id: statementBatchId } })).status).toBe(409);
  expect((await route("api/imports/[id]/commit/route.ts", "POST", { params: { id: statementBatchId }, json: { acceptSelfCheckFailure: true } })).status).toBe(200);
  // The same statement again: nothing new, and its evidence is a duplicate.
  const again = await route("api/imports/preview/route.ts", "POST", { form: uploadForm(STATEMENT, `${CANARY.filename}.again.csv`) });
  expect(again.status).toBe(200);
  outcomes["statement again"] = (await route("api/imports/[id]/commit/route.ts", "POST", { params: { id: String((await json(again)).id) }, json: { acceptSelfCheckFailure: true } })).status;
  // The next statement: a consecutive-statement warning and rejected identifiers, in the
  // response only; then discarded.
  const nextPreview = await route("api/imports/preview/route.ts", "POST", { form: uploadForm(NEXT_STATEMENT, `${CANARY.filename}.next.csv`) });
  expect(nextPreview.status).toBe(200);
  const nextBody = await json(nextPreview);
  expect(JSON.stringify(nextBody.warnings)).toContain(CANARY.nextOpening);
  expect(JSON.stringify(nextBody.heldOut)).toContain("The contract id of an instrument in Financial Instrument Information is not a number");
  expect(JSON.stringify(nextBody.heldOut)).toContain("The listing exchange of an instrument in Financial Instrument Information is not an exchange code");
  expect((await route("api/imports/[id]/discard/route.ts", "POST", { params: { id: String(nextBody.id) } })).status).toBe(200);
  // A staged upload discarded (its file goes with it), and a committed one refused.
  const toDiscard = await route("api/imports/preview/route.ts", "POST", { form: uploadForm(STATEMENT, `${CANARY.filename}.discard.csv`) });
  expect(toDiscard.status).toBe(200);
  expect((await route("api/imports/[id]/discard/route.ts", "POST", { params: { id: String((await json(toDiscard)).id) } })).status).toBe(200);
  expect((await route("api/imports/[id]/discard/route.ts", "POST", { params: { id: batchId } })).status).toBe(409);
  expect((await route("api/reconciliation/route.ts", "POST")).status).toBe(200);
  expect((await route("api/reconciliation/route.ts", "GET")).status).toBe(200);
  expect((await route("api/transactions/route.ts", "GET")).status).toBe(200);
  expect((await route("api/holdings/route.ts", "GET")).status).toBe(200);
  // Transfers between the user's accounts: a withdrawal from the upload's account matching the
  // statement's deposit is suggested on the Reconciliation page, approved, approved again
  // (refused), unlinked, and dismissed; a malformed body and an unknown link are refused.
  const statementAccount = await db.account.findFirstOrThrow({ where: { userId, id: { not: account.id } }, select: { id: true } });
  const sent = await seedTransaction(db, canaryVault(keys), {
    accountId: account.id,
    type: "WITHDRAWAL",
    tradeDate: new Date("2024-05-02T20:00:00.000Z"),
    currency: "GBP",
    amount: `-${CANARY.statementDeposit}`,
    description: CANARY.note,
    dedupKey: `${CANARY.externalId}-transfer`
  });
  const arrived = await db.transaction.findFirstOrThrow({ where: { userId, accountId: statementAccount.id, type: "DEPOSIT" }, select: { id: true } });
  const transferPair = { outTransactionId: sent.id, inTransactionId: arrived.id };
  outcomes["reconciliation page with a transfer to review"] = await page("reconciliation/page.tsx");
  expect((await route("api/transfers/route.ts", "POST", { json: { approve: [transferPair] } })).status).toBe(200);
  outcomes["transfer approved twice"] = (await route("api/transfers/route.ts", "POST", { json: { approve: [transferPair] } })).status;
  outcomes["transfer body malformed"] = (await route("api/transfers/route.ts", "POST", { text: `{"approve": [{"outTransactionId": "${CANARY.malformed}"` })).status;
  outcomes["transfer unknown link"] = (await route("api/transfers/route.ts", "POST", { json: { unlink: [randomUUID()] } })).status;
  const transferLink = await db.transferDecision.findFirstOrThrow({ where: { userId, kind: "LINK" }, select: { id: true } });
  expect((await route("api/transfers/route.ts", "POST", { json: { unlink: [transferLink.id] } })).status).toBe(200);
  expect((await route("api/transfers/route.ts", "POST", { json: { dismiss: [transferPair] } })).status).toBe(200);
  expect(outcomes).toMatchObject({ "reconciliation page with a transfer to review": "ok", "transfer approved twice": 409, "transfer body malformed": 400, "transfer unknown link": 404 });
  // A link on another site: refused before anything is read (review finding 11).
  expect((await route("api/export/route.ts", "GET", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
  const exported = await route("api/export/route.ts", "GET");
  expect(exported.status).toBe(200);
  expect(await exported.text()).toContain(CANARY.accountName); // the export is the user's own data

  // Shared market data: the admin's link routes and the cron.
  expect((await route("api/market-data/links/route.ts", "GET")).status).toBe(200);
  // The admin's catalogue-wide link routes carry the instrument in the body, never the path.
  outcomes["link by symbol"] = (await route("api/market-data/links/route.ts", "PUT", { json: { instrumentId: instrument.id, symbol: `${TICKER}.L` } })).status;
  expect((await route("api/market-data/links/route.ts", "PUT", { json: { instrumentId: instrument.id, noMarketData: true, note: "synthetic" } })).status).toBe(200);
  expect((await route("api/cron/market-data/route.ts", "GET")).status).toBe(401);
  expect((await route("api/cron/market-data/route.ts", "GET", { headers: { authorization: `Bearer ${H.secrets.cron}` } })).status).toBe(200);

  // A user's own listing choice (WP28): the summary, check, lookup, and choice routes. The
  // instrument travels as its token, in the body; a check and a lookup reach the fake providers.
  expect((await route("api/listings/summary/route.ts", "GET")).status).toBe(200);
  expect((await route("api/listings/summary/route.ts", "GET", { query: `?batch=${statementBatchId}` })).status).toBe(200);
  outcomes["listing summary of an unknown batch"] = (await route("api/listings/summary/route.ts", "GET", { query: `?batch=${CANARY.malformed}` })).status;
  outcomes["listing check"] = (await route("api/listings/check/route.ts", "POST", { json: { instrumentToken: token, symbol: `${TICKER}.L` } })).status;
  outcomes["listing check by catalogue id"] = (await route("api/listings/check/route.ts", "POST", { json: { instrumentToken: "AAAAAAAAAAAAAAAAAAAAAA", symbol: `${TICKER}.L` } })).status;
  outcomes["listing lookup by ISIN"] = (await route("api/listings/lookup/route.ts", "POST", { json: { instrumentToken: token, query: ISIN } })).status;
  outcomes["listing lookup by ticker"] = (await route("api/listings/lookup/route.ts", "POST", { json: { instrumentToken: token, query: TICKER } })).status;
  outcomes["listing lookup not a ticker"] = (await route("api/listings/lookup/route.ts", "POST", { json: { instrumentToken: token, query: `${CANARY.malformed} !` } })).status;
  // A new choice's revision is random (`firstRevision`): each clear sends the one its save answered.
  const chosen = await route("api/listings/choice/route.ts", "PUT", { json: { instrumentToken: token, kind: "LISTING", symbol: `${TICKER}.L`, origin: "LOOKUP", expectedRevision: null, acknowledgeMismatch: true } });
  outcomes["listing choice"] = chosen.status;
  if (chosen.status === 200) {
    const revision = ((await chosen.json()) as { row: { choice: { revision: number } } }).row.choice.revision;
    expect((await route("api/listings/choice/route.ts", "DELETE", { json: { instrumentToken: token, expectedRevision: revision } })).status).toBe(200);
  }
  const none = await route("api/listings/choice/route.ts", "PUT", { json: { instrumentToken: token, kind: "NO_MARKET_DATA", expectedRevision: null } });
  expect(none.status).toBe(200);
  const noneRevision = ((await none.json()) as { row: { choice: { revision: number } } }).row.choice.revision;
  outcomes["listing choice stale revision"] = (await route("api/listings/choice/route.ts", "PUT", { json: { instrumentToken: token, kind: "NO_MARKET_DATA", expectedRevision: noneRevision + 1 } })).status;
  expect((await route("api/listings/choice/route.ts", "DELETE", { json: { instrumentToken: token, expectedRevision: noneRevision } })).status).toBe(200);
  outcomes["listing choice body malformed"] = (await route("api/listings/choice/route.ts", "PUT", { text: `{"instrumentToken": "${CANARY.malformed}", "kind": ` })).status;
  outcomes["listing check body malformed"] = (await route("api/listings/check/route.ts", "POST", { text: `{"instrumentToken": "${token}", "symbol": "${CANARY.malformed}"` })).status;
  outcomes["listing lookup wrong type"] = (await route("api/listings/lookup/route.ts", "POST", { text: JSON.stringify({ instrumentToken: token, query: CANARY.malformed }), contentType: "text/plain" })).status;
  const suggested = await route("api/listings/suggest/route.ts", "POST", { json: { instrumentToken: token } });
  outcomes["listing suggest"] = suggested.status;
  // The model's answer survived parsing and its listing was checked against the user's trades.
  const suggestion = (await suggested.json()) as { answer: string; alternatives: Array<{ symbol: string; origin: string; evidence: { outcome: string } }> };
  expect(suggestion.answer).toBe("SUGGESTED");
  expect(suggestion.alternatives.map(({ symbol, origin }) => ({ symbol, origin }))).toEqual([{ symbol: SUGGESTED_SYMBOL, origin: "SUGGESTION" }]);
  expect(["PASSED", "FAILED"]).toContain(suggestion.alternatives[0].evidence.outcome);
  expect(outbound.some((r) => new URL(r.url).hostname.startsWith("yahoo") && new URL(r.url).pathname.endsWith(`/${SUGGESTED_SYMBOL}`))).toBe(true);
  outcomes["listing suggest by catalogue id"] = (await route("api/listings/suggest/route.ts", "POST", { json: { instrumentToken: "AAAAAAAAAAAAAAAAAAAAAA" } })).status;
  outcomes["listing suggest body malformed"] = (await route("api/listings/suggest/route.ts", "POST", { text: `{"instrumentToken": "${CANARY.malformed}"` })).status;
  expect(outcomes).toMatchObject({
    "listing summary of an unknown batch": 404,
    "listing check by catalogue id": 404,
    "listing lookup not a ticker": 400,
    "listing choice stale revision": 409,
    "listing choice body malformed": 400,
    "listing check body malformed": 400,
    "listing lookup wrong type": 415,
    "listing suggest": 200,
    "listing suggest by catalogue id": 404,
    "listing suggest body malformed": 400
  });

  // Every page signed in.
  const pages: Array<[string, Parameters<typeof page>[1]]> = [
    ["page.tsx", {}],
    ["page.tsx", { searchParams: { period: "1Y", accounts: account.id } }],
    ["performance/page.tsx", {}],
    ["diversification/page.tsx", {}],
    ["holdings/page.tsx", {}],
    ["holdings/page.tsx", { searchParams: { status: "ALL" } }],
    ["instruments/page.tsx", {}],
    ["holdings/[instrumentToken]/page.tsx", { params: { instrumentToken: token } }],
    ["holdings/[instrumentToken]/page.tsx", { params: { instrumentToken: "unknown-instrument" } }],
    ["holdings/[instrumentToken]/page.tsx", { params: { instrumentToken: "AAAAAAAAAAAAAAAAAAAAAA" } }],
    ["holdings/[instrumentToken]/not-found.tsx", {}],
    ["diversification/page.tsx", { searchParams: { edit: token } }],
    ["imports/page.tsx", {}],
    ["transactions/page.tsx", { searchParams: { instrument: token, accountId: account.id } }],
    ["reconciliation/page.tsx", {}],
    ["settings/page.tsx", {}],
    ["login/page.tsx", {}],
    ["signup/page.tsx", {}],
    ["recover/page.tsx", {}],
    ["layout.tsx", {}]
  ];
  for (const [file, props] of pages) outcomes[`${file} ${JSON.stringify(props)}`] = await page(file, props);
  expect(outcomes[`holdings/[instrumentToken]/page.tsx {"params":{"instrumentToken":"unknown-instrument"}}`]).toBe("not-found");
  expect(outcomes[`holdings/[instrumentToken]/page.tsx {"params":{"instrumentToken":"AAAAAAAAAAAAAAAAAAAAAA"}}`]).toBe("not-found");
  expect(outcomes[`holdings/[instrumentToken]/page.tsx {"params":{"instrumentToken":"${token}"}}`]).toBe("ok");
  expect(outcomes["classification by catalogue id"]).toBe(404);

  // Forced failure 1: malformed uploads and evidence that embed canaries.
  const malformedText = `\u0000${CANARY.malformed},"unterminated ${CANARY.total}\n${CANARY.accountName}`;
  outcomes["malformed upload (not compressed)"] = (await route("api/imports/preview/route.ts", "POST", { form: uploadForm(malformedText, `${CANARY.malformed}.csv`, { accountMode: "new", accountName: CANARY.accountName, accountCurrency: "GBP" }, { gzip: false }) })).status;
  outcomes["malformed upload (no format)"] = (await route("api/imports/preview/route.ts", "POST", { form: uploadForm(malformedText, `${CANARY.malformed}.csv`, { accountMode: "new", accountName: CANARY.accountName, accountCurrency: "GBP" }) })).status;
  outcomes["malformed upload (parse fails after storing)"] = (
    await route("api/imports/preview/route.ts", "POST", {
      form: uploadForm(`Date,Action,Amount\n2024-01-01,Deposit,${CANARY.deposit}\n"unterminated ${CANARY.total},${CANARY.malformed}`, `${CANARY.malformed}.csv`, {
        format: "generic-csv",
        accountMode: "existing",
        accountId: account.id
      })
    })
  ).status;
  outcomes["upload not text"] = (await route("api/imports/preview/route.ts", "POST", { form: uploadForm(new Uint8Array([0xff, 0xfe, 0xfd, ...Buffer.from(CANARY.total)]), `${CANARY.malformed}.csv`) })).status;
  outcomes["decompression bomb"] = (await route("api/imports/preview/route.ts", "POST", { form: uploadForm(Buffer.alloc(40 * 1024 * 1024, 0x41), `${CANARY.malformed}.csv`) })).status;
  outcomes["oversized body"] = (await route("api/imports/preview/route.ts", "POST", { form: uploadForm(globalThis.crypto.getRandomValues(new Uint8Array(65536)).map((byte) => byte), `${CANARY.malformed}.csv`, { pad: "x".repeat(4.5 * 1024 * 1024) }, { gzip: false }) })).status;
  outcomes["several accounts"] = (await route("api/imports/preview/route.ts", "POST", { form: uploadForm(STATEMENT.replace("Deposits & Withdrawals,Header,Currency,", "Deposits & Withdrawals,Header,Account,Currency,"), `${CANARY.malformed}.csv`) })).status;
  outcomes["commit body malformed"] = (await route("api/imports/[id]/commit/route.ts", "POST", { params: { id: statementBatchId }, text: `{"acceptSelfCheckFailure": ${CANARY.malformed}` })).status;
  outcomes["missing file"] = (await route("api/imports/preview/route.ts", "POST", { form: new FormData() })).status;
  outcomes["malformed evidence"] = (await route("api/accounts/[accountId]/snapshots/manual/route.ts", "POST", { params: { accountId: account.id }, text: `{"asOf": "${CANARY.malformed}", "cashBalances": [{"balance": ${CANARY.brokerCash}` })).status;
  outcomes["evidence numbers"] = (await route("api/accounts/[accountId]/snapshots/manual/route.ts", "POST", { params: { accountId: account.id }, text: JSON.stringify({ asOf: "2024-05-03T12:00:00.000Z", cashBalances: [{ currency: "GBP", balance: Number(CANARY.brokerCash) }] }) })).status;
  outcomes["malformed settings"] = (await route("api/analytics/settings/route.ts", "PUT", { text: `{"timeZone": "${CANARY.malformed}"` })).status;
  outcomes["malformed classification"] = (await route("api/analytics/classifications/[instrumentToken]/route.ts", "PUT", { params: { instrumentToken: token }, json: { sector: CANARY.malformed } })).status;
  outcomes["malformed sign-in"] = (await route("api/auth/login/route.ts", "POST", { text: `{"email": "${EMAIL}", "password": "${PASSWORD}` })).status;

  // Forced failure 2: database calls that fail with values in the error, on every kind of reader.
  const readers: Array<[string, () => Promise<unknown>]> = [
    ["transactions route", () => route("api/transactions/route.ts", "GET")],
    ["holdings route", () => route("api/holdings/route.ts", "GET")],
    ["export route", () => route("api/export/route.ts", "GET")],
    ["reconciliation route", () => route("api/reconciliation/route.ts", "POST")],
    ["recompute route", () => route("api/analytics/recompute/route.ts", "POST")],
    ["status route", () => route("api/analytics/status/route.ts", "GET")],
    ["overview page", () => page("page.tsx")],
    ["performance page", () => page("performance/page.tsx")],
    ["diversification page", () => page("diversification/page.tsx")],
    ["holdings page", () => page("holdings/page.tsx")],
    ["holding page", () => page("holdings/[instrumentToken]/page.tsx", { params: { instrumentToken: token } })],
    ["transactions page", () => page("transactions/page.tsx")],
    ["reconciliation page", () => page("reconciliation/page.tsx")],
    ["settings page", () => page("settings/page.tsx")],
    ["imports page", () => page("imports/page.tsx")],
    ["transfers route", () => route("api/transfers/route.ts", "POST", { json: { dismiss: [transferPair] } })],
    ["listing summary route", () => route("api/listings/summary/route.ts", "GET")],
    ["listing choice route", () => route("api/listings/choice/route.ts", "PUT", { json: { instrumentToken: token, kind: "NO_MARKET_DATA", expectedRevision: null } })],
    ["listing suggest route", () => route("api/listings/suggest/route.ts", "POST", { json: { instrumentToken: token } })],
    ["instruments page", () => page("instruments/page.tsx")],
    ["price refresh route", () => route("api/market-data/refresh/route.ts", "POST")]
  ];
  for (const [name, read] of readers) {
    failNext(ledgerCall, prismaFailure);
    outcomes[`db failure: ${name}`] = await read();
    H.faults.length = 0;
    failNext(anyCall, prismaFailure);
    outcomes[`db failure (first call): ${name}`] = await read();
    H.faults.length = 0;
  }
  for (const [name, read] of readers) {
    failNext(ledgerCall, engineFailure);
    outcomes[`engine failure: ${name}`] = await read();
    H.faults.length = 0;
  }
  // Forced failure 2b: the upload's raw-payload write fails.
  failNext((model, operation) => model === "RawPayload" && operation === "create", prismaFailure);
  outcomes["db failure: upload"] = (await route("api/imports/preview/route.ts", "POST", { form })).status;
  H.faults.length = 0;

  // Forced failure 3: a Decimal error carrying a canary.
  for (const [name, read] of readers.slice(0, 8)) {
    failNext(ledgerCall, decimalFailure);
    outcomes[`decimal failure: ${name}`] = await read();
    H.faults.length = 0;
  }

  // Forced failure 4: a decrypt failure (a ciphertext moved to another row), then an integrity
  // failure (a tampered plaintext column), across the readers.
  const [first, second] = await db.transaction.findMany({ where: { userId }, orderBy: { tradeDate: "asc" }, select: { id: true, payload: true, type: true } });
  await db.transaction.update({ where: { id: second.id }, data: { payload: first.payload } });
  for (const [name, read] of readers) outcomes[`decrypt failure: ${name}`] = await read();
  await db.transaction.update({ where: { id: second.id }, data: { payload: second.payload, type: "SELL" } });
  for (const [name, read] of readers) outcomes[`integrity failure: ${name}`] = await read();
  await db.transaction.update({ where: { id: second.id }, data: { type: second.type } });
  expect((await route("api/transactions/route.ts", "GET")).status).toBe(200);

  // Roll back the imports (the statement's evidence goes with it, refused first while the second
  // upload confirms it), then the account operations that change keys or sessions.
  expect((await route("api/imports/[id]/rollback/route.ts", "POST", { params: { id: batchId } })).status).toBe(200);
  outcomes["statement rollback while confirmed"] = (await route("api/imports/[id]/rollback/route.ts", "POST", { params: { id: statementBatchId } })).status;
  // An upload no import uses (the file that failed to parse after storing) is deleted; one an
  // import uses is refused, and an unknown id is not found (review 2, finding 8).
  const failedUpload = await db.rawPayload.findFirstOrThrow({ where: { user: { email: EMAIL }, replayStatus: "FAILED" }, select: { id: true } });
  outcomes["delete unimported upload"] = (await route("api/uploads/[id]/delete/route.ts", "POST", { params: { id: failedUpload.id } })).status;
  const usedUpload = await db.importBatch.findUniqueOrThrow({ where: { id: batchId }, select: { rawPayloadId: true } });
  outcomes["delete imported upload"] = (await route("api/uploads/[id]/delete/route.ts", "POST", { params: { id: usedUpload.rawPayloadId } })).status;
  outcomes["delete unknown upload"] = (await route("api/uploads/[id]/delete/route.ts", "POST", { params: { id: randomUUID() } })).status;
  expect(outcomes).toMatchObject({
    "delete unimported upload": 200,
    "delete imported upload": 409,
    "delete unknown upload": 404,
    "statement again": 200,
    "malformed upload (not compressed)": 415,
    "malformed upload (no format)": 400,
    "malformed upload (parse fails after storing)": 400,
    "upload not text": 415,
    "decompression bomb": 413,
    "oversized body": 413,
    "several accounts": 400,
    "commit body malformed": 400,
    "statement rollback while confirmed": 409
  });
  expect((await route("api/auth/password/route.ts", "POST", { json: { currentPassword: `${PASSWORD} wrong`, newPassword: NEW_PASSWORD } })).status).toBe(400);
  expect((await route("api/auth/password/route.ts", "POST", { json: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD } })).status).toBe(200);
  expect((await route("api/auth/logout-everywhere/route.ts", "POST")).status).toBe(200);
  H.jar.delete(sessionCookieName());
  expect((await route("api/auth/recover/route.ts", "POST", { json: { email: EMAIL, recoveryCode: `${firstRecovery}X`, newPassword: RECOVERED_PASSWORD } })).status).toBeGreaterThanOrEqual(400);
  expect((await route("api/auth/recover/route.ts", "POST", { json: { email: EMAIL, recoveryCode: firstRecovery, newPassword: RECOVERED_PASSWORD } })).status).toBe(401);
  const recovered = await route("api/auth/recover/route.ts", "POST", { json: { email: EMAIL, recoveryCode: reissuedRecovery, newPassword: RECOVERED_PASSWORD } });
  expect(recovered.status).toBe(200);
  secrets.add(String((await json(recovered)).recoveryCode));
  expect((await route("api/auth/logout/route.ts", "POST")).status).toBe(303);
  expect((await route("api/auth/signup/route.ts", "POST", { json: { email: EMAIL, password: PASSWORD } })).status).toBeGreaterThanOrEqual(400);
}

const consoleBefore = { ...console };

beforeAll(async () => {
  await cleanUp();
  startCapture();
  // What Next.js does at server start in production.
  register();
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
  tripwire(http, "http");
  tripwire(https, "https");
  try {
    await run();
    catalogueIds = (await db.instrument.findMany({ select: { id: true } })).map((row) => row.id);
  } finally {
    for (const restore of restorers.reverse()) restore();
    vi.unstubAllGlobals();
    Object.assign(console, consoleBefore);
  }
}, 180_000);

afterAll(async () => {
  if (process.env.LOG_CANARY_REPORT) fs.writeFileSync(process.env.LOG_CANARY_REPORT, JSON.stringify({ outcomes, escaped, escapedDetail, outbound: outbound.map((r) => `${r.method} ${r.url}`), lines: captured.length }, null, 2));
  await cleanUp();
  await db.$disconnect();
  for (const [name, value] of Object.entries(H.savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

// ---------------------------------------------------------------------------------------
// Assertions
// ---------------------------------------------------------------------------------------

const output = () => captured.join("");
const outboundText = (only: (request: (typeof outbound)[number]) => boolean = () => true) =>
  outbound.filter(only).map((r) => `${r.via} ${r.method} ${r.url}\n${r.headers}\n${r.body}`).join("\n");

describe("log canary", () => {
  it("drove every route method and page loader in src/app", async () => {
    const entries = await discover();
    expect(entries.filter((entry) => !driven.has(entry))).toEqual([]);
    expect(entries.length).toBeGreaterThanOrEqual(40);
    // Discovery reads exports: it finds the handlers the source declares, whatever their form.
    const declared = fs.readFileSync(path.join(APP, "api/market-data/links/route.ts"), "utf8").match(/export\s+(?:async\s+)?function\s+(GET|PUT)\b/g) ?? [];
    expect(entries.filter((entry) => entry.startsWith("src/app/api/market-data/links/route.ts"))).toHaveLength(declared.length);
  });

  it("captured real output and real outbound requests (positive controls)", () => {
    const events = new Set(captured.flatMap((chunk) => chunk.split("\n")).filter(Boolean).map((line) => (JSON.parse(line) as { event: string }).event));
    for (const event of ["auth.sign_up", "auth.sign_in", "ledger.follow_up", "valuation.recompute", "market_data.cron_run", "market_data.cron_refused", "market_data.open_refresh", "market_data.open_refresh_failed", "analytics.page_failed", "console.redacted", "security.origin_rejected", "listings.summary_failed"]) {
      expect(events, event).toContain(event);
    }
    expect(outbound.filter((r) => r.via === "fetch").length).toBeGreaterThan(0);
    expect(outboundText().includes(TICKER) || outboundText().includes(ISIN)).toBe(true);
    expect(escaped.length).toBeGreaterThan(0);
  });

  it("wrote only structured log lines (nothing unredacted reached stdout or stderr)", () => {
    for (const line of captured.flatMap((chunk) => chunk.split("\n")).filter(Boolean)) {
      const record = JSON.parse(line) as Record<string, unknown>;
      expect(typeof record.event, line.slice(0, 120)).toBe("string");
      expect(["info", "warn", "error"]).toContain(record.level);
    }
  });

  // One exception, and only one: an instrument's name is a shared catalogue fact that a listing
  // suggestion request carries to the model provider (WP29, docs/PRIVACY_MODEL.md rule 4). It
  // still reaches no log line and no other host; every other canary reaches no host at all.
  it.each(Object.entries(CANARY))("no canary (%s) appears in any log line or outbound request", (name, value) => {
    const sent = name === "instrumentName" ? outboundText((r) => new URL(r.url).hostname !== MODEL_HOST) : outboundText();
    expect(output()).not.toContain(value);
    expect(sent).not.toContain(value);
    expect(sent).not.toContain(encodeURIComponent(value));
  });

  it("no key bytes, cookie, recovery code, or server secret appears in any log line or outbound request", () => {
    expect(secrets.size).toBeGreaterThan(12);
    for (const secret of secrets) {
      expect(output().includes(secret)).toBe(false);
      expect(outboundText().includes(secret)).toBe(false);
    }
  });

  it("only market-data hosts were contacted, and only through fetch", () => {
    expect(outbound.filter((r) => r.via !== "fetch")).toEqual([]);
    for (const r of outbound) expect(new URL(r.url).hostname).toMatch(/^((yahoo|frankfurter|openfigi)\.example\.invalid|api\.anthropic\.com)$/);
  });

  it("the model provider's key is sent to that provider alone, and never logged", () => {
    expect(output().includes(H.secrets.model)).toBe(false);
    const toModel = outbound.filter((r) => new URL(r.url).hostname === MODEL_HOST);
    expect(toModel.length).toBeGreaterThan(0);
    for (const r of outbound) {
      const text = `${r.url}\n${r.headers}\n${r.body}`;
      if (new URL(r.url).hostname === MODEL_HOST) expect(r.body.includes(H.secrets.model)).toBe(false);
      else expect(text.includes(H.secrets.model)).toBe(false);
    }
  });

  // Review finding 12: a catalogue instrument id resolves to a name through the shared catalogue,
  // so in a request path it tells the platform's access log what this client holds.
  it("no catalogue instrument id appears in any path, query string, or rendered link", () => {
    expect(addressed.length).toBeGreaterThan(60);
    expect(addressed.some((entry) => entry.includes("/holdings/"))).toBe(true);
    expect(catalogueIds.length).toBeGreaterThan(0);
    for (const id of catalogueIds) {
      const hits = addressed.filter((entry) => entry.includes(id) || entry.includes(encodeURIComponent(id)));
      expect(hits, id).toEqual([]);
    }
  });

  it("every API response was private and never stored", () => {
    expect(responses.length).toBeGreaterThan(60);
    expect(responses.filter((r) => r.cacheControl !== "private, no-store")).toEqual([]);
  });
});
