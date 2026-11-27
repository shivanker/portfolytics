import { describe, expect, it } from "vitest";
import { RateLimiter } from "@/lib/market-data/http";
import { createOpenFigiProvider } from "@/lib/market-data/providers/openfigi";
import type { FigiJob } from "@/lib/market-data/providers/types";
import { fakeFetch, fixture, virtualClock } from "../../__tests__/fixture-helpers";

const POLICY = { timeoutMs: 1_000, retryDelaysMs: [], rateLimitDelaysMs: [], jitterMs: 0 };

function jobs(count: number): FigiJob[] {
  return Array.from({ length: count }, (_, index) => ({ idType: "ID_BB_GLOBAL", idValue: `BBG${String(index).padStart(9, "0")}` }));
}

/** Answers every job in a batch with one listing named after its id. */
function echo(url: string, init?: RequestInit) {
  void url;
  const batch = JSON.parse(String(init?.body)) as FigiJob[];
  return { status: 200, body: JSON.stringify(batch.map((job) => ({ data: [{ ticker: job.idValue, exchCode: "US", name: null, securityType: "Common Stock", marketSector: "Equity" }] }))) };
}

function provider(responses: Parameters<typeof fakeFetch>[0], apiKey?: string) {
  const fetch = fakeFetch(responses);
  const clock = virtualClock();
  const ids = createOpenFigiProvider({ baseUrl: "https://api.openfigi.com", apiKey, fetchImpl: fetch.impl, limiter: new RateLimiter(3_000, clock), policy: POLICY, clock });
  return { ids, calls: fetch.calls, clock };
}

describe("OpenFIGI adapter", () => {
  it("parses listings, an empty answer for an unknown id, in job order", async () => {
    const { ids, calls } = provider([{ status: 200, body: fixture("openfigi/mapping.json") }]);
    const result = await ids.map([
      { idType: "ID_BB_GLOBAL", idValue: "BBG000BBJQV0" },
      { idType: "ID_ISIN", idValue: "IE00BK5BQT80" },
      { idType: "ID_BB_GLOBAL", idValue: "BBG000ZZZZZZ" }
    ]);
    expect(calls[0].url).toBe("https://api.openfigi.com/v3/mapping");
    expect(calls[0].init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0].init?.body))).toEqual([
      { idType: "ID_BB_GLOBAL", idValue: "BBG000BBJQV0" },
      { idType: "ID_ISIN", idValue: "IE00BK5BQT80" },
      { idType: "ID_BB_GLOBAL", idValue: "BBG000ZZZZZZ" }
    ]);
    expect(result.results[0]).toEqual([{ ticker: "NVDA", exchCode: "US", name: "NVIDIA CORP", securityType: "Common Stock", marketSector: "Equity" }]);
    expect(result.results[1]?.map((listing) => listing.ticker)).toEqual(["VWRA", "VWRP", "VWCE", "VWCE"]);
    expect(result.results[2]).toEqual([]);
  });

  it("batches at 10 jobs without a key, spaced by the limiter", async () => {
    const { ids, calls, clock } = provider(echo);
    const result = await ids.map(jobs(23));
    expect(calls.map((call) => JSON.parse(String(call.init?.body)).length)).toEqual([10, 10, 3]);
    expect(result.results.map((listings) => listings?.[0].ticker)).toEqual(jobs(23).map((job) => job.idValue));
    expect(clock.sleeps).toEqual([3_000, 3_000]);
  });

  it("sends the key header only when configured, and batches at 100", async () => {
    const without = provider(echo);
    await without.ids.map(jobs(1));
    expect(Object.keys(without.calls[0].init?.headers as Record<string, string>)).not.toContain("X-OPENFIGI-APIKEY");

    const withKey = provider(echo, "secret-key");
    await withKey.ids.map(jobs(150));
    expect(withKey.calls).toHaveLength(2);
    expect((withKey.calls[0].init?.headers as Record<string, string>)["X-OPENFIGI-APIKEY"]).toBe("secret-key");
    expect(withKey.calls[0].url).not.toContain("secret-key");
  });

  it("returns null results for a failed batch or a per-job error, and stops on 429", async () => {
    const { ids } = provider([
      { status: 200, body: JSON.stringify([{ error: "Invalid idValue format" }, ...Array(9).fill({ warning: "No identifier found." })]) },
      { status: 500, body: "" },
      { status: 429, body: "" }
    ]);
    const result = await ids.map(jobs(35));
    expect(result.results[0]).toBeNull();
    expect(result.results[1]).toEqual([]);
    expect(result.results.slice(10).every((value) => value === null)).toBe(true);
    expect(result.rateLimited).toBe(true);
    expect(result.raw).toHaveLength(3);
    expect(result.error).toContain("HTTP 500");
  });
});
