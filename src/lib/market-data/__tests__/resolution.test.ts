import { describe, expect, it } from "vitest";
import { D } from "@/lib/decimal";
import {
  exchangeSuffixCandidates,
  figiCandidates,
  listingsMatchingInstrument,
  yahooSuffixForExchange,
  yahooSuffixForFigiExchCode,
  yahooSymbolForFigiListing
} from "@/lib/market-data/exchanges";
import { createEcbLookup } from "@/lib/market-data/fx";
import { parseOpenFigiMapping } from "@/lib/market-data/providers/openfigi";
import type { DailyBarsResult, FigiListing } from "@/lib/market-data/providers/types";
import { parseYahooChart } from "@/lib/market-data/providers/yahoo";
import { candidateSymbols, convertTradePrice, crossCheckTrades, figiJobFor, isinSearchFor } from "@/lib/market-data/resolution";
import { processDailyBars } from "@/lib/market-data/store";
import { unadjustCloses } from "@/lib/market-data/unadjust";
import { fixture, rawExchange } from "./fixture-helpers";

const AFTER = new Date("2026-11-21T12:00:00Z");

function instrument(overrides: Partial<{ symbol: string | null; exchange: string | null; currency: string | null; figi: string | null; isin: string | null }>) {
  return { id: "i1", name: "Test", symbol: null, exchange: null, currency: null, figi: null, isin: null, ...overrides };
}

function nvdaBars() {
  const result = parseYahooChart(fixture("yahoo/NVDA-2024-06.json"), "NVDA", { from: "2024-05-31", to: "2024-06-14" }, AFTER, rawExchange(null)) as DailyBarsResult;
  if (result.kind !== "ok") throw new Error("fixture did not parse");
  return result;
}

/** A synthetic trade (not ledger data) at a New York mid-session instant. */
function trade(date: string, price: string, currency = "USD") {
  return { tradeDate: new Date(`${date}T15:00:00Z`), price, currency };
}

describe("exchange suffix table", () => {
  it("maps ledger exchanges to Yahoo suffixes", () => {
    expect(yahooSuffixForExchange("XLON")).toBe(".L");
    expect(yahooSuffixForExchange("LSE")).toBe(".L");
    expect(yahooSuffixForExchange("XETRA")).toBe(".DE");
    expect(yahooSuffixForExchange("XPAR")).toBe(".PA");
    expect(yahooSuffixForExchange("XAMS")).toBe(".AS");
    expect(yahooSuffixForExchange("MTA")).toBe(".MI");
    expect(yahooSuffixForExchange("EBS")).toBe(".SW");
    expect(yahooSuffixForExchange("XTSE")).toBe(".TO");
    expect(yahooSuffixForExchange("XHKG")).toBe(".HK");
    expect(yahooSuffixForExchange("NASDAQ")).toBe("");
    expect(yahooSuffixForExchange("PINX")).toBe("");
    expect(yahooSuffixForExchange("XASX")).toBeUndefined();
    expect(yahooSuffixForExchange(null)).toBeUndefined();
  });

  it("derives exchange-suffix candidates", () => {
    expect(exchangeSuffixCandidates(instrument({ symbol: "IITU", exchange: "XLON", currency: "GBX" }))).toEqual(["IITU.L"]);
    expect(exchangeSuffixCandidates(instrument({ symbol: "SAP", exchange: "XETRA", currency: "EUR" }))).toEqual(["SAP.DE"]);
    expect(exchangeSuffixCandidates(instrument({ symbol: "NVDA", exchange: "XNAS", currency: "USD" }))).toEqual([]);
    expect(exchangeSuffixCandidates(instrument({ symbol: "IITU.L", exchange: "XLON", currency: "GBX" }))).toEqual([]);
  });

  it("rewrites .SE to .SW", () => {
    expect(exchangeSuffixCandidates(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF" }))).toEqual(["ROP.SW"]);
  });

  it("tries .L for a bare symbol with no exchange and a sterling currency (VWRP → VWRP.L)", () => {
    expect(exchangeSuffixCandidates(instrument({ symbol: "VWRP", exchange: null, currency: "GBP" }))).toEqual(["VWRP.L"]);
    expect(exchangeSuffixCandidates(instrument({ symbol: "VWRP", exchange: null, currency: "GBX" }))).toEqual(["VWRP.L"]);
    expect(exchangeSuffixCandidates(instrument({ symbol: "ABC", exchange: null, currency: "USD" }))).toEqual([]);
  });

  it("writes US share classes the Yahoo way", () => {
    expect(exchangeSuffixCandidates(instrument({ symbol: "BRK.B", exchange: "NYSE", currency: "USD" }))).toEqual(["BRK-B"]);
  });
});

describe("OpenFIGI exchange codes", () => {
  it("maps exchCode to a Yahoo suffix", () => {
    expect(yahooSuffixForFigiExchCode("US")).toBe("");
    expect(yahooSuffixForFigiExchCode("UW")).toBe("");
    expect(yahooSuffixForFigiExchCode("LN")).toBe(".L");
    expect(yahooSuffixForFigiExchCode("GY")).toBe(".DE");
    expect(yahooSuffixForFigiExchCode("GR")).toBe(".DE");
    expect(yahooSuffixForFigiExchCode("FP")).toBe(".PA");
    expect(yahooSuffixForFigiExchCode("NA")).toBe(".AS");
    expect(yahooSuffixForFigiExchCode("IM")).toBe(".MI");
    expect(yahooSuffixForFigiExchCode("SW")).toBe(".SW");
    expect(yahooSuffixForFigiExchCode("SE")).toBe(".SW");
    expect(yahooSuffixForFigiExchCode("CN")).toBe(".TO");
    expect(yahooSuffixForFigiExchCode("HK")).toBe(".HK");
    expect(yahooSuffixForFigiExchCode("GF")).toBeUndefined();
  });

  it("builds Yahoo symbols from listings", () => {
    expect(yahooSymbolForFigiListing({ ticker: "NVDA", exchCode: "US" })).toBe("NVDA");
    expect(yahooSymbolForFigiListing({ ticker: "BT/A", exchCode: "LN" })).toBe("BT-A.L");
    expect(yahooSymbolForFigiListing({ ticker: "VWCE", exchCode: "GF" })).toBeNull();
  });

  it("orders ISIN listings: ledger ticker on the ledger exchange first", () => {
    const [, isinListings] = parseOpenFigiMapping(fixture("openfigi/mapping.json"), 3)!;
    expect(isinListings!.map((listing) => `${listing.ticker} ${listing.exchCode}`)).toEqual(["VWRA LN", "VWRP LN", "VWCE GR", "VWCE GF"]);
    expect(figiCandidates(isinListings!, { symbol: "VWRP", exchange: null })).toEqual(["VWRP.L", "VWRA.L", "VWCE.DE"]);
    expect(figiCandidates(isinListings!, { symbol: "VWRP", exchange: "LSE" }, 2)).toEqual(["VWRP.L", "VWRA.L"]);
  });

  it("keeps ISIN listings on the instrument's exchange or currency market", () => {
    const listings: FigiListing[] = [
      { ticker: "A", exchCode: "LN", name: null, securityType: null, marketSector: null },
      { ticker: "B", exchCode: "GY", name: null, securityType: null, marketSector: null },
      { ticker: "C", exchCode: "US", name: null, securityType: null, marketSector: null }
    ];
    expect(listingsMatchingInstrument(listings, { exchange: null, currency: "GBP" }).map((listing) => listing.ticker)).toEqual(["A"]);
    expect(listingsMatchingInstrument(listings, { exchange: "XETRA", currency: null }).map((listing) => listing.ticker)).toEqual(["B"]);
    expect(listingsMatchingInstrument(listings, { exchange: null, currency: null })).toHaveLength(3);
  });
});

describe("candidate order", () => {
  const listings: FigiListing[] = [{ ticker: "ROG", exchCode: "SW", name: "ROCHE HOLDING AG-GENUSSCHEIN", securityType: "Common Stock", marketSector: "Equity" }];

  // Review 2, remaining gap of earlier finding 4: with an identifier candidate, the file's symbol
  // is not a candidate at all (before WP10 it came second, so a failing price check could pick it).
  it("tries only OpenFIGI's listings for the FIGI when it gives any, never the ledger symbol or its suffix", () => {
    const candidates = candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF", figi: "BBG000000001" }), listings);
    expect(candidates).toEqual([{ symbol: "ROG.SW", method: "openfigi_figi" }]);
  });

  it("tries nothing for an identifier OpenFIGI could not answer for, rather than fall back to the file's symbol", () => {
    expect(candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF", figi: "BBG000000001" }), null)).toEqual([]);
    expect(candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF" }), null).map((c) => c.symbol)).toEqual(["ROP.SE", "ROP.SW"]);
  });

  it("without OpenFIGI listings, tries the ledger symbol, then the exchange suffix", () => {
    const candidates = candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF", figi: "BBG000000001" }), []);
    expect(candidates).toEqual([
      { symbol: "ROP.SE", method: "ledger_symbol" },
      { symbol: "ROP.SW", method: "exchange_suffix" }
    ]);
  });

  it("uses OpenFIGI by ISIN only when there is no FIGI, and then not the file's symbol", () => {
    const withIsin = candidateSymbols(instrument({ symbol: "FUND", currency: "CHF", isin: "CH0000000001" }), listings);
    expect(withIsin).toEqual([{ symbol: "ROG.SW", method: "openfigi_isin" }]);
    expect(figiJobFor(instrument({ figi: "BBG000BBJQV0", isin: "X" }))).toEqual({ idType: "ID_BB_GLOBAL", idValue: "BBG000BBJQV0" });
    expect(figiJobFor(instrument({ isin: "IE00BK5BQT80" }))).toEqual({ idType: "ID_ISIN", idValue: "IE00BK5BQT80" });
    expect(figiJobFor(instrument({}))).toBeNull();
  });

  it("sends only identifiers and symbols of their shape to a provider (review 2, finding 3)", () => {
    expect(figiJobFor(instrument({ figi: "BBG1", isin: "Free text, not an ISIN" }))).toBeNull();
    expect(figiJobFor(instrument({ isin: "IE00BK5BQT81" }))).toBeNull();
    expect(candidateSymbols(instrument({ symbol: "Some free text here", currency: "GBP" }), null)).toEqual([]);
    expect(candidateSymbols(instrument({ symbol: "VWRP", currency: "GBP" }), null).map((c) => c.symbol)).toEqual(["VWRP", "VWRP.L"]);
  });

  // Synthetic identifiers: LU9999000011 and GB00ZZ998879 are invented ISINs whose check digits agree.
  describe("with the price provider's ISIN search", () => {
    const fund = { symbol: "0P0000ZZZ1", fund: true };
    const listed = { symbol: "ROG.VX", fund: false };

    it("tries a fund match before any ticker, and the file's symbol not at all", () => {
      expect(candidateSymbols(instrument({ symbol: "SYNFZ", currency: "USD", isin: "LU9999000011" }), [], [fund])).toEqual([{ symbol: "0P0000ZZZ1", method: "yahoo_isin" }]);
      expect(candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF", isin: "GB00ZZ998879" }), listings, [listed, fund])).toEqual([
        { symbol: "0P0000ZZZ1", method: "yahoo_isin" },
        { symbol: "ROG.SW", method: "openfigi_isin" },
        { symbol: "ROG.VX", method: "yahoo_isin" }
      ]);
    });

    it("tries a listed match after OpenFIGI's listings, and in place of the file's symbol when OpenFIGI has none", () => {
      expect(candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF", isin: "GB00ZZ998879" }), listings, [listed, { symbol: "ROG.SW", fund: false }])).toEqual([
        { symbol: "ROG.SW", method: "openfigi_isin" },
        { symbol: "ROG.VX", method: "yahoo_isin" }
      ]);
      expect(candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF", isin: "GB00ZZ998879" }), [], [listed])).toEqual([{ symbol: "ROG.VX", method: "yahoo_isin" }]);
    });

    it("falls back to the file's symbol only when the search and OpenFIGI both answered with nothing", () => {
      expect(candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF", isin: "GB00ZZ998879" }), [], []).map((c) => c.method)).toEqual(["ledger_symbol", "exchange_suffix"]);
    });

    it("after an OpenFIGI failure tries only the fund matches, which precede its listings", () => {
      expect(candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF", isin: "GB00ZZ998879" }), null, [listed, fund])).toEqual([{ symbol: "0P0000ZZZ1", method: "yahoo_isin" }]);
      expect(candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF", isin: "GB00ZZ998879" }), null, [listed])).toEqual([]);
    });

    it("after a failed search tries OpenFIGI's listings but never the file's symbol in place of what it would have found", () => {
      expect(candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF", isin: "GB00ZZ998879" }), listings, null)).toEqual([{ symbol: "ROG.SW", method: "openfigi_isin" }]);
      expect(candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF", isin: "GB00ZZ998879" }), [], null)).toEqual([]);
    });

    it("searches only a well-formed ISIN", () => {
      expect(isinSearchFor(instrument({ isin: " LU9999000011 " }))).toBe("LU9999000011");
      expect(isinSearchFor(instrument({ isin: "LU9999000012" }))).toBeNull();
      expect(isinSearchFor(instrument({ isin: "Free text, not an ISIN" }))).toBeNull();
      expect(isinSearchFor(instrument({ symbol: "SYNFZ" }))).toBeNull();
    });
  });

  it("skips duplicate candidates (the identifier's method wins)", () => {
    const candidates = candidateSymbols(instrument({ symbol: "NVDA", exchange: "XNAS", figi: "BBG000BBJQV0" }), [
      { ticker: "NVDA", exchCode: "US", name: null, securityType: null, marketSector: null }
    ]);
    expect(candidates).toEqual([{ symbol: "NVDA", method: "openfigi_figi" }]);
  });
});

describe("trade-price cross-check", () => {
  it("passes on matching trades", () => {
    const closes = [
      { date: "2024-03-01", close: D("100") },
      { date: "2024-03-04", close: D("102") },
      { date: "2024-03-05", close: D("101") }
    ];
    const check = crossCheckTrades({
      trades: [trade("2024-03-01", "100.4"), trade("2024-03-04", "101.5"), trade("2024-03-05", "99.8")],
      closes,
      quoteCurrency: "USD",
      timeZone: "America/New_York"
    });
    expect(check).toMatchObject({ anchors: 3, withinBand: 3, passed: true, currencyPath: "USD→USD" });
  });

  it("passes pre-split trades only after un-adjustment", () => {
    const nvda = nvdaBars();
    const trades = [trade("2024-06-04", "1164"), trade("2024-06-06", "1210"), trade("2024-06-11", "121.5")];
    const adjusted = nvda.bars.map((bar) => ({ date: bar.date, close: D(bar.adjustedClose) }));
    expect(crossCheckTrades({ trades, closes: adjusted, quoteCurrency: "USD", timeZone: "America/New_York" }).passed).toBe(false);
    const raw = unadjustCloses(nvda.bars, nvda.splits);
    expect(crossCheckTrades({ trades, closes: raw, quoteCurrency: "USD", timeZone: "America/New_York" })).toMatchObject({ anchors: 3, withinBand: 3, passed: true });
    expect(crossCheckTrades({ trades, closes: processDailyBars(nvda).closes, quoteCurrency: "USD", timeZone: "America/New_York" }).passed).toBe(true);
  });

  it("measures against the session's low–high range when reported (a volatile day passes)", () => {
    const closes = [
      { date: "2021-01-25", close: D("14.10") },
      { date: "2021-01-26", close: D("17.92") }
    ];
    // Synthetic meme-squeeze sessions: trades well away from the close but inside the day's range.
    const ranges = [
      { date: "2021-01-25", low: D("12.90"), high: D("20.94") },
      { date: "2021-01-26", low: D("14.37"), high: D("20.00") }
    ];
    const trades = [trade("2021-01-25", "15.60"), trade("2021-01-26", "19.80")];
    const closeOnly = crossCheckTrades({ trades, closes, quoteCurrency: "USD", timeZone: "America/New_York" });
    expect(closeOnly.passed).toBe(false);
    const withRange = crossCheckTrades({ trades, closes, ranges, quoteCurrency: "USD", timeZone: "America/New_York" });
    expect(withRange).toMatchObject({ anchors: 2, withinBand: 2, medianDeviation: "0", passed: true });
    // A price outside the range deviates by its distance to the nearer bound.
    const outside = crossCheckTrades({ trades: [trade("2021-01-25", "23.034")], closes, ranges, quoteCurrency: "USD", timeZone: "America/New_York" });
    expect(outside.maxDeviation).toBe("0.1");
  });

  it("still fails wrong listings and un-adjustment bugs with ranges", () => {
    const nvda = nvdaBars();
    const trades = [trade("2024-06-04", "1164"), trade("2024-06-06", "1210"), trade("2024-06-11", "121.5")];
    const adjusted = nvda.bars.map((bar) => ({ date: bar.date, close: D(bar.adjustedClose) }));
    const adjustedRanges = nvda.bars.map((bar) => ({ date: bar.date, low: D(bar.adjustedLow!), high: D(bar.adjustedHigh!) }));
    expect(crossCheckTrades({ trades, closes: adjusted, ranges: adjustedRanges, quoteCurrency: "USD", timeZone: "America/New_York" }).passed).toBe(false);
    const processed = processDailyBars(nvda);
    expect(crossCheckTrades({ trades, closes: processed.closes, ranges: processed.ranges, quoteCurrency: "USD", timeZone: "America/New_York" }).passed).toBe(true);
    const pence = [{ date: "2024-03-01", close: D("34.6") }];
    const penceRange = [{ date: "2024-03-01", low: D("34"), high: D("35") }];
    expect(crossCheckTrades({ trades: [trade("2024-03-01", "3460", "GBP")], closes: pence, ranges: penceRange, quoteCurrency: "GBP", timeZone: "Europe/London" }).passed).toBe(false);
  });

  it("fails on a 100× pence mismatch", () => {
    const closes = [
      { date: "2024-03-01", close: D("34.60") },
      { date: "2024-03-04", close: D("34.70") }
    ];
    // Trades priced in pence but labelled GBP against a pounds-quoted listing.
    const check = crossCheckTrades({ trades: [trade("2024-03-01", "3460", "GBP"), trade("2024-03-04", "3471", "GBP")], closes, quoteCurrency: "GBP", timeZone: "Europe/London" });
    expect(check.passed).toBe(false);
    // Correctly labelled pence converts ×1/100 and passes.
    const pence = crossCheckTrades({ trades: [trade("2024-03-01", "3460", "GBX"), trade("2024-03-04", "3471", "GBX")], closes, quoteCurrency: "GBP", timeZone: "Europe/London" });
    expect(pence).toMatchObject({ passed: true, currencyPath: "GBX→GBP ÷100" });
  });

  it("fails on a different listing", () => {
    const closes = [
      { date: "2024-03-01", close: D("120") },
      { date: "2024-03-04", close: D("121") },
      { date: "2024-03-05", close: D("119") }
    ];
    const check = crossCheckTrades({ trades: [trade("2024-03-01", "98"), trade("2024-03-04", "99"), trade("2024-03-05", "97")], closes, quoteCurrency: "USD", timeZone: "America/New_York" });
    expect(check.passed).toBe(false);
    expect(Number(check.medianDeviation)).toBeGreaterThan(0.05);
  });

  it("needs 70% of anchors within ±15%", () => {
    const closes = ["01", "04", "05", "06"].map((day) => ({ date: `2024-03-${day}`, close: D("100") }));
    const trades = [trade("2024-03-01", "101"), trade("2024-03-04", "102"), trade("2024-03-05", "130"), trade("2024-03-06", "125")];
    const check = crossCheckTrades({ trades, closes, quoteCurrency: "USD", timeZone: "America/New_York" });
    expect(check.withinBand).toBe(2);
    expect(check.passed).toBe(false);
  });

  it("reports no anchors as unverified (passed null)", () => {
    const check = crossCheckTrades({ trades: [trade("2020-01-02", "10")], closes: [{ date: "2024-01-02", close: D("10") }], quoteCurrency: "USD", timeZone: "America/New_York" });
    expect(check).toMatchObject({ anchors: 0, passed: null, skipped: { noClose: 1, noFx: 0 } });
  });

  it("uses the previous session close for a trade dated on a non-session day", () => {
    const check = crossCheckTrades({
      trades: [{ tradeDate: new Date("2024-03-02T10:00:00Z"), price: "100", currency: "USD" }],
      closes: [{ date: "2024-03-01", close: D("100") }],
      quoteCurrency: "USD",
      timeZone: "America/New_York"
    });
    expect(check.anchors).toBe(1);
  });

  it("converts a foreign trade currency through ECB rates", () => {
    const fx = createEcbLookup([
      { date: "2024-03-01", quote: "GBP", rate: D("0.85") },
      { date: "2024-03-01", quote: "USD", rate: D("1.0625") }
    ]);
    // 1.25 USD per GBP: a $50 trade is £40, or 4000p against a pence listing.
    const converted = convertTradePrice(D("50"), "USD", "GBX", "2024-03-02", fx);
    expect(converted?.value.toFixed()).toBe("4000");
    expect(converted?.path).toBe("USD→GBX via ECB");
    expect(convertTradePrice(D("50"), "USD", "CHF", "2024-03-02", fx)).toBeNull();
    const check = crossCheckTrades({
      trades: [trade("2024-03-01", "50")],
      closes: [{ date: "2024-03-01", close: D("4010") }],
      quoteCurrency: "GBX",
      timeZone: "Europe/London",
      fx
    });
    expect(check).toMatchObject({ anchors: 1, passed: true });
  });

  it("skips anchors whose FX is missing", () => {
    const check = crossCheckTrades({ trades: [trade("2024-03-01", "50")], closes: [{ date: "2024-03-01", close: D("40") }], quoteCurrency: "GBP", timeZone: "Europe/London", fx: null });
    expect(check).toMatchObject({ anchors: 0, skipped: { noClose: 0, noFx: 1 } });
  });
});
