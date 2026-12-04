import { describe, expect, it } from "vitest";
import { D } from "@/lib/decimal";
import { LISTING_CHOICE_PAYLOAD } from "@/lib/vault/repos/listing-choices";
import { computeValuation } from "@/lib/valuation/engine";
import { applyUserPriceChecks, type ValuationLink } from "@/lib/valuation/inputs";
import { applyListingChoices, type ChosenListing } from "@/lib/valuation/listing-choices";
import { buildInputs, closes, fxRows, LDN, link, tx, XYZ } from "./builders";

/** Synthetic listings and choices only. */
const STORED: ChosenListing = { marketSymbolId: "mkt-XYZ-CHOSEN", symbol: "XYZC", quoteCurrency: "USD", exchangeTimezone: "America/New_York" };
const listings = new Map([["yahoo:XYZC", STORED]]);

describe("applyListingChoices", () => {
  it("replaces the shared link with a stored chosen listing, as MANUAL from the user's choice", () => {
    const links = new Map<string, ValuationLink>([[XYZ.id, link("mkt-XYZ", "USD", "UNRESOLVED")]]);
    const { exchangeTimeZones } = applyListingChoices(links, [{ instrumentId: XYZ.id, choice: { kind: "LISTING", provider: "yahoo", symbol: "XYZC" } }], listings, new Set([XYZ.id]));
    expect(links.get(XYZ.id)).toEqual({ marketSymbolId: "mkt-XYZ-CHOSEN", status: "MANUAL", quoteCurrency: "USD", symbol: "XYZC", origin: "USER_LISTING" });
    expect([...exchangeTimeZones]).toEqual([["mkt-XYZ-CHOSEN", "America/New_York"]]);
  });

  it("marks a chosen listing that is not stored UNRESOLVED, keeping its symbol for the issue", () => {
    const links = new Map<string, ValuationLink>([[XYZ.id, link("mkt-XYZ", "USD")]]);
    const { exchangeTimeZones } = applyListingChoices(links, [{ instrumentId: XYZ.id, choice: { kind: "LISTING", provider: "yahoo", symbol: "NOPE" } }], listings, new Set([XYZ.id]));
    expect(links.get(XYZ.id)).toEqual({ marketSymbolId: null, status: "UNRESOLVED", quoteCurrency: null, symbol: "NOPE", origin: "USER_LISTING" });
    expect(exchangeTimeZones.size).toBe(0);
  });

  it("gives an instrument without a shared link no market price when the user chose that", () => {
    const links = new Map<string, ValuationLink>();
    applyListingChoices(links, [{ instrumentId: LDN.id, choice: { kind: "NO_MARKET_DATA" } }], listings, new Set([LDN.id]));
    expect(links.get(LDN.id)).toEqual({ marketSymbolId: null, status: "NO_MARKET_DATA", quoteCurrency: null, origin: "USER_NO_MARKET_DATA" });
  });

  it("ignores a choice of an instrument the ledger does not hold", () => {
    const links = new Map<string, ValuationLink>([[XYZ.id, link("mkt-XYZ", "USD")]]);
    applyListingChoices(links, [{ instrumentId: "inst-gone", choice: { kind: "NO_MARKET_DATA" } }], listings, new Set([XYZ.id]));
    expect([...links.keys()]).toEqual([XYZ.id]);
    expect(links.get(XYZ.id)?.origin).toBeUndefined();
  });
});

describe("applyUserPriceChecks with a chosen listing", () => {
  const trade = (price: string) => ({ instrumentId: XYZ.id, type: "BUY", tradeDate: new Date("2024-04-01T15:00:00.000Z"), price: D(price), currency: "USD" });
  const prices = new Map([["mkt-XYZ-CHOSEN", closes({ "2024-04-01": "100", "2024-04-02": "101" })]]);
  const chosen = (): ValuationLink => ({ marketSymbolId: "mkt-XYZ-CHOSEN", status: "MANUAL", quoteCurrency: "USD", symbol: "XYZC", origin: "USER_LISTING" });

  it("keeps a chosen listing the user's trades disagree with: MANUAL, marked FAILED", () => {
    const links = new Map([[XYZ.id, chosen()]]);
    applyUserPriceChecks({ links, prices, exchangeTimeZones: new Map([["mkt-XYZ-CHOSEN", "UTC"]]), fxRows: [], transactions: [trade("1000")] });
    expect(links.get(XYZ.id)).toMatchObject({ status: "MANUAL", userPriceCheck: "FAILED", origin: "USER_LISTING" });
  });

  it("still turns a shared link the user's trades disagree with into PRICE_CHECK_FAILED", () => {
    const links = new Map<string, ValuationLink>([[XYZ.id, { ...chosen(), origin: undefined, status: "RESOLVED" }]]);
    applyUserPriceChecks({ links, prices, exchangeTimeZones: new Map([["mkt-XYZ-CHOSEN", "UTC"]]), fxRows: [], transactions: [trade("1000")] });
    expect(links.get(XYZ.id)).toMatchObject({ status: "PRICE_CHECK_FAILED", userPriceCheck: "FAILED" });
  });

  it("leaves a chosen listing the user's trades agree with unmarked", () => {
    const links = new Map([[XYZ.id, chosen()]]);
    applyUserPriceChecks({ links, prices, exchangeTimeZones: new Map([["mkt-XYZ-CHOSEN", "UTC"]]), fxRows: [], transactions: [trade("100")] });
    expect(links.get(XYZ.id)).toEqual(chosen());
  });
});

describe("engine issues for a user's listing choice", () => {
  const LABEL = "XYZ Corp (XYZ)";
  const base = {
    transactions: [
      tx({ date: "2024-04-01", type: "DEPOSIT", amount: "1000" }),
      tx({ date: "2024-04-01", type: "BUY", instrument: XYZ, currency: "USD", quantity: "1", price: "100", amount: "-100", fxRate: "1.25" })
    ],
    valuationDate: "2024-04-02" as const,
    fxRows: fxRows({ "2024-04-01": { GBP: "1", USD: "1.25" }, "2024-04-02": { GBP: "1", USD: "1.25" } })
  };
  const chosenPrices = new Map([["mkt-XYZ-CHOSEN", closes({ "2024-04-01": "300", "2024-04-02": "310" })]]);
  const instrumentIssues = (links: Map<string, ValuationLink>, prices = chosenPrices) =>
    computeValuation(buildInputs({ ...base, links, prices })).issues.filter((issue) => issue.instrumentId === XYZ.id && ["UNRESOLVED_SYMBOL", "PRICE_CHECK_FAILED", "PRICE_NOT_CHECKED"].includes(issue.kind));

  it("warns that a chosen listing the trades disagree with still prices the position", () => {
    const links = new Map<string, ValuationLink>([[XYZ.id, { marketSymbolId: "mkt-XYZ-CHOSEN", status: "MANUAL", quoteCurrency: "USD", symbol: "XYZC", origin: "USER_LISTING", userPriceCheck: "FAILED" }]]);
    const result = computeValuation(buildInputs({ ...base, links, prices: chosenPrices }));
    const issues = instrumentIssues(links);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ kind: "PRICE_CHECK_FAILED", severity: "warn", detail: { reason: "CHOSEN_LISTING_DISAGREES", symbol: "XYZC", linkStatus: "MANUAL" } });
    expect(issues[0].detail.message).toBe(`${LABEL} is valued from the listing you chose, XYZC, although your own trade prices do not match it.`);
    // Valued from the chosen listing's close, not the ledger's trade price.
    const last = result.positionDays.filter((row) => row.instrumentId === XYZ.id && row.date === "2024-04-02")[0];
    expect(last.price?.toFixed()).toBe("310");
    expect(last.priceSource).toBe("MARKET");
  });

  it("says a chosen listing with no stored prices leaves the position on ledger prices", () => {
    const links = new Map<string, ValuationLink>([[XYZ.id, { marketSymbolId: null, status: "UNRESOLVED", quoteCurrency: null, symbol: "NOPE", origin: "USER_LISTING" }]]);
    const issues = instrumentIssues(links, new Map());
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ kind: "UNRESOLVED_SYMBOL", severity: "warn", detail: { reason: "CHOSEN_LISTING_MISSING", symbol: "NOPE" } });
    expect(issues[0].detail.message).toBe(`${LABEL}: the listing you chose, NOPE, has no stored prices, so it is valued from ledger prices.`);
  });

  it("says the same of a stored chosen listing that has no closes", () => {
    const links = new Map<string, ValuationLink>([[XYZ.id, { marketSymbolId: "mkt-XYZ-CHOSEN", status: "MANUAL", quoteCurrency: "USD", symbol: "XYZC", origin: "USER_LISTING" }]]);
    expect(instrumentIssues(links, new Map())[0]).toMatchObject({ kind: "UNRESOLVED_SYMBOL", detail: { reason: "CHOSEN_LISTING_MISSING" } });
  });

  it("says a position with no market price by choice is valued from trade prices, as information", () => {
    const links = new Map<string, ValuationLink>([[XYZ.id, { marketSymbolId: null, status: "NO_MARKET_DATA", quoteCurrency: null, origin: "USER_NO_MARKET_DATA" }]]);
    const issues = instrumentIssues(links);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ kind: "UNRESOLVED_SYMBOL", severity: "info", detail: { reason: "CHOSEN_NO_MARKET_DATA" } });
    expect(issues[0].detail.message).toBe(`${LABEL} is valued from your own trade prices, as you chose.`);
  });

  it("raises nothing for a chosen listing no trade could check", () => {
    const links = new Map<string, ValuationLink>([[XYZ.id, { marketSymbolId: "mkt-XYZ-CHOSEN", status: "MANUAL", quoteCurrency: "USD", symbol: "XYZC", origin: "USER_LISTING", userPriceCheck: "NOT_CHECKED" }]]);
    expect(instrumentIssues(links)).toEqual([]);
  });
});

describe("the listing choice payload", () => {
  const valid = { instrumentId: "inst-xyz", choice: { kind: "LISTING" as const, provider: "yahoo" as const, symbol: "XYZC" }, origin: "LOOKUP" as const, checkAtChoice: "PASSED" as const, chosenAt: "2024-04-02T10:00:00.000Z" };

  it("round-trips a listing and no market price", () => {
    expect(LISTING_CHOICE_PAYLOAD.decode(LISTING_CHOICE_PAYLOAD.encode(valid))).toEqual(valid);
    const none = { instrumentId: "inst-xyz", choice: { kind: "NO_MARKET_DATA" as const }, origin: null, checkAtChoice: null, chosenAt: "2024-04-02T10:00:00.000Z" };
    expect(LISTING_CHOICE_PAYLOAD.decode(LISTING_CHOICE_PAYLOAD.encode(none))).toEqual(none);
  });

  it("refuses a symbol that is not a ticker, a listing without its origin, and no market price with one", () => {
    expect(() => LISTING_CHOICE_PAYLOAD.encode({ ...valid, choice: { ...valid.choice, symbol: "not a ticker!" } })).toThrow();
    expect(() => LISTING_CHOICE_PAYLOAD.encode({ ...valid, origin: null })).toThrow();
    expect(() => LISTING_CHOICE_PAYLOAD.encode({ ...valid, checkAtChoice: null })).toThrow();
    expect(() => LISTING_CHOICE_PAYLOAD.encode({ ...valid, choice: { kind: "NO_MARKET_DATA" } })).toThrow();
    expect(() => LISTING_CHOICE_PAYLOAD.encode({ ...valid, chosenAt: "yesterday" })).toThrow();
  });
});
