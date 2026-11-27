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
