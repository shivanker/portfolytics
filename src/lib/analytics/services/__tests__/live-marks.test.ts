/**
 * The live marks pages show (WP31), from a stored build's live quotes and rates. Synthetic data.
 */
import { describe, expect, it } from "vitest";
import { newestQuote, positionLive, quoteMark, rateMark, type LiveMarks } from "@/lib/analytics/services/live";
import { D } from "@/lib/decimal";
import type { LiveFxUse, LiveQuoteUse } from "@/lib/valuation/snapshot";

const LONDON = "Europe/London";
const use: LiveQuoteUse = { instrumentId: "ins-1", quotedAt: "2026-12-07T15:42:10.000Z", sessionEnd: "2026-12-07T21:00:00.000Z", delayed: false };
const rates: LiveFxUse[] = [
  { currency: "GBP", perEuro: "0.85", quotedAt: "2026-12-07T15:41:58.000Z", sessionEnd: "2026-12-07T23:59:00.000Z" },
  { currency: "USD", perEuro: "1.0625", quotedAt: "2026-12-07T15:41:59.000Z", sessionEnd: "2026-12-07T23:59:00.000Z" }
];

describe("live marks", () => {
  it("shows a quote's time in the valuation zone, open while the request is before its session's end", () => {
    expect(quoteMark(use, LONDON, new Date("2026-12-07T16:00:00Z"))).toEqual({
      quotedAt: "2026-12-07T15:42:10.000Z",
      localDate: "2026-12-07",
      localTime: "15:42",
      sessionOpen: true,
      delayed: false
    });
    expect(quoteMark(use, LONDON, new Date("2026-12-07T21:00:00Z")).sessionOpen).toBe(false);
    expect(quoteMark({ ...use, sessionEnd: null }, LONDON, new Date("2026-12-07T16:00:00Z")).sessionOpen).toBe(false);
    expect(quoteMark(use, "Asia/Tokyo", new Date("2026-12-07T16:00:00Z"))).toMatchObject({ localDate: "2026-12-08", localTime: "00:42" });
  });

  it("gives a live rate as base per unit of the currency, at the older leg's time, only when every leg that is not EUR is live", () => {
    expect(rateMark("USD", "GBP", rates, LONDON)).toEqual({ currency: "USD", rate: D("0.85").div("1.0625").toDecimalPlaces(10).toFixed(), quotedAt: "2026-12-07T15:41:58.000Z", localTime: "15:41" });
    expect(rateMark("EUR", "GBP", rates, LONDON)).toMatchObject({ currency: "EUR", rate: "0.85" });
    expect(rateMark("USD", "EUR", rates, LONDON)).toMatchObject({ currency: "USD", rate: D(1).div("1.0625").toDecimalPlaces(10).toFixed(), quotedAt: "2026-12-07T15:41:59.000Z" });
    // Pence count as pounds; the same currency, and a currency without a live leg, are not live.
    expect(rateMark("GBX", "USD", rates, LONDON)).toMatchObject({ currency: "GBP" });
    expect(rateMark("GBX", "GBP", rates, LONDON)).toBeNull();
    expect(rateMark("CHF", "GBP", rates, LONDON)).toBeNull();
    expect(rateMark("USD", "CHF", rates, LONDON)).toBeNull();
    expect(rateMark("USD", "GBP", [], LONDON)).toBeNull();
  });

  it("summarises a scope's quotes by the newest, open or delayed when any is", () => {
    const now = new Date("2026-12-07T16:00:00Z");
    const london = quoteMark({ ...use, quotedAt: "2026-12-07T16:29:00.000Z", sessionEnd: "2026-12-07T16:30:00.000Z", delayed: true }, LONDON, new Date("2026-12-07T17:00:00Z"));
    const ny = quoteMark(use, LONDON, now);
    expect(newestQuote([])).toBeNull();
    expect(newestQuote([ny, london])).toEqual({ ...london, sessionOpen: true, delayed: true });
  });

  it("marks only an open position on the valuation date: its quote when MARKET_LIVE, its rate when converted live", () => {
    const quote = quoteMark(use, LONDON, new Date("2026-12-07T16:00:00Z"));
    const marks: LiveMarks = { quotes: new Map([["ins-1", quote]]), rate: (c) => (c === "USD" ? rateMark("USD", "GBP", rates, LONDON) : null), any: true };
    const row = { instrumentId: "ins-1", priceSource: "MARKET_LIVE" as const, priceCurrency: "USD", quantity: D(10), date: "2026-12-07" };
    expect(positionLive(marks, row, "2026-12-07")).toEqual({ liveQuote: quote, liveRate: rateMark("USD", "GBP", rates, LONDON) });
    expect(positionLive(marks, { ...row, priceSource: "MARKET" }, "2026-12-07")).toEqual({ liveRate: rateMark("USD", "GBP", rates, LONDON) });
    expect(positionLive(marks, { ...row, priceCurrency: "GBP" }, "2026-12-07")).toEqual({ liveQuote: quote });
    expect(positionLive(marks, { ...row, priceSource: "UNPRICED" }, "2026-12-07")).toEqual({});
    expect(positionLive(marks, { ...row, quantity: D(0) }, "2026-12-07")).toEqual({});
    expect(positionLive(marks, { ...row, date: "2026-12-04" }, "2026-12-07")).toEqual({});
  });
});
