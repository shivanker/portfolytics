import { MarketLinkStatus } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { needsAttention, reviewStateOf, type ReviewStateInput } from "@/lib/listings/review-state";

const link = (status: MarketLinkStatus, priceCheckPassed: boolean | null = true) => ({ status, priceCheckPassed });
const input = (overrides: Partial<ReviewStateInput>): ReviewStateInput => ({ choice: null, link: link(MarketLinkStatus.RESOLVED), listingUsable: true, userCheck: "PASSED", ...overrides });

describe("the To review rule", () => {
  it("1: the user's NO_MARKET_DATA choice is a ledger price, whatever the link", () => {
    for (const status of Object.values(MarketLinkStatus)) {
      expect(reviewStateOf(input({ choice: { kind: "NO_MARKET_DATA", listingStored: false }, link: link(status) }))).toEqual({ state: "NO_MARKET_PRICE", reason: null });
    }
    expect(reviewStateOf(input({ choice: { kind: "NO_MARKET_DATA", listingStored: false }, link: null }))).toEqual({ state: "NO_MARKET_PRICE", reason: null });
  });

  it("2: a chosen listing is the user's choice, flagged when their trades disagree, and to review when it is not stored", () => {
    const chosen = { kind: "LISTING" as const, listingStored: true };
    expect(reviewStateOf(input({ choice: chosen, userCheck: "PASSED" }))).toEqual({ state: "CHOSEN", reason: null });
    expect(reviewStateOf(input({ choice: chosen, userCheck: "NOT_CHECKED", link: link(MarketLinkStatus.UNRESOLVED) }))).toEqual({ state: "CHOSEN", reason: null });
    expect(reviewStateOf(input({ choice: chosen, userCheck: "FAILED" }))).toEqual({ state: "CHOSEN", reason: "CHOSEN_LISTING_DISAGREES" });
    expect(reviewStateOf(input({ choice: chosen, userCheck: null, listingUsable: false, link: null }))).toEqual({ state: "CHOSEN", reason: null });
    expect(reviewStateOf(input({ choice: { kind: "LISTING", listingStored: false }, userCheck: null, listingUsable: false }))).toEqual({ state: "TO_REVIEW", reason: "CHOSEN_LISTING_MISSING" });
  });

  it("3: no shared link yet is pending", () => {
    expect(reviewStateOf(input({ link: null, userCheck: null, listingUsable: false }))).toEqual({ state: "PENDING", reason: null });
  });

  it("4: an admin's NO_MARKET_DATA link is a ledger price", () => {
    expect(reviewStateOf(input({ link: link(MarketLinkStatus.NO_MARKET_DATA, null), userCheck: null, listingUsable: false }))).toEqual({ state: "NO_MARKET_PRICE", reason: null });
  });

  it("5: an unresolved or failed shared link wants a look", () => {
    expect(reviewStateOf(input({ link: link(MarketLinkStatus.UNRESOLVED, null), userCheck: null, listingUsable: false }))).toEqual({ state: "TO_REVIEW", reason: "NO_LISTING" });
    expect(reviewStateOf(input({ link: link(MarketLinkStatus.PRICE_CHECK_FAILED, false), userCheck: null, listingUsable: false }))).toEqual({ state: "TO_REVIEW", reason: "PRICE_CHECK_FAILED" });
  });

  it("6: a usable link whose listing has no closes or currency wants a look", () => {
    for (const status of [MarketLinkStatus.RESOLVED, MarketLinkStatus.RESOLVED_UNVERIFIED, MarketLinkStatus.MANUAL]) {
      expect(reviewStateOf(input({ link: link(status), listingUsable: false, userCheck: null }))).toEqual({ state: "TO_REVIEW", reason: "LISTING_HAS_NO_PRICES" });
    }
  });

  it("7 and 8: the user's own check decides next", () => {
    for (const status of [MarketLinkStatus.RESOLVED, MarketLinkStatus.RESOLVED_UNVERIFIED, MarketLinkStatus.MANUAL]) {
      expect(reviewStateOf(input({ link: link(status), userCheck: "FAILED" }))).toEqual({ state: "TO_REVIEW", reason: "PRICE_CHECK_FAILED" });
      expect(reviewStateOf(input({ link: link(status, null), userCheck: "PASSED" }))).toEqual({ state: "MATCHED", reason: null });
    }
  });

  it("9: with nothing of the user's to compare, only a verified link is matched", () => {
    expect(reviewStateOf(input({ link: link(MarketLinkStatus.RESOLVED), userCheck: "NOT_CHECKED" }))).toEqual({ state: "MATCHED", reason: null });
    expect(reviewStateOf(input({ link: link(MarketLinkStatus.MANUAL, true), userCheck: "NOT_CHECKED" }))).toEqual({ state: "MATCHED", reason: null });
    expect(reviewStateOf(input({ link: link(MarketLinkStatus.MANUAL, null), userCheck: "NOT_CHECKED" }))).toEqual({ state: "TO_REVIEW", reason: "UNVERIFIED" });
    expect(reviewStateOf(input({ link: link(MarketLinkStatus.MANUAL, false), userCheck: "NOT_CHECKED" }))).toEqual({ state: "TO_REVIEW", reason: "UNVERIFIED" });
    expect(reviewStateOf(input({ link: link(MarketLinkStatus.RESOLVED_UNVERIFIED, null), userCheck: "NOT_CHECKED" }))).toEqual({ state: "TO_REVIEW", reason: "UNVERIFIED" });
  });

  it("asks for attention only for an instrument to review that the user holds now", () => {
    expect(needsAttention("TO_REVIEW", true)).toBe(true);
    expect(needsAttention("TO_REVIEW", false)).toBe(false);
    for (const state of ["MATCHED", "CHOSEN", "NO_MARKET_PRICE", "PENDING"] as const) {
      expect(needsAttention(state, true)).toBe(false);
      expect(needsAttention(state, false)).toBe(false);
    }
  });
});
