/**
 * The user-facing evidence for one listing (WP28): the trade-price cross-check's outcome and the
 * figures the review page shows, with one plain-English sentence the UI prints as given. Built
 * from a check made in the user's own request against that user's trades; returned in that
 * request's response only and never stored (docs/PRIVACY_MODEL.md "Three classes of data").
 * Pure: nothing here reads or writes.
 */
import { D } from "@/lib/decimal";
import type { PriceCheck } from "@/lib/market-data/cross-check";
import type { ListingEvidence } from "@/lib/listings/types";

/** Why a listing could not be checked: what fetching or reading it gave instead of a check. */
export type EvidenceFailure = "not_found" | "no_currency" | "no_bars_in_range" | "error" | "not_fetched";

/** A median ratio within 5% of 100 or of a hundredth: one side is probably in pence, the other in pounds. */
function looksLikePence(ratio: string | null): boolean {
  if (ratio === null) return false;
  const value = D(ratio);
  return (value.gte("95") && value.lte("105")) || (value.gte("0.0095") && value.lte("0.0105"));
}

function tradePrices(count: number): string {
  return count === 1 ? "trade price" : "trade prices";
}

function notChecked(pricedTrades: number): ListingEvidence {
  return {
    outcome: "NOT_CHECKED",
    anchors: 0,
    withinBand: 0,
    medianRatio: null,
    sentence:
      pricedTrades > 0
        ? "None of your trades falls on a day this listing has a price."
        : "Your ledger has no trade price to compare with."
  };
}

/**
 * The evidence for a listing: a failure (the provider had no data, no currency, no closes in the
 * held range, could not be reached, or the listing was not fetched) wins over a check; else the
 * check's outcome. `pricedTrades` is how many priced trades the user has in the instrument, so a
 * check that compared nothing says whether there was nothing to compare or no day to compare on.
 */
export function evidenceOf(input: { check: PriceCheck | null; failure?: EvidenceFailure; pricedTrades: number }): ListingEvidence {
  const none = { anchors: 0, withinBand: 0, medianRatio: null };
  switch (input.failure) {
    case "not_found":
      return { outcome: "NO_DATA", ...none, sentence: "The price provider has no data for this listing." };
    case "no_bars_in_range":
      return { outcome: "NO_DATA", ...none, sentence: "This listing has no prices for the dates you held it." };
    case "no_currency":
      return { outcome: "NO_CURRENCY", ...none, sentence: "The price provider does not say which currency this listing is quoted in." };
    case "error":
      return { outcome: "ERROR", ...none, sentence: "The price provider could not be reached. Try again later." };
    case "not_fetched":
      return { outcome: "NOT_FETCHED", ...none, sentence: "Not checked yet." };
    default:
      break;
  }
  const check = input.check;
  if (!check || check.anchors === 0 || check.passed === null) return notChecked(input.pricedTrades);
  const figures = { anchors: check.anchors, withinBand: check.withinBand, medianRatio: check.medianRatio };
  if (check.passed) {
    const sentence =
      check.anchors === 1
        ? "Your one trade price falls within this listing's prices on its day."
        : `${check.withinBand} of your ${check.anchors} trade prices fall within this listing's prices on their days.`;
    return { outcome: "PASSED", ...figures, sentence };
  }
  if (looksLikePence(check.medianRatio)) {
    return {
      outcome: "FAILED",
      ...figures,
      sentence: "Your trade prices are about 100 times this listing's (or a hundredth): one of them is probably in pence and the other in pounds."
    };
  }
  // Every anchor inside the band and still failing means the median sat too far out: "Only 5 of
  // your 5" would read as a pass.
  const sentence =
    check.withinBand === 0
      ? check.anchors === 1
        ? "Your one trade price does not fall within this listing's prices on its day."
        : `None of your ${check.anchors} trade prices fall within this listing's prices on their days.`
      : check.withinBand >= check.anchors
      ? `Your ${check.anchors === 1 ? "one trade price sits" : `${check.anchors} trade prices sit`} further from this listing's prices than the check allows.`
      : `Only ${check.withinBand} of your ${check.anchors} ${tradePrices(check.anchors)} ${check.withinBand === 1 ? "falls" : "fall"} within this listing's prices on their days.`;
  return { outcome: "FAILED", ...figures, sentence };
}
