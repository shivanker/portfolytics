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

  it("stops reading a body past its byte limit and does not retry it", async () => {
    const clock = virtualClock();
    const client = { limiter: new RateLimiter(0, clock), policy: DEFAULT_HTTP_POLICY, clock };
    const long = fakeFetch([{ status: 200, body: "x".repeat(5_000) }]);
    const raw = await httpExchange({ ...client, fetchImpl: long.impl }, "https://x.test/", {}, { maxBodyBytes: 1_024 });
    expect(raw).toMatchObject({ status: 200, body: null, bodyTooLarge: true, attempts: 1 });
    expect(long.calls).toHaveLength(1);
    // Exactly at the limit (in bytes, not characters: "é" is two) is read whole.
    const exact = fakeFetch([{ status: 200, body: "é".repeat(512) }]);
    const read = await httpExchange({ ...client, fetchImpl: exact.impl }, "https://x.test/", {}, { maxBodyBytes: 1_024 });
    expect(read.body).toBe("é".repeat(512));
    expect(read.bodyTooLarge).toBeUndefined();
    // A declared length past the limit is refused before reading.
    const declared = (async () => new Response("small", { status: 200, headers: { "content-length": "999999" } })) as unknown as typeof fetch;
    expect(await httpExchange({ ...client, fetchImpl: declared }, "https://x.test/", {}, { maxBodyBytes: 1_024 })).toMatchObject({ body: null, bodyTooLarge: true });
  });

  it("passes the redirect mode through and returns a 3xx as is, without following or retrying it", async () => {
    const clock = virtualClock();
    const fetch = fakeFetch([{ status: 302, body: "" }]);
    const raw = await httpExchange({ fetchImpl: fetch.impl, limiter: new RateLimiter(0, clock), policy: DEFAULT_HTTP_POLICY, clock }, "https://x.test/", { redirect: "manual" });
    expect(raw).toMatchObject({ status: 302, attempts: 1 });
    expect(fetch.calls).toHaveLength(1);
    expect(fetch.calls[0].init?.redirect).toBe("manual");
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
