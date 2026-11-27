import { describe, expect, it } from "vitest";
import { DEFAULT_HTTP_POLICY, httpExchange, RateLimiter } from "@/lib/market-data/http";
import { fakeFetch, virtualClock } from "../../__tests__/fixture-helpers";

describe("rate limiter", () => {
  it("enforces the minimum gap between request starts and runs one at a time", async () => {
    const clock = virtualClock(1_000);
    const limiter = new RateLimiter(1_500, clock);
    const starts: number[] = [];
    let running = 0;
    let maxRunning = 0;
    const task = async () => {
      starts.push(clock.now());
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await Promise.resolve();
      running -= 1;
    };
    await Promise.all([limiter.schedule(task), limiter.schedule(task), limiter.schedule(task)]);
    expect(starts).toEqual([1_000, 2_500, 4_000]);
    expect(maxRunning).toBe(1);
  });

  it("does not wait when the gap has already passed", async () => {
    const clock = virtualClock();
    const limiter = new RateLimiter(1_500, clock);
    await limiter.schedule(async () => undefined);
    clock.advance(5_000);
    await limiter.schedule(async () => undefined);
    expect(clock.sleeps).toEqual([]);
  });

  it("keeps going after a task throws", async () => {
    const limiter = new RateLimiter(0, virtualClock());
    await expect(limiter.schedule(async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    await expect(limiter.schedule(async () => 7)).resolves.toBe(7);
  });
});

describe("httpExchange", () => {
  it("retries 5xx and network errors after 2 s and 8 s plus jitter", async () => {
    const clock = virtualClock();
    const fetch = fakeFetch([{ status: 503, body: "" }, new TypeError("fetch failed"), { status: 200, body: "ok" }]);
    const raw = await httpExchange({ fetchImpl: fetch.impl, limiter: new RateLimiter(0, clock), policy: DEFAULT_HTTP_POLICY, clock, random: () => 0.5 }, "https://x.test/");
    expect(raw).toMatchObject({ status: 200, body: "ok", attempts: 3 });
    expect(clock.sleeps).toEqual([2_500, 8_500]);
  });

  it("gives up after two retries", async () => {
    const clock = virtualClock();
    const fetch = fakeFetch([{ status: 500, body: "" }, { status: 502, body: "" }, { status: 504, body: "bad gateway" }]);
    const raw = await httpExchange({ fetchImpl: fetch.impl, limiter: new RateLimiter(0, clock), policy: DEFAULT_HTTP_POLICY, clock, random: () => 0 }, "https://x.test/");
    expect(raw).toMatchObject({ status: 504, attempts: 3 });
    expect(fetch.calls).toHaveLength(3);
  });

  it("backs off 60 s then 5 min on 429, and returns the third 429", async () => {
    const clock = virtualClock();
    const fetch = fakeFetch([{ status: 429, body: "Too Many Requests" }, { status: 429, body: "" }, { status: 429, body: "" }, { status: 200, body: "never" }]);
    const raw = await httpExchange({ fetchImpl: fetch.impl, limiter: new RateLimiter(0, clock), policy: DEFAULT_HTTP_POLICY, clock, random: () => 0 }, "https://x.test/");
    expect(raw).toMatchObject({ status: 429, attempts: 3 });
    expect(clock.sleeps).toEqual([60_000, 300_000]);
    expect(fetch.calls).toHaveLength(3);
  });

  it("recovers when a 429 clears during the back-off", async () => {
    const clock = virtualClock();
    const fetch = fakeFetch([{ status: 429, body: "" }, { status: 200, body: "ok" }]);
    const raw = await httpExchange({ fetchImpl: fetch.impl, limiter: new RateLimiter(0, clock), policy: DEFAULT_HTTP_POLICY, clock }, "https://x.test/");
    expect(raw).toMatchObject({ status: 200, attempts: 2 });
    expect(clock.sleeps).toEqual([60_000]);
  });

  it("does not retry other 4xx responses", async () => {
    const clock = virtualClock();
    const fetch = fakeFetch([{ status: 404, body: "{}" }]);
    const raw = await httpExchange({ fetchImpl: fetch.impl, limiter: new RateLimiter(0, clock), policy: DEFAULT_HTTP_POLICY, clock }, "https://x.test/");
    expect(raw).toMatchObject({ status: 404, attempts: 1 });
  });

  it("times out a hung request and reports a network error", async () => {
    const hung = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      })) as typeof fetch;
    const raw = await httpExchange(
      { fetchImpl: hung, limiter: new RateLimiter(0), policy: { timeoutMs: 20, retryDelaysMs: [], rateLimitDelaysMs: [], jitterMs: 0 } },
      "https://x.test/"
    );
    expect(raw.status).toBeNull();
    expect(raw.networkError).toMatch(/TimeoutError|abort/i);
  });
});
