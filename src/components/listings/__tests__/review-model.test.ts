import { describe, expect, it } from "vitest";
import {
  canConfirm,
  countsAfterChange,
  defaultFilter,
  filterRows,
  isListingSummary,
  mergeAlternatives,
  rowHeadline,
  summarySentence,
  tabCounts
} from "@/components/listings/review-model";
import {
  ROW_CHOSEN,
  ROW_CHOSEN_DISAGREES,
  ROW_CLOSED_ADMIN,
  ROW_CLOSED_NO_PRICES,
  ROW_MATCHED,
  ROW_NO_LISTING,
  ROW_PENCE,
  ROW_PENDING,
  ROW_UNVERIFIED,
  allMatchedInstrumentReview,
  alternative,
  demoInstrumentReview,
  passedEvidence,
  summaryAllMatched,
  summaryNoInstruments,
  summaryPending,
  summaryWithAttention
} from "@/lib/listings/fixtures";

const rows = demoInstrumentReview.rows;
const tokens = (list: readonly { instrumentToken: string }[]) => list.map((row) => row.instrumentToken);

describe("filters", () => {
  it("defaults to what wants a look when anything does, else the open positions", () => {
    expect(defaultFilter(demoInstrumentReview)).toBe("attention");
    expect(defaultFilter(allMatchedInstrumentReview)).toBe("open");
  });

  it("shows attention rows, held rows, closed rows, or all; a closed row needing review is not attention", () => {
    expect(tokens(filterRows(rows, "attention", ""))).toEqual(["tok-harbourline", "tok-quillfield", "tok-saltmarsh"]);
    expect(filterRows(rows, "open", "").every((row) => row.held)).toBe(true);
    expect(tokens(filterRows(rows, "closed", ""))).toEqual(["tok-ashgrove", "tok-tidewell"]);
    expect(filterRows(rows, "all", "")).toHaveLength(10);
    expect(tabCounts(rows)).toEqual({ attention: 3, open: 8, closed: 2, all: 10 });
  });

  it("keeps a row the user changed under Want a look", () => {
    const fixed = { ...ROW_PENCE, attention: false, state: "CHOSEN" as const };
    const changed = rows.map((row) => (row.instrumentToken === fixed.instrumentToken ? fixed : row));
    expect(tokens(filterRows(changed, "attention", ""))).not.toContain("tok-harbourline");
    expect(tokens(filterRows(changed, "attention", "", new Set(["tok-harbourline"])))).toContain("tok-harbourline");
  });

  it("searches name, ticker, ISIN, listing, and account names", () => {
    expect(tokens(filterRows(rows, "all", "corvid"))).toEqual(["tok-corvid"]);
    expect(tokens(filterRows(rows, "all", "XX0000000033"))).toEqual(["tok-saltmarsh"]);
    expect(tokens(filterRows(rows, "all", "0p0000syn1"))).toEqual(["tok-fernhollow"]);
    expect(tokens(filterRows(rows, "all", "workplace pension"))).toEqual(["tok-oldmill"]);
  });
});

describe("counts after a change", () => {
  it("moves one row from its old bucket to its new one", () => {
    const after = { ...ROW_PENCE, state: "CHOSEN" as const, reason: null, attention: false };
    expect(countsAfterChange(demoInstrumentReview.counts, ROW_PENCE, after)).toEqual({ total: 8, attention: 2, matched: 1, chosen: 3, noMarketPrice: 1, pending: 1 });
    const undone = { ...ROW_CHOSEN, state: "MATCHED" as const, choice: null };
    expect(countsAfterChange(demoInstrumentReview.counts, ROW_CHOSEN, undone)).toMatchObject({ matched: 2, chosen: 1 });
  });

  it("leaves the counts alone when a closed position changes: they count held instruments only", () => {
    const chosen = { ...ROW_CLOSED_NO_PRICES, state: "CHOSEN" as const, reason: null };
    expect(countsAfterChange(demoInstrumentReview.counts, ROW_CLOSED_NO_PRICES, chosen)).toEqual(demoInstrumentReview.counts);
    const unmatched = { ...ROW_CLOSED_ADMIN, state: "NO_MARKET_PRICE" as const, listing: null };
    expect(countsAfterChange(demoInstrumentReview.counts, ROW_CLOSED_ADMIN, unmatched)).toEqual(demoInstrumentReview.counts);
  });

  it("the fixture pages count as the server does: instruments held, each once in its state", () => {
    for (const page of [demoInstrumentReview, allMatchedInstrumentReview]) {
      const held = page.rows.filter((row) => row.held);
      expect(page.counts).toEqual({
        total: held.length,
        attention: held.filter((row) => row.attention).length,
        matched: held.filter((row) => row.state === "MATCHED").length,
        chosen: held.filter((row) => row.state === "CHOSEN").length,
        noMarketPrice: held.filter((row) => row.state === "NO_MARKET_PRICE").length,
        pending: held.filter((row) => row.state === "PENDING").length
      });
    }
  });
});

describe("row words", () => {
  it("names each reason and state in plain words", () => {
    expect(rowHeadline(ROW_PENCE)).toBe("Your trade prices don’t match this listing");
    expect(rowHeadline(ROW_NO_LISTING)).toBe("No listing found yet");
    expect(rowHeadline(ROW_UNVERIFIED)).toBe("Not yet checked against your trades");
    expect(rowHeadline(ROW_CLOSED_NO_PRICES)).toBe("This listing has no usable prices");
    expect(rowHeadline(ROW_CHOSEN_DISAGREES)).toBe("Your choice, although your trade prices don’t match it");
    expect(rowHeadline(ROW_PENDING)).toBe("Still being matched");
    expect(rowHeadline(ROW_MATCHED)).toBeNull();
  });

  it("offers Confirm only on attention rows whose listing can be kept", () => {
    expect(canConfirm(ROW_PENCE)).toBe(true);
    expect(canConfirm(ROW_UNVERIFIED)).toBe(true);
    expect(canConfirm(ROW_NO_LISTING)).toBe(false);
    expect(canConfirm(ROW_CLOSED_NO_PRICES)).toBe(false);
    expect(canConfirm(ROW_MATCHED)).toBe(false);
  });

  it("merges alternatives by symbol, later answers winning, and leaves out the listing in use", () => {
    const checked = alternative("HGEI", { quoteCurrency: "USD", foundBy: "the file's ticker", evidence: passedEvidence(2, 9) });
    const merged = mergeAlternatives(ROW_PENCE, [checked, alternative("HGEI.L")]);
    expect(merged.map((a) => a.symbol)).toEqual(["HGEF.L", "HGEI"]);
    expect(merged[1].evidence.outcome).toBe("PASSED");
  });
});

describe("post-import summary sentence", () => {
  it("says how many are priced and how many want a look, with the review link", () => {
    expect(summarySentence(summaryWithAttention)).toEqual({ text: "10 of 12 instruments are priced from market listings; 2 want a look.", link: "Review instrument prices", wantsLook: true });
    expect(summarySentence({ ...summaryWithAttention, matched: 11, attention: 1 })?.text).toBe("11 of 12 instruments are priced from market listings; 1 wants a look.");
  });

  it("says all are priced when nothing wants a look", () => {
    expect(summarySentence(summaryAllMatched)).toEqual({ text: "All 12 instruments are priced from market listings.", link: "See instrument prices", wantsLook: false });
    expect(summarySentence({ ...summaryAllMatched, total: 1, matched: 1 })?.text).toBe("Its instrument is priced from a market listing.");
  });

  it("says how many are still being matched", () => {
    expect(summarySentence(summaryPending)?.text).toBe("8 of 12 instruments are priced from market listings; 1 wants a look. 3 are still being matched.");
    expect(summarySentence({ ...summaryPending, attention: 0, matched: 11, pending: 1 })).toEqual({
      text: "11 of 12 instruments are priced from market listings. 1 is still being matched.",
      link: "See instrument prices",
      wantsLook: false
    });
  });

  it("adds when they are matched once the import form's loop ended with instruments still pending (WP32)", () => {
    expect(summarySentence(summaryPending, { leftPending: true })?.text).toBe(
      "8 of 12 instruments are priced from market listings; 1 wants a look. 3 are still being matched. Matching carries on when you open Overview or Instrument prices."
    );
    // Only beside the pending sentence: with none of the import's instruments pending it adds nothing.
    expect(summarySentence(summaryWithAttention, { leftPending: true })?.text).toBe("10 of 12 instruments are priced from market listings; 2 want a look.");
    expect(summarySentence(summaryAllMatched, { leftPending: true })?.text).toBe("All 12 instruments are priced from market listings.");
    expect(summarySentence(summaryPending, { leftPending: false })?.text).toBe("8 of 12 instruments are priced from market listings; 1 wants a look. 3 are still being matched.");
  });

  it("prints nothing for an import without instruments, and accepts only a well-formed summary", () => {
    expect(summarySentence(summaryNoInstruments)).toBeNull();
    expect(isListingSummary(summaryWithAttention)).toBe(true);
    expect(isListingSummary({ status: "DONE", instrumentsPending: 0 })).toBe(false);
    expect(isListingSummary({ ...summaryWithAttention, attention: -1 })).toBe(false);
  });
});
