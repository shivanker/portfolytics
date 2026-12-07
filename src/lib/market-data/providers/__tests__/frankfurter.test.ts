import { describe, expect, it } from "vitest";
import { RateLimiter } from "@/lib/market-data/http";
import { wellFormedFxRates } from "@/lib/market-data/fx";
import { createFrankfurterProvider } from "@/lib/market-data/providers/frankfurter";
import { fakeFetch, fixture, virtualClock } from "../../__tests__/fixture-helpers";

function provider(responses: Parameters<typeof fakeFetch>[0]) {
  const fetch = fakeFetch(responses);
  const clock = virtualClock();
  const fx = createFrankfurterProvider({
    baseUrl: "https://api.frankfurter.dev",
    fetchImpl: fetch.impl,
    limiter: new RateLimiter(0, clock),
    policy: { timeoutMs: 1_000, retryDelaysMs: [], rateLimitDelaysMs: [], jitterMs: 0 },
    clock
  });
  return { fx, calls: fetch.calls };
}

describe("Frankfurter adapter", () => {
  it("requests one EUR-based range with sorted ISO codes", async () => {
    const { fx, calls } = provider([{ status: 200, body: fixture("frankfurter/range.json") }]);
    await fx.fetchRange({ from: "2024-06-03", to: "2024-06-14" }, ["usd", "GBP", "CHF", "EUR"]);
    expect(calls[0].url).toBe("https://api.frankfurter.dev/v1/2024-06-03..2024-06-14?base=EUR&symbols=CHF,GBP,USD");
  });

  it("parses exact rates on ECB business days only", async () => {
    const { fx } = provider([{ status: 200, body: fixture("frankfurter/range.json") }]);
    const result = await fx.fetchRange({ from: "2024-06-03", to: "2024-06-14" }, ["GBP", "USD", "CHF"]);
    if (result.kind !== "ok") throw new Error("expected ok");
    const dates = [...new Set(result.rates.map((row) => row.date))];
    expect(dates).toEqual(["2024-06-03", "2024-06-04", "2024-06-05", "2024-06-06", "2024-06-07", "2024-06-10", "2024-06-11", "2024-06-12", "2024-06-13", "2024-06-14"]);
    expect(result.rates.filter((row) => row.date === "2024-06-03")).toEqual([
      { date: "2024-06-03", quote: "CHF", rate: "0.9772" },
      { date: "2024-06-03", quote: "GBP", rate: "0.85175" },
      { date: "2024-06-03", quote: "USD", rate: "1.0842" }
    ]);
    expect(result.missingQuotes).toEqual([]);
  });

  it("counts malformed entries instead of dropping them silently, so the answer is known to be incomplete", async () => {
    const body = JSON.stringify({
      amount: 1,
      base: "EUR",
      start_date: "2024-06-03",
      end_date: "2024-06-05",
      rates: {
        "2024-06-03": { GBP: 0.85175, USD: 1.0842 },
        "2024-06-04": { GBP: null, USD: -1, JPY: 170.1 },
        "2024-06-05": "not an object",
        "June 6": { GBP: 0.85 }
      }
    });
    const { fx } = provider([{ status: 200, body }]);
    const result = await fx.fetchRange({ from: "2024-06-03", to: "2024-06-05" }, ["GBP", "USD"]);
    if (result.kind !== "ok") throw new Error("expected ok");
    expect(result.rates).toEqual([
      { date: "2024-06-03", quote: "GBP", rate: "0.85175" },
      { date: "2024-06-03", quote: "USD", rate: "1.0842" }
    ]);
    // A missing rate, a negative rate, an unrequested quote, a non-object day, and a bad date key.
    expect(result.malformed).toBe(5);

    // An entry that names no requested currency (a bad day, an unrequested quote) may be any of them.
    expect(result.malformedQuotes).toEqual(["GBP", "USD"]);

    const clean = provider([{ status: 200, body: fixture("frankfurter/range.json") }]);
    expect(await clean.fx.fetchRange({ from: "2024-06-03", to: "2024-06-14" }, ["GBP", "USD", "CHF"])).toMatchObject({ kind: "ok", malformed: 0, malformedQuotes: [] });
  });

  it("names the currency a malformed rate belongs to, so only that currency's answer is distrusted", async () => {
    const body = JSON.stringify({
      amount: 1,
      base: "EUR",
      rates: {
        "2024-06-03": { GBP: 0.85175, USD: 1.0842 },
        "2024-06-04": { GBP: 0.8517, USD: "n/a" },
        "2024-06-05": { GBP: 0.8516, USD: 1.0851 }
      }
    });
    const { fx } = provider([{ status: 200, body }]);
    const result = await fx.fetchRange({ from: "2024-06-03", to: "2024-06-05" }, ["GBP", "USD"]);
    expect(result).toMatchObject({ kind: "ok", malformed: 1, malformedQuotes: ["USD"] });
  });

  it("takes a rate its numeric(24,10) column cannot hold exactly as that currency's malformed entry, so none of its rates are stored", async () => {
    const body = JSON.stringify({
      amount: 1,
      base: "EUR",
      rates: {
        "2024-06-03": { GBP: 0.85175, USD: 1.0842, CHF: 0.9772 },
        "2024-06-04": { GBP: 0.8517, USD: 100000000000000, CHF: "0.12345678901" },
        "2024-06-05": { GBP: 0.8516, USD: 1.0851, CHF: 0.9771 }
      }
    });
    const { fx } = provider([{ status: 200, body }]);
    const result = await fx.fetchRange({ from: "2024-06-03", to: "2024-06-05" }, ["GBP", "USD", "CHF"]);
    if (result.kind !== "ok") throw new Error("expected ok");
    expect(result).toMatchObject({ malformed: 2, malformedQuotes: ["CHF", "USD"] });
    expect(result.rates.some((row) => row.rate === "100000000000000" || row.rate === "0.12345678901")).toBe(false);
    // The answer's rates that would be stored: GBP's only.
    const kept = wellFormedFxRates(result, ["CHF", "GBP", "USD"]);
    expect([...new Set(kept.rates.map((row) => row.quote))]).toEqual(["GBP"]);
    // Fourteen integer digits and ten places still fit.
    const edge = JSON.stringify({ amount: 1, base: "EUR", rates: { "2024-06-03": { GBP: 99999999999999, USD: "0.1234567891" } } });
    const fits = await provider([{ status: 200, body: edge }]).fx.fetchRange({ from: "2024-06-03", to: "2024-06-03" }, ["GBP", "USD"]);
    expect(fits).toMatchObject({ kind: "ok", malformed: 0, rates: [{ quote: "GBP", rate: "99999999999999" }, { quote: "USD", rate: "0.1234567891" }] });
  });

  it("takes a day given as an array, even an empty one, as malformed for every requested currency", async () => {
    const days = (middle: unknown) =>
      JSON.stringify({ amount: 1, base: "EUR", rates: { "2024-06-03": { GBP: 0.85175, USD: 1.0842 }, "2024-06-04": middle, "2024-06-05": { GBP: 0.8516, USD: 1.0851 } } });
    for (const middle of [[], [0.8517, 1.0849]]) {
      const { fx } = provider([{ status: 200, body: days(middle) }]);
      const result = await fx.fetchRange({ from: "2024-06-03", to: "2024-06-05" }, ["GBP", "USD"]);
      expect(result, JSON.stringify(middle)).toMatchObject({ kind: "ok", malformed: 1, malformedQuotes: ["GBP", "USD"] });
    }
    // The whole table given as an array is not an answer at all.
    const { fx } = provider([{ status: 200, body: JSON.stringify({ amount: 1, base: "EUR", rates: [] }) }]);
    expect(await fx.fetchRange({ from: "2024-06-03", to: "2024-06-05" }, ["GBP", "USD"])).toMatchObject({ kind: "error" });
  });

  it("reports currencies the ECB does not publish", async () => {
    const { fx } = provider([{ status: 200, body: fixture("frankfurter/range-unsupported-currency.json") }]);
    const result = await fx.fetchRange({ from: "2024-06-03", to: "2024-06-05" }, ["GBP", "ARS"]);
    expect(result).toMatchObject({ kind: "ok", missingQuotes: ["ARS"] });
  });

  it("makes no request when only EUR is asked for", async () => {
    const { fx, calls } = provider([]);
    expect(await fx.fetchRange({ from: "2024-06-03", to: "2024-06-05" }, ["EUR"])).toMatchObject({ kind: "ok", rates: [] });
    expect(calls).toHaveLength(0);
  });

  it("maps HTTP failures", async () => {
    const { fx } = provider([{ status: 502, body: "" }, { status: 404, body: "{}" }, { status: 200, body: "nope" }]);
    expect(await fx.fetchRange({ from: "2024-06-03", to: "2024-06-05" }, ["GBP"])).toMatchObject({ kind: "error", retryable: true });
    expect(await fx.fetchRange({ from: "2024-06-03", to: "2024-06-05" }, ["GBP"])).toMatchObject({ kind: "error", retryable: false });
    expect(await fx.fetchRange({ from: "2024-06-03", to: "2024-06-05" }, ["GBP"])).toMatchObject({ kind: "error", retryable: false });
  });
});
