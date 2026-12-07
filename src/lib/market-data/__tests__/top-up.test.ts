/**
 * The page-open top-up's rules (WP30, `decideTopUp`): what may be appended to a listing's stored
 * closes from a recent-sessions answer, and every case that falls back to the per-listing fetch.
 * Synthetic values.
 */
import { describe, expect, it } from "vitest";
import type { LocalDate } from "@/lib/analytics/types";
import { D, type Decimal } from "@/lib/decimal";
import type { RecentSessions } from "@/lib/market-data/providers/types";
import { LIVE_FX_DROPS } from "@/lib/market-data/live-fx";
import { QUOTE_DROPS } from "@/lib/market-data/quotes";
import { decideTopUp, layoutRequests, noSessionSince, refreshStatus, SUSPECT_MOVE_RATIO, type TopUpListing, type TopUpReport } from "@/lib/market-data/top-up";

const LISTING: TopUpListing = { historyTo: "2026-12-02", providerCurrencyRaw: "USD", exchangeTimezone: "America/New_York" };
const STORED: ReadonlyMap<LocalDate, Decimal> = new Map([
  ["2026-11-30", D("10.5")],
  ["2026-12-01", D("10.75")],
  ["2026-12-02", D("10.25")]
]);

function entry(overrides: Partial<RecentSessions> = {}): RecentSessions {
  return {
    symbol: "SYNA",
    meta: {
      currencyRaw: "USD",
      exchangeName: "NMS",
      exchangeTimezone: "America/New_York",
      instrumentType: "EQUITY",
      firstTradeDate: null,
      regularSessionEnd: new Date("2026-12-04T21:00:00Z")
    },
    bars: [
      { date: "2026-11-30", adjustedClose: "10.5" },
      { date: "2026-12-01", adjustedClose: "10.75" },
      { date: "2026-12-02", adjustedClose: "10.25" },
      { date: "2026-12-03", adjustedClose: "11" },
      { date: "2026-12-04", adjustedClose: "11.25" }
    ],
    nullCloseDates: [],
    openSession: null,
    quote: null,
    ...overrides
  };
}

const withBars = (bars: Array<[LocalDate, string]>) => entry({ bars: bars.map(([date, adjustedClose]) => ({ date, adjustedClose })) });
const fallbackReason = (decision: ReturnType<typeof decideTopUp>) => (decision.kind === "fallback" ? decision.reason : decision.kind);

describe("decideTopUp", () => {
  it("appends the settled sessions after the stored history, as traded, when the overlap agrees exactly", () => {
    const decision = decideTopUp(LISTING, STORED, entry());
    expect(decision.kind).toBe("append");
    if (decision.kind !== "append") return;
    expect(decision.closes.map((row) => [row.date, row.close.toFixed()])).toEqual([
      ["2026-12-03", "11"],
      ["2026-12-04", "11.25"]
    ]);
  });

  it("compares equal decimals of different scales as equal (stored closes keep ten places)", () => {
    const stored = new Map([...STORED].map(([date, close]) => [date, D(close.toFixed(10))]));
    expect(decideTopUp(LISTING, stored, entry()).kind).toBe("append");
  });

  it("finds the listing up to date when no session finished after its stored history", () => {
    expect(decideTopUp(LISTING, STORED, withBars([["2026-12-01", "10.75"], ["2026-12-02", "10.25"]]))).toEqual({ kind: "current" });
  });

  it("falls back when the answer does not carry the listing", () => {
    expect(fallbackReason(decideTopUp(LISTING, STORED, undefined))).toBe("not_in_answer");
  });

  it("falls back when the answer names no session end, so a settled session cannot be told", () => {
    expect(fallbackReason(decideTopUp(LISTING, STORED, entry({ meta: { ...entry().meta, regularSessionEnd: null } })))).toBe("session_unknown");
  });

  it("falls back on any change of currency or exchange time zone, including one stated where none was", () => {
    expect(fallbackReason(decideTopUp(LISTING, STORED, entry({ meta: { ...entry().meta, currencyRaw: "GBp" } })))).toBe("currency_differs");
    expect(fallbackReason(decideTopUp(LISTING, STORED, entry({ meta: { ...entry().meta, currencyRaw: null } })))).toBe("currency_differs");
    expect(fallbackReason(decideTopUp({ ...LISTING, providerCurrencyRaw: null }, STORED, entry()))).toBe("currency_differs");
    expect(fallbackReason(decideTopUp(LISTING, STORED, entry({ meta: { ...entry().meta, exchangeTimezone: "Europe/London" } })))).toBe("timezone_differs");
  });

  it("appends for a listing whose provider states no currency while the stored listing has none from it either", () => {
    const listing = { ...LISTING, providerCurrencyRaw: null };
    expect(decideTopUp(listing, STORED, entry({ meta: { ...entry().meta, currencyRaw: null } })).kind).toBe("append");
  });

  it("falls back when the answer does not reach back to the newest stored close", () => {
    expect(fallbackReason(decideTopUp(LISTING, STORED, withBars([["2026-12-03", "11"], ["2026-12-04", "11.25"]])))).toBe("no_overlap");
    // The stored history is older than the answer's window.
    expect(fallbackReason(decideTopUp({ ...LISTING, historyTo: "2026-11-20" }, new Map([["2026-11-20", D("9")]]), entry()))).toBe("no_overlap");
  });

  it("falls back when an overlapping day is not stored", () => {
    const stored = new Map(STORED);
    stored.delete("2026-12-01");
    expect(fallbackReason(decideTopUp(LISTING, stored, entry()))).toBe("overlap_gap");
  });

  it("falls back when any overlapping close differs at all: a split after it, a revision, or another precision", () => {
    // A 2-for-1 split after 2 Dec: the answer's earlier closes are halved.
    expect(fallbackReason(decideTopUp(LISTING, STORED, withBars([["2026-12-01", "5.375"], ["2026-12-02", "5.125"], ["2026-12-03", "5.5"]])))).toBe("overlap_mismatch");
    // Far inside the per-listing fetch's 0.5% tolerance, still not the stored close.
    expect(fallbackReason(decideTopUp(LISTING, STORED, withBars([["2026-12-02", "10.2501"], ["2026-12-03", "11"]])))).toBe("overlap_mismatch");
    // An earlier overlapping day that differs counts too.
    expect(fallbackReason(decideTopUp(LISTING, STORED, withBars([["2026-11-30", "10.6"], ["2026-12-02", "10.25"], ["2026-12-03", "11"]])))).toBe("overlap_mismatch");
  });

  it("falls back when a session after the stored history has no close, unless it is the session still open", () => {
    expect(fallbackReason(decideTopUp(LISTING, STORED, entry({ nullCloseDates: ["2026-12-03"] })))).toBe("missing_close");
    // A null close on or before the stored history is not this path's business.
    expect(decideTopUp(LISTING, STORED, entry({ nullCloseDates: ["2026-12-01"] })).kind).toBe("append");
    // The open session's null close: the earlier settled sessions are appended.
    const open = entry({
      bars: entry().bars.slice(0, 4),
      nullCloseDates: ["2026-12-04"],
      openSession: "2026-12-04"
    });
    const decision = decideTopUp(LISTING, STORED, open);
    expect(decision.kind === "append" && decision.closes.map((row) => row.date)).toEqual(["2026-12-03"]);
  });

  it("never appends the open session, and falls back on a bar dated after the session the answer names", () => {
    expect(fallbackReason(decideTopUp(LISTING, STORED, entry({ openSession: "2026-12-04" })))).toBe("unexpected_date");
    const later = withBars([["2026-12-02", "10.25"], ["2026-12-03", "11"], ["2026-12-07", "11.1"]]);
    expect(fallbackReason(decideTopUp(LISTING, STORED, later))).toBe("unexpected_date");
  });

  it("falls back on a move of the suspect ratio or more either way: an unadjusted split, or a pence slip", () => {
    const up = D("10.25").mul(SUSPECT_MOVE_RATIO).toFixed();
    expect(fallbackReason(decideTopUp(LISTING, STORED, withBars([["2026-12-02", "10.25"], ["2026-12-03", up]])))).toBe("suspect_move");
    const down = D("10.25").div(D("1.25")).toFixed();
    expect(fallbackReason(decideTopUp(LISTING, STORED, withBars([["2026-12-02", "10.25"], ["2026-12-03", down]])))).toBe("suspect_move");
    // A jump between two new sessions counts too.
    expect(fallbackReason(decideTopUp(LISTING, STORED, withBars([["2026-12-02", "10.25"], ["2026-12-03", "11"], ["2026-12-04", "1100"]])))).toBe("suspect_move");
    // Just inside the ratio is a market move.
    const near = D("10.25").mul(D("1.19")).toFixed();
    expect(decideTopUp(LISTING, STORED, withBars([["2026-12-02", "10.25"], ["2026-12-03", near]])).kind).toBe("append");
  });
});

describe("noSessionSince", () => {
  const listing = (historyTo: string, exchangeTimezone: string | null = "America/New_York") => ({ historyTo: new Date(`${historyTo}T00:00:00Z`), exchangeTimezone });

  it("skips a listing that already holds today's close, or the last weekday's at a weekend, in its exchange's zone", () => {
    // Saturday and Sunday after Friday 4 Dec.
    expect(noSessionSince(listing("2026-12-04"), new Date("2026-12-05T12:00:00Z"))).toBe(true);
    expect(noSessionSince(listing("2026-12-04"), new Date("2026-12-06T23:00:00Z"))).toBe(true);
    // Sunday 23:30 in London is Monday nowhere yet in New York, but is Monday in Tokyo.
    expect(noSessionSince(listing("2026-12-04", "Asia/Tokyo"), new Date("2026-12-06T23:30:00Z"))).toBe(false);
    // A weekday holding that day's close.
    expect(noSessionSince(listing("2026-12-03"), new Date("2026-12-03T23:00:00Z"))).toBe(true);
  });

  it("looks when a session can have finished, or when the zone is unknown", () => {
    expect(noSessionSince(listing("2026-12-03"), new Date("2026-12-04T22:00:00Z"))).toBe(false);
    expect(noSessionSince(listing("2026-12-04", null), new Date("2026-12-05T12:00:00Z"))).toBe(false);
    expect(noSessionSince(listing("2026-12-04", "Not/AZone"), new Date("2026-12-05T12:00:00Z"))).toBe(false);
    expect(noSessionSince({ historyTo: null, exchangeTimezone: "America/New_York" }, new Date())).toBe(false);
  });

  it("looks at a weekend for a listing that trades every day, once it lacks today's close", () => {
    const crypto = (historyTo: string) => ({ historyTo: new Date(`${historyTo}T00:00:00Z`), exchangeTimezone: "UTC", instrumentType: "CRYPTOCURRENCY" });
    expect(noSessionSince(crypto("2026-12-04"), new Date("2026-12-05T12:00:00Z"))).toBe(false);
    expect(noSessionSince(crypto("2026-12-05"), new Date("2026-12-05T12:00:00Z"))).toBe(true);
    expect(noSessionSince({ ...crypto("2026-12-04"), instrumentType: "EQUITY" }, new Date("2026-12-05T12:00:00Z"))).toBe(true);
  });
});

describe("refreshStatus (WP31)", () => {
  const zeros = <K extends string>(kinds: readonly K[]) => Object.fromEntries(kinds.map((k) => [k, 0])) as Record<K, number>;
  const report = (over: Partial<TopUpReport> = {}): TopUpReport => ({
    listings: 2,
    skipped: 0,
    claimed: 2,
    requests: 1,
    appended: 0,
    rowsWritten: 0,
    current: 2,
    fallbacks: [],
    fallbackRun: null,
    fx: null,
    rateLimited: false,
    budgetExhausted: false,
    changedMarketSymbolIds: [],
    quotes: [{ fetchId: "fetch-1", fetchedAt: new Date("2026-12-07T15:42:30Z"), quotes: new Map() }],
    fallbacksDeferred: 0,
    quotesStored: 2,
    quotesChanged: 0,
    quoteDrops: zeros(QUOTE_DROPS),
    pairs: 1,
    pairsClaimed: 1,
    ratesStored: 1,
    ratesChanged: 0,
    rateDrops: zeros(LIVE_FX_DROPS),
    ...over
  });

  it("is DISABLED without market data, and RATE_LIMITED on the provider's refusal whatever else happened", () => {
    expect(refreshStatus(null)).toBe("DISABLED");
    expect(refreshStatus(report({ rateLimited: true, quotesChanged: 3 }))).toBe("RATE_LIMITED");
  });

  it("is UPDATED when a close, a quote, a live rate, or a daily rate moved", () => {
    expect(refreshStatus(report({ changedMarketSymbolIds: ["mkt-1"] }))).toBe("UPDATED");
    expect(refreshStatus(report({ quotesChanged: 1 }))).toBe("UPDATED");
    expect(refreshStatus(report({ ratesChanged: 1 }))).toBe("UPDATED");
    expect(refreshStatus(report({ fx: { rowsWritten: 3 } as TopUpReport["fx"] }))).toBe("UPDATED");
  });

  it("is NOTHING_NEW when answers came and nothing moved, or nothing was due (a press inside the gap)", () => {
    expect(refreshStatus(report())).toBe("NOTHING_NEW");
    expect(refreshStatus(report({ claimed: 0, requests: 0, quotes: [], pairsClaimed: 0, skipped: 2 }))).toBe("NOTHING_NEW");
  });

  it("is FAILED when requests were made and nothing answered", () => {
    expect(refreshStatus(report({ quotes: [], quotesStored: 0, ratesStored: 0 }))).toBe("FAILED");
  });
});

describe("layoutRequests (WP31)", () => {
  const names = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${String(i + 1).padStart(2, "0")}`);

  it("puts every row-less pair beside a claimable slot when twenty or more of them come with a few listings", () => {
    const listings = names("L", 3);
    const rowless = names("P", 25);
    const groups = layoutRequests(listings, rowless, 20);
    expect(groups).toHaveLength(2);
    for (const group of groups) {
      expect(group.length).toBeLessThanOrEqual(20);
      expect(group.some((slot) => slot.startsWith("L"))).toBe(true);
    }
    expect(groups.flat().filter((slot) => slot.startsWith("P")).sort()).toEqual(rowless);
    expect(groups.flat().filter((slot) => slot.startsWith("L"))).toEqual(listings);
  });

  it("forms no request of row-less pairs alone, and none at all without a claimable slot", () => {
    expect(layoutRequests([], names("P", 25), 20)).toEqual([]);
    // One listing and forty pairs: one request, the listing and nineteen pairs; the rest wait.
    const one = layoutRequests(["L01"], names("P", 40), 20);
    expect(one).toEqual([["L01", ...names("P", 19)]]);
  });

  it("keeps the claimable slots in order, in as few requests as hold them (WP30's chunks without row-less pairs), and fills spare places", () => {
    expect(layoutRequests(names("L", 45), [], 20).map((g) => g.length)).toEqual([20, 20, 5]);
    expect(layoutRequests(names("L", 23), [], 20).map((g) => g.length)).toEqual([20, 3]);
    // A row-less pair that does not fit beside twenty: a second request around the last claimable slot.
    expect(layoutRequests(names("L", 20), names("P", 1), 20)).toEqual([[...names("L", 19), "P01"], ["L20"]]);
    expect(layoutRequests(names("L", 5), names("P", 2), 20)).toEqual([[...names("L", 5), "P01", "P02"]]);
    expect(layoutRequests(names("L", 45), [], 20).flat()).toEqual(names("L", 45));
  });

  it("turns which row-less pairs get the spare places from one offset to the next, so a pair past the first nineteen is reached", () => {
    const rowless = names("P", 25);
    const pairsAt = (offset: number) => layoutRequests(["L01"], rowless, 20, offset).flat().filter((slot) => slot.startsWith("P"));
    expect(pairsAt(0)).toEqual(names("P", 19));
    // The next offset starts where the last left off, wrapping round.
    expect(pairsAt(1)).toEqual([...rowless.slice(19), ...rowless.slice(0, 13)]);
    expect(new Set([...pairsAt(0), ...pairsAt(1)])).toEqual(new Set(rowless));
    // Successive offsets reach every pair, whatever the first one is.
    for (const start of [7, 1_234_567]) expect(new Set([...pairsAt(start), ...pairsAt(start + 1)]).size).toBe(25);
    // Every request still holds its claimable slot first and at most twenty slots.
    expect(layoutRequests(["L01"], rowless, 20, 3)[0][0]).toBe("L01");
  });

  it("is the earlier layout whatever the offset when there are no row-less pairs or room for all of them", () => {
    for (const offset of [0, 1, 29_000_000]) {
      expect(layoutRequests(names("L", 45), [], 20, offset)).toEqual(layoutRequests(names("L", 45), [], 20));
      expect(layoutRequests(names("L", 3), names("P", 25), 20, offset)).toEqual(layoutRequests(names("L", 3), names("P", 25), 20));
      expect(layoutRequests(names("L", 20), names("P", 1), 20, offset)).toEqual([[...names("L", 19), "P01"], ["L20"]]);
    }
  });
});
