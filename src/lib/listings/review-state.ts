/**
 * The "To review" rule (docs/PLAN.md WP28 "To review"): which of a user's instruments want a look,
 * from the user's own choice, the shared link, whether the listing that prices the instrument has
 * closes and a currency, and the user's own check of it. First match wins. Pure.
 */
import { MarketLinkStatus } from "@prisma/client";
import type { ReviewReason, ReviewState } from "@/lib/listings/types";
import type { ListingCheckOutcome } from "@/lib/vault/repos/listing-choices";

export type ReviewStateInput = {
  choice: { kind: "LISTING" | "NO_MARKET_DATA"; listingStored: boolean } | null;
  link: { status: MarketLinkStatus; priceCheckPassed: boolean | null } | null; // the shared link
  listingUsable: boolean; // the effective listing has closes and a quote currency
  userCheck: ListingCheckOutcome | null; // the user's check of the effective listing; null with none
};

const USABLE_LINK: ReadonlySet<MarketLinkStatus> = new Set([MarketLinkStatus.RESOLVED, MarketLinkStatus.RESOLVED_UNVERIFIED, MarketLinkStatus.MANUAL]);

export function reviewStateOf(input: ReviewStateInput): { state: ReviewState; reason: ReviewReason } {
  const { choice, link, listingUsable, userCheck } = input;
  // 1 and 2: the user's own choice.
  if (choice?.kind === "NO_MARKET_DATA") return { state: "NO_MARKET_PRICE", reason: null };
  if (choice?.kind === "LISTING") {
    if (!choice.listingStored) return { state: "TO_REVIEW", reason: "CHOSEN_LISTING_MISSING" };
    return { state: "CHOSEN", reason: userCheck === "FAILED" ? "CHOSEN_LISTING_DISAGREES" : null };
  }
  // 3: resolution has not run for the instrument yet.
  if (!link) return { state: "PENDING", reason: null };
  // 4: an admin's decision.
  if (link.status === MarketLinkStatus.NO_MARKET_DATA) return { state: "NO_MARKET_PRICE", reason: null };
  // 5: no listing, or the resolving user's trades disagreed with every one.
  if (link.status === MarketLinkStatus.UNRESOLVED) return { state: "TO_REVIEW", reason: "NO_LISTING" };
  if (link.status === MarketLinkStatus.PRICE_CHECK_FAILED) return { state: "TO_REVIEW", reason: "PRICE_CHECK_FAILED" };
  // 6: a usable link whose listing has no closes or no currency prices nothing.
  if (USABLE_LINK.has(link.status) && !listingUsable) return { state: "TO_REVIEW", reason: "LISTING_HAS_NO_PRICES" };
  // 7 and 8: this user's own trades.
  if (userCheck === "FAILED") return { state: "TO_REVIEW", reason: "PRICE_CHECK_FAILED" };
  if (userCheck === "PASSED") return { state: "MATCHED", reason: null };
  // 9: nothing of this user's to compare: trust a verified link only.
  if (link.status === MarketLinkStatus.RESOLVED || (link.status === MarketLinkStatus.MANUAL && link.priceCheckPassed === true)) {
    return { state: "MATCHED", reason: null };
  }
  return { state: "TO_REVIEW", reason: "UNVERIFIED" };
}

/** A row wants the user's attention only when it is to review and the user holds the instrument now. */
export function needsAttention(state: ReviewState, held: boolean): boolean {
  return state === "TO_REVIEW" && held;
}
