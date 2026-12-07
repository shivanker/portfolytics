/**
 * WP31's pure market-data rules: the refresh gaps, how a provider quote becomes a `MarketQuote`
 * row, and how a pair's answer becomes a `LiveFxRate` row. Synthetic data only.
 */
import { describe, expect, it } from "vitest";
import type { ProviderQuote } from "@/lib/market-data/providers/types";
import { LIVE_MANUAL_GAP_MS, LIVE_OPEN_GAP_MS, liveDue, liveGapMs } from "@/lib/market-data/live-gaps";
import { fxPairSymbol, liveFxRow, pairCurrency, type LiveFxWrite } from "@/lib/market-data/live-fx";
import { newestPerKey, QUOTE_CLOCK_SKEW_MS, quoteRow, storedProviderPrice, type QuoteWrite } from "@/lib/market-data/quotes";

const NOW = new Date("2026-12-07T15:42:30Z");

describe("the refresh gaps", () => {
  it("asks again after five minutes on page open and after one on a press of refresh", () => {
    expect(LIVE_OPEN_GAP_MS).toBe(5 * 60_000);
    expect(LIVE_MANUAL_GAP_MS).toBe(60_000);
    expect(liveGapMs("open")).toBe(LIVE_OPEN_GAP_MS);
    expect(liveGapMs("manual")).toBe(LIVE_MANUAL_GAP_MS);
    const ago = (ms: number) => new Date(NOW.getTime() - ms);
    expect(liveDue(null, NOW, "open")).toBe(true);
    expect(liveDue(ago(LIVE_OPEN_GAP_MS - 1), NOW, "open")).toBe(false);
    expect(liveDue(ago(LIVE_OPEN_GAP_MS), NOW, "open")).toBe(true);
    expect(liveDue(ago(LIVE_MANUAL_GAP_MS - 1), NOW, "manual")).toBe(false);
    expect(liveDue(ago(LIVE_MANUAL_GAP_MS), NOW, "manual")).toBe(true);
    // Two minutes ago: not due on open, due on refresh.
    expect(liveDue(ago(120_000), NOW, "open")).toBe(false);
    expect(liveDue(ago(120_000), NOW, "manual")).toBe(true);
  });

  it("treats a time slightly in the future as another request's claim, and one far in the future as a wrong clock", () => {
    const ahead = (ms: number) => new Date(NOW.getTime() + ms);
    expect(liveDue(ahead(1_000), NOW, "open")).toBe(false);
    expect(liveDue(ahead(LIVE_OPEN_GAP_MS), NOW, "open")).toBe(false);
    expect(liveDue(ahead(LIVE_OPEN_GAP_MS + 1), NOW, "open")).toBe(true);
    expect(liveDue(ahead(LIVE_MANUAL_GAP_MS + 1), NOW, "manual")).toBe(true);
  });
});

function answer(over: Partial<ProviderQuote> = {}): ProviderQuote {
  return {
    price: "103.25",
    priceHint: 2,
    currencyRaw: "USD",
    quotedAt: new Date("2026-12-07T15:42:10Z"),
    sessionStart: new Date("2026-12-07T14:30:00Z"),
    sessionEnd: new Date("2026-12-07T21:00:00Z"),
    exchangeTimezone: "America/New_York",
    ...over
  };
}

function write(quote: ProviderQuote, fetchedAt = NOW): QuoteWrite {
  return { marketSymbolId: "mkt-syn", quote, fetchedAt, fetchId: "fetch-1" };
}

describe("a provider quote as a stored quote", () => {
  it("keeps the price, the provider's currency text, the trade time, and the session's exchange-local date", () => {
    const result = quoteRow(write(answer()), null);
    if (!("row" in result)) throw new Error(`dropped: ${result.dropped}`);
    expect(result.row).toMatchObject({ marketSymbolId: "mkt-syn", currencyRaw: "USD", sessionDate: "2026-12-07", delayed: false, fetchId: "fetch-1" });
    expect(result.row.price.toFixed()).toBe("103.25");
    expect(result.row.quotedAt).toEqual(new Date("2026-12-07T15:42:10Z"));
    expect(result.row.sessionEnd).toEqual(new Date("2026-12-07T21:00:00Z"));
  });

  it("cleans the price as closes are, and refuses one that is not positive, finite, and storable", () => {
    expect(storedProviderPrice("103.2500000001", 2)?.toFixed()).toBe("103.25");
    // Seven significant digits, as a float32 close is recovered.
    expect(storedProviderPrice("0.0123456789", 6)?.toFixed()).toBe("0.01234568");
    expect(storedProviderPrice("120.99800109863281", 2)?.toFixed()).toBe("120.998");
    for (const bad of ["0", "-1", "NaN", "Infinity", "abc", "1e14", ""]) expect(storedProviderPrice(bad, 2), bad).toBeNull();
    expect(quoteRow(write(answer({ price: "0" })), null)).toEqual({ dropped: "BAD_PRICE" });
  });

  it("uses the listing's stored zone when the answer names none, and drops the quote with neither", () => {
    const noZone = answer({ exchangeTimezone: null });
    expect("row" in quoteRow(write(noZone), "America/New_York")).toBe(true);
    expect(quoteRow(write(noZone), null)).toEqual({ dropped: "NO_TIME_ZONE" });
    expect(quoteRow(write(answer({ exchangeTimezone: "Not/AZone" })), "Also/Wrong")).toEqual({ dropped: "NO_TIME_ZONE" });
  });

  it("needs the session's end, and a trade in that session, named by its start's date", () => {
    expect(quoteRow(write(answer({ sessionEnd: null })), null)).toEqual({ dropped: "NO_SESSION" });
    // Before today's open the period is today's session while the price is Friday's (whose close is stored).
    const mondayMorning = answer({ quotedAt: new Date("2026-12-04T21:00:01Z") });
    expect(quoteRow(write(mondayMorning, new Date("2026-12-07T13:00:00Z")), null)).toEqual({ dropped: "OTHER_SESSION" });
    // A late report after the close stays on its session.
    const late = answer({ quotedAt: new Date("2026-12-07T21:00:05Z"), sessionEnd: new Date("2026-12-07T21:00:00Z") });
    expect("row" in quoteRow(write(late, new Date("2026-12-07T21:05:00Z")), null)).toBe(true);
    // A session that ends on the next local date keeps its start's date, as the parser names it:
    // 17:00 Monday to 16:00 Tuesday in Chicago, traded at 21:00 Monday.
    const overnight = answer({
      exchangeTimezone: "America/Chicago",
      sessionStart: new Date("2026-12-07T23:00:00Z"),
      sessionEnd: new Date("2026-12-08T22:00:00Z"),
      quotedAt: new Date("2026-12-08T03:00:00Z")
    });
    expect(quoteRow(write(overnight, new Date("2026-12-08T03:01:00Z")), null)).toMatchObject({ row: { sessionDate: "2026-12-07" } });
    const after = answer({ ...overnight, quotedAt: new Date("2026-12-08T21:30:00Z") });
    expect(quoteRow(write(after, new Date("2026-12-08T21:31:00Z")), null)).toMatchObject({ row: { sessionDate: "2026-12-07" } });
    // Without a stated start the period is taken to start a day before its end, as the parser takes it.
    expect(quoteRow(write(answer({ sessionStart: null }), NOW), null)).toMatchObject({ row: { sessionDate: "2026-12-06" } });
    // A trade a day and the settle time after the period's start is not that session's.
    expect(quoteRow(write(answer({ quotedAt: new Date("2026-12-08T14:50:00Z") }), new Date("2026-12-08T14:51:00Z")), null)).toEqual({ dropped: "OTHER_SESSION" });
    expect("row" in quoteRow(write(answer({ quotedAt: new Date("2026-12-08T14:49:59Z") }), new Date("2026-12-08T14:51:00Z")), null)).toBe(true);
  });

  it("refuses a trade more than the clock skew after its fetch", () => {
    const fetchedAt = new Date("2026-12-07T15:30:00Z");
    expect("row" in quoteRow(write(answer({ quotedAt: new Date(fetchedAt.getTime() + QUOTE_CLOCK_SKEW_MS) }), fetchedAt), null)).toBe(true);
    expect(quoteRow(write(answer({ quotedAt: new Date(fetchedAt.getTime() + QUOTE_CLOCK_SKEW_MS + 1) }), fetchedAt), null)).toEqual({ dropped: "FUTURE_TIME" });
  });

  it("marks a quote delayed when fetched ten minutes or more after its trade while its session is open", () => {
    const trade = new Date("2026-12-07T15:30:00Z");
    const at = (ms: number) => quoteRow(write(answer({ quotedAt: trade }), new Date(trade.getTime() + ms)), null);
    expect(at(10 * 60_000 - 1)).toMatchObject({ row: { delayed: false } });
    expect(at(10 * 60_000)).toMatchObject({ row: { delayed: true } });
    // After the session's end a quiet quote is the last trade, not a delayed one.
    const close = answer({ quotedAt: new Date("2026-12-07T20:59:58Z") });
    expect(quoteRow(write(close, new Date("2026-12-07T22:30:00Z")), null)).toMatchObject({ row: { delayed: false } });
  });

  it("keeps the newest trade per key, and of two equal trades the later write", () => {
    const rows = [
      { key: "b", quotedAt: new Date("2026-12-07T15:00:00Z"), n: 1 },
      { key: "a", quotedAt: new Date("2026-12-07T15:00:00Z"), n: 2 },
      { key: "a", quotedAt: new Date("2026-12-07T14:00:00Z"), n: 3 },
      { key: "b", quotedAt: new Date("2026-12-07T15:00:00Z"), n: 4 }
    ];
    expect(newestPerKey(rows, (r) => r.key).map((r) => r.n)).toEqual([2, 4]);
  });
});

function pair(over: Partial<ProviderQuote> = {}, quote = "USD", fetchedAt = NOW): LiveFxWrite {
  return {
    quote,
    answer: {
      price: "1.0563",
      priceHint: 4,
      currencyRaw: quote,
      quotedAt: new Date("2026-12-07T15:41:59Z"),
      sessionStart: new Date("2026-12-07T00:00:00Z"),
      sessionEnd: new Date("2026-12-07T23:59:00Z"),
      exchangeTimezone: "Europe/London",
      ...over
    },
    fetchedAt,
    fetchId: "fetch-1"
  };
}

describe("a pair's answer as a stored live rate", () => {
  it("names each major currency's pair against the euro, and never the euro or pence", () => {
    expect(fxPairSymbol("USD")).toBe("EURUSD=X");
    expect(fxPairSymbol("GBP")).toBe("EURGBP=X");
    for (const bad of ["EUR", "GBX", "GBp", "usd", "US", "USDX", "US$"]) expect(() => fxPairSymbol(bad), bad).toThrow();
    expect(pairCurrency("EURUSD=X")).toBe("USD");
    expect(pairCurrency("EURGBX=X")).toBeNull();
    expect(pairCurrency("USD=X")).toBeNull();
    expect(pairCurrency("SYNA")).toBeNull();
  });

  it("keeps the rate as units of the currency per euro, with its trade time and day's end", () => {
    const result = liveFxRow(pair());
    if (!("row" in result)) throw new Error(`dropped: ${result.dropped}`);
    expect(result.row.rate.toFixed()).toBe("1.0563");
    expect(result.row).toMatchObject({ quote: "USD", quotedAt: new Date("2026-12-07T15:41:59Z"), sessionEnd: new Date("2026-12-07T23:59:00Z"), fetchId: "fetch-1" });
  });

  it("drops an answer in another currency (or none), a bad price, no day's end, another day's tick, or a future trade", () => {
    expect(liveFxRow(pair({ currencyRaw: null }))).toEqual({ dropped: "WRONG_CURRENCY" });
    expect(liveFxRow(pair({ currencyRaw: "EUR" }))).toEqual({ dropped: "WRONG_CURRENCY" });
    expect(liveFxRow(pair({ price: "-1" }))).toEqual({ dropped: "BAD_PRICE" });
    expect(liveFxRow(pair({ sessionEnd: null }))).toEqual({ dropped: "NO_SESSION" });
    // A stray Saturday tick whose day is still Friday's.
    expect(liveFxRow(pair({ quotedAt: new Date("2026-12-05T06:00:00Z"), sessionEnd: new Date("2026-12-04T23:59:00Z") }, "USD", new Date("2026-12-05T06:01:00Z")))).toEqual({ dropped: "OTHER_SESSION" });
    expect(liveFxRow(pair({ quotedAt: new Date(NOW.getTime() + QUOTE_CLOCK_SKEW_MS + 1) }))).toEqual({ dropped: "FUTURE_TIME" });
  });
});

describe("a provider time that is not a usable instant (WP31)", () => {
  // Finite, but past JavaScript's date range (1e20 seconds) or past year 9999.
  const outOfRange = new Date(1e20 * 1_000);
  const year10000 = new Date("+010000-01-01T00:00:00Z");

  it("drops a quote whose trade time is unusable by itself, and needs a usable session end", () => {
    expect(Number.isNaN(outOfRange.getTime())).toBe(true);
    expect(quoteRow(write(answer({ quotedAt: outOfRange })), null)).toEqual({ dropped: "BAD_TIME" });
    expect(quoteRow(write(answer({ quotedAt: year10000 })), null)).toEqual({ dropped: "BAD_TIME" });
    expect(quoteRow(write(answer({ sessionEnd: outOfRange })), null)).toEqual({ dropped: "NO_SESSION" });
    expect(quoteRow(write(answer({ sessionEnd: year10000 })), null)).toEqual({ dropped: "NO_SESSION" });
    // An unusable period start counts as none: the period is the day before its end.
    expect(quoteRow(write(answer({ sessionStart: outOfRange })), null)).toEqual(quoteRow(write(answer({ sessionStart: null })), null));
  });

  it("drops a pair's answer whose trade time or day's end is unusable", () => {
    expect(liveFxRow(pair({ quotedAt: outOfRange }))).toEqual({ dropped: "BAD_TIME" });
    expect(liveFxRow(pair({ quotedAt: year10000 }))).toEqual({ dropped: "BAD_TIME" });
    expect(liveFxRow(pair({ sessionEnd: outOfRange }))).toEqual({ dropped: "NO_SESSION" });
  });
});
