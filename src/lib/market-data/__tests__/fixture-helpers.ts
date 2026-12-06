/** Test-only helpers: recorded provider fixtures and a fetch double. No network. */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { RawExchange } from "@/lib/market-data/providers/types";

export function fixture(relative: string): string {
  return readFileSync(path.resolve(process.cwd(), "tests/fixtures/market-data", relative), "utf8");
}

export function rawExchange(body: string | null, status: number | null = 200, url = "https://example.test/"): RawExchange {
  return { url, status, body, startedAt: new Date("2026-11-21T00:00:00Z"), durationMs: 1, attempts: 1 };
}

export type RecordedCall = { url: string; init: RequestInit | undefined };

/** A fetch double that answers from a queue (or a function) and records every call. */
export function fakeFetch(responses: Array<{ status: number; body: string } | Error> | ((url: string, init?: RequestInit) => { status: number; body: string })) {
  const calls: RecordedCall[] = [];
  const queue = Array.isArray(responses) ? [...responses] : null;
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    const next = queue ? queue.shift() : (responses as (url: string, init?: RequestInit) => { status: number; body: string })(url, init);
    if (!next) throw new Error(`No fake response left for ${url}`);
    if (next instanceof Error) throw next;
    return new Response(next.body, { status: next.status });
  }) as typeof fetch;
  return { impl, calls };
}

/** A clock whose sleep advances virtual time instantly, recording each wait. */
export function virtualClock(start = 0) {
  let now = start;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => now,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    },
    advance: (ms: number) => {
      now += ms;
    }
  };
}

/** One synthetic listing in a spark answer (`/v7/finance/spark`): the shape the provider answered on 2026-12-06, synthetic values. */
export type SparkListing = {
  symbol: string;
  currency?: string | null;
  timeZone?: string;
  /** Session dates, each stamped at the session's open (UTC `openUtc`). */
  days: string[];
  closes: Array<number | null>;
  /** The current trading period's regular session (ISO instants); omitted, the answer names none. */
  session?: { start: string; end: string } | null;
  /** The regular-market quote. */
  price?: number;
  priceTime?: string;
  priceHint?: number;
  openUtc?: string;
};

export function sparkEntry(listing: SparkListing): Record<string, unknown> {
  const openUtc = listing.openUtc ?? "14:30:00";
  const seconds = (iso: string) => Math.floor(Date.parse(iso) / 1_000);
  const meta: Record<string, unknown> = {
    symbol: listing.symbol,
    exchangeName: "NMS",
    instrumentType: "EQUITY",
    exchangeTimezoneName: listing.timeZone ?? "America/New_York",
    priceHint: listing.priceHint ?? 2,
    dataGranularity: "1d",
    range: "5d"
  };
  if (listing.currency !== null) meta.currency = listing.currency ?? "USD";
  if (listing.price !== undefined) meta.regularMarketPrice = listing.price;
  if (listing.priceTime) meta.regularMarketTime = seconds(listing.priceTime);
  if (listing.session) meta.currentTradingPeriod = { regular: { start: seconds(listing.session.start), end: seconds(listing.session.end), timezone: "EST", gmtoffset: -18000 } };
  return {
    symbol: listing.symbol,
    response: [{ meta, timestamp: listing.days.map((day) => seconds(`${day}T${openUtc}Z`)), indicators: { quote: [{ close: listing.closes }] } }]
  };
}

export function sparkBody(listings: SparkListing[]): string {
  return JSON.stringify({ spark: { result: listings.map(sparkEntry), error: null } });
}
