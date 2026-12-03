/**
 * Shared HTTP policy for market-data providers (TECH_PLAN 2.2): one request at a time per
 * provider with a minimum gap, a per-attempt timeout, retries for transport errors and 5xx,
 * and a long back-off on 429. Nothing here logs headers, so an API key never reaches logs.
 */
import type { RawExchange } from "@/lib/market-data/providers/types";

export type Sleep = (ms: number) => Promise<void>;
export type Clock = { now: () => number; sleep: Sleep };

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
};

export type HttpPolicy = {
  /** Per attempt, covering the response body. */
  timeoutMs: number;
  /** Waits before each retry of a transport error or 5xx; its length is the retry count. */
  retryDelaysMs: number[];
  /** Waits before each retry of a 429; one more 429 after these gives up. */
  rateLimitDelaysMs: number[];
  /** Up to this much random delay is added to each retry wait. */
  jitterMs: number;
};

/** Worker and CLI policy: 15 s timeout, retries after 2 s and 8 s, 429 back-off 60 s then 5 min. */
export const DEFAULT_HTTP_POLICY: HttpPolicy = {
  timeoutMs: 15_000,
  retryDelaysMs: [2_000, 8_000],
  rateLimitDelaysMs: [60_000, 300_000],
  jitterMs: 1_000
};

/** For request-scoped callers (the admin link route): no long 429 waits. */
export const INTERACTIVE_HTTP_POLICY: HttpPolicy = {
  timeoutMs: 15_000,
  retryDelaysMs: [2_000],
  rateLimitDelaysMs: [],
  jitterMs: 500
};

/** Raised by orchestrators when a provider is still rate limiting after the back-off. */
export class RateLimitedAbort extends Error {
  constructor(readonly provider: string, message = `${provider} is rate limiting; the rest of this run waits for the next window`) {
    super(message);
    this.name = "RateLimitedAbort";
  }
}

/**
 * Serial limiter: one task runs at a time, and each task starts at least `minIntervalMs`
 * after the previous one started.
 */
export class RateLimiter {
  private tail: Promise<unknown> = Promise.resolve();
  private lastStart: number | null = null;

  constructor(readonly minIntervalMs: number, private readonly clock: Clock = realClock) {}

  schedule<T>(task: () => Promise<T>): Promise<T> {
    const run = async () => {
      if (this.lastStart !== null) {
        const wait = this.lastStart + this.minIntervalMs - this.clock.now();
        if (wait > 0) await this.clock.sleep(wait);
      }
      this.lastStart = this.clock.now();
      return task();
    };
    const result = this.tail.then(run, run);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

export type HttpClient = {
  fetchImpl: typeof fetch;
  limiter: RateLimiter;
  policy: HttpPolicy;
  clock?: Clock;
  random?: () => number;
};

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    const causeText = cause instanceof Error ? `: ${cause.message}` : "";
    return `${error.name}: ${error.message}${causeText}`;
  }
  return String(error);
}

/** Per-request limits beyond the policy. */
export type ExchangeLimits = {
  /**
   * The most response-body bytes read (after content decoding). A longer body is not read to
   * its end: the exchange comes back with `body: null` and `bodyTooLarge: true`, and is not
   * retried.
   */
  maxBodyBytes?: number;
};

/** Reads a response body, stopping once it passes `maxBytes`. */
async function readBody(response: Response, maxBytes: number | undefined): Promise<{ body: string | null; tooLarge: boolean }> {
  if (maxBytes === undefined) return { body: await response.text(), tooLarge: false };
  const declared = Number(response.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return { body: null, tooLarge: true };
  }
  if (!response.body) return { body: "", tooLarge: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { body: null, tooLarge: true };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { body: new TextDecoder().decode(bytes), tooLarge: false };
}

/**
 * Performs one logical request under the policy and returns the final exchange. A 429 that
 * outlasts the back-off, or a transport error or 5xx that outlasts the retries, is returned
 * as is; callers map it to their result type. Never throws for HTTP or transport failures.
 * `init.redirect` is passed through: with "manual" a redirect comes back as its own 3xx
 * exchange (never retried), and nothing is requested from the location it names.
 */
export async function httpExchange(client: HttpClient, url: string, init: RequestInit = {}, limits: ExchangeLimits = {}): Promise<RawExchange> {
  const clock = client.clock ?? realClock;
  const random = client.random ?? Math.random;
  const { policy } = client;
  let attempts = 0;
  let retries = 0;
  let rateLimitWaits = 0;

  for (;;) {
    attempts += 1;
    const exchange = await client.limiter.schedule(async (): Promise<RawExchange> => {
      const startedAt = new Date(clock.now());
      const started = clock.now();
      try {
        const response = await client.fetchImpl(url, { ...init, signal: AbortSignal.timeout(policy.timeoutMs) });
        const { body, tooLarge } = await readBody(response, limits.maxBodyBytes);
        return { url, status: response.status, body, startedAt, durationMs: clock.now() - started, attempts, ...(tooLarge ? { bodyTooLarge: true as const } : {}) };
      } catch (error) {
        return {
          url,
          status: null,
          body: null,
          startedAt,
          durationMs: clock.now() - started,
          attempts,
          networkError: errorMessage(error)
        };
      }
    });

    if (exchange.status === 429) {
      if (rateLimitWaits < policy.rateLimitDelaysMs.length) {
        await clock.sleep(policy.rateLimitDelaysMs[rateLimitWaits]);
        rateLimitWaits += 1;
        continue;
      }
      return exchange;
    }
    if (exchange.status === null || exchange.status >= 500) {
      if (retries < policy.retryDelaysMs.length) {
        await clock.sleep(policy.retryDelaysMs[retries] + Math.floor(random() * policy.jitterMs));
        retries += 1;
        continue;
      }
      return exchange;
    }
    return exchange;
  }
}
