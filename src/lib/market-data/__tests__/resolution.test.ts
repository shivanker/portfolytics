import { describe, expect, it } from "vitest";
import { D } from "@/lib/decimal";
import {
  exchangeSuffixCandidates,
  figiCandidates,
  listingsMatchingInstrument,
  ownListingInTradeCurrencyTest,
  ownListingOnExchangeTest,
  ownListingTest,
  yahooSuffixForExchange,
  yahooSuffixForFigiExchCode,
  yahooSymbolForFigiListing
} from "@/lib/market-data/exchanges";
import { nearlyAgree } from "@/lib/market-data/cross-check";
import { withCanonicalIdentifiers } from "@/lib/market-data/facts";
import { createEcbLookup } from "@/lib/market-data/fx";
import { parseOpenFigiMapping } from "@/lib/market-data/providers/openfigi";
import type { DailyBarsResult, FigiListing } from "@/lib/market-data/providers/types";
import { parseYahooChart } from "@/lib/market-data/providers/yahoo";
import { MarketLinkStatus } from "@prisma/client";
import {
  agreesBetter,
  candidateSymbols,
  chooseCandidate,
  convertTradePrice,
  crossCheckTrades,
  figiHints,
  figiJobFor,
  isinSearchFor,
  linkIsDue,
  MAX_CANDIDATES,
  suggestionsLeftUnchecked,
  suggestionsToTry,
  TRUSTED_SOURCES,
  type CandidateEvaluation,
  type CandidateMethod,
  type PriceCheck
} from "@/lib/market-data/resolution";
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

  it("keeps an ISIN listing under the ledger's own ticker on another currency's market, and ranks it first", () => {
    // A fund traded in London in dollars: the dollar market is the US.
    const listings: FigiListing[] = [
      { ticker: "ABCDF", exchCode: "US", name: null, securityType: null, marketSector: null },
      { ticker: "ABCD", exchCode: "LN", name: null, securityType: null, marketSector: null },
      { ticker: "ABCE", exchCode: "LN", name: null, securityType: null, marketSector: null }
    ];
    const instrument = { symbol: "ABCD", exchange: null, currency: "USD" };
    expect(listingsMatchingInstrument(listings, instrument).map((listing) => listing.ticker)).toEqual(["ABCDF", "ABCD"]);
    expect(figiCandidates(listingsMatchingInstrument(listings, instrument), instrument)).toEqual(["ABCD.L", "ABCDF"]);
  });

  it("ranks by ticker, then exchange, then the currency's market, keeping the provider's order on ties", () => {
    const listings: FigiListing[] = [
      { ticker: "XYZ", exchCode: "GY", name: null, securityType: null, marketSector: null },
      { ticker: "XYZ", exchCode: "US", name: null, securityType: null, marketSector: null },
      { ticker: "XYZ", exchCode: "FP", name: null, securityType: null, marketSector: null },
      { ticker: "XYZQ", exchCode: "FP", name: null, securityType: null, marketSector: null }
    ];
    expect(figiCandidates(listings, { symbol: "XYZ", exchange: null, currency: "USD" }, 4)).toEqual(["XYZ", "XYZ.DE", "XYZ.PA", "XYZQ.PA"]);
    expect(figiCandidates(listings, { symbol: "XYZ", exchange: "XPAR", currency: "EUR" }, 4)).toEqual(["XYZ.PA", "XYZ.DE", "XYZ", "XYZQ.PA"]);
    expect(figiCandidates(listings, { symbol: "XYZ", exchange: null, currency: "EUR" }, 4)).toEqual(["XYZ.DE", "XYZ.PA", "XYZ", "XYZQ.PA"]);
  });
});

describe("candidate order", () => {
  const listings: FigiListing[] = [{ ticker: "ROG", exchCode: "SW", name: "ROCHE HOLDING AG-GENUSSCHEIN", securityType: "Common Stock", marketSector: "Equity" }];

  // Review 2, remaining gap of earlier finding 4: with an identifier candidate, the file's symbol
  // is not a candidate at all (before WP10 it came second, so a failing price check could pick it).
  it("tries only OpenFIGI's listings for the FIGI when it gives any, never the ledger symbol or its suffix", () => {
    const candidates = candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF", figi: "BBG000000001" }), listings);
    expect(candidates).toMatchObject([{ symbol: "ROG.SW", method: "openfigi_figi" }]);
  });

  it("tries nothing for an identifier OpenFIGI could not answer for, rather than fall back to the file's symbol", () => {
    expect(candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF", figi: "BBG000000001" }), null)).toEqual([]);
    expect(candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF" }), null).map((c) => c.symbol)).toEqual(["ROP.SE", "ROP.SW"]);
  });

  it("without OpenFIGI listings, tries the ledger symbol, then the exchange suffix", () => {
    const candidates = candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF", figi: "BBG000000001" }), []);
    expect(candidates).toMatchObject([
      { symbol: "ROP.SE", method: "ledger_symbol" },
      { symbol: "ROP.SW", method: "exchange_suffix" }
    ]);
  });

  it("uses OpenFIGI by ISIN only when there is no FIGI, and then not the file's symbol", () => {
    const withIsin = candidateSymbols(instrument({ symbol: "FUND", currency: "CHF", isin: "CH0000000001" }), listings);
    expect(withIsin).toMatchObject([{ symbol: "ROG.SW", method: "openfigi_isin" }]);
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
      expect(candidateSymbols(instrument({ symbol: "SYNFZ", currency: "USD", isin: "LU9999000011" }), [], [fund])).toMatchObject([{ symbol: "0P0000ZZZ1", method: "yahoo_isin" }]);
      expect(candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF", isin: "GB00ZZ998879" }), listings, [listed, fund])).toMatchObject([
        { symbol: "0P0000ZZZ1", method: "yahoo_isin" },
        { symbol: "ROG.SW", method: "openfigi_isin" },
        { symbol: "ROG.VX", method: "yahoo_isin" }
      ]);
    });

    it("tries a listed match after OpenFIGI's listings, and in place of the file's symbol when OpenFIGI has none", () => {
      expect(candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF", isin: "GB00ZZ998879" }), listings, [listed, { symbol: "ROG.SW", fund: false }])).toMatchObject([
        { symbol: "ROG.SW", method: "openfigi_isin" },
        { symbol: "ROG.VX", method: "yahoo_isin" }
      ]);
      expect(candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF", isin: "GB00ZZ998879" }), [], [listed])).toMatchObject([{ symbol: "ROG.VX", method: "yahoo_isin" }]);
    });

    it("falls back to the file's symbol only when the search and OpenFIGI both answered with nothing", () => {
      expect(candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF", isin: "GB00ZZ998879" }), [], []).map((c) => c.method)).toEqual(["ledger_symbol", "exchange_suffix"]);
    });

    it("after an OpenFIGI failure tries only the fund matches, which precede its listings", () => {
      expect(candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF", isin: "GB00ZZ998879" }), null, [listed, fund])).toMatchObject([{ symbol: "0P0000ZZZ1", method: "yahoo_isin" }]);
      expect(candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF", isin: "GB00ZZ998879" }), null, [listed])).toEqual([]);
    });

    it("after a failed search tries OpenFIGI's listings but never the file's symbol in place of what it would have found", () => {
      expect(candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF", isin: "GB00ZZ998879" }), listings, null)).toMatchObject([{ symbol: "ROG.SW", method: "openfigi_isin" }]);
      expect(candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF", isin: "GB00ZZ998879" }), [], null)).toEqual([]);
    });

    it("tries at most five candidates: two fund matches, three of OpenFIGI's listings, then listed matches while there is room", () => {
      const funds = ["0P0000ZZZ1", "0P0000ZZZ2", "0P0000ZZZ3"].map((symbol) => ({ symbol, fund: true }));
      const many: FigiListing[] = ["ROA", "ROB", "ROC", "ROD"].map((ticker) => ({ ticker, exchCode: "SW", name: null, securityType: null, marketSector: null }));
      const subject = instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF", isin: "GB00ZZ998879" });
      expect(candidateSymbols(subject, many, [...funds, listed]).map((c) => c.symbol)).toEqual(["0P0000ZZZ1", "0P0000ZZZ2", "ROA.SW", "ROB.SW", "ROC.SW"]);
      expect(candidateSymbols(subject, many.slice(0, 1), [...funds, listed, { symbol: "ROG.EX", fund: false }]).map((c) => c.symbol)).toEqual([
        "0P0000ZZZ1",
        "0P0000ZZZ2",
        "ROA.SW",
        "ROG.VX",
        "ROG.EX"
      ]);
      expect(MAX_CANDIDATES).toBe(5);
    });

    it("searches only a well-formed ISIN", () => {
      expect(isinSearchFor(instrument({ isin: " LU9999000011 " }))).toBe("LU9999000011");
      expect(isinSearchFor(instrument({ isin: "LU9999000012" }))).toBeNull();
      expect(isinSearchFor(instrument({ isin: "Free text, not an ISIN" }))).toBeNull();
      expect(isinSearchFor(instrument({ symbol: "SYNFZ" }))).toBeNull();
    });
  });

  it("keeps only provider text of its shape: candidate symbols are tickers, stored hints are labels and codes", () => {
    const odd: FigiListing[] = [
      { ticker: "Note:12345678", exchCode: "US", name: "SYNTHETIC Q\u0007 INC", securityType: "Common Stock", marketSector: "Equity" },
      { ticker: "SYNQ", exchCode: "US", name: "SYNTHETIC Q INC", securityType: "x".repeat(80), marketSector: "Equity <script>" }
    ];
    const subject = instrument({ symbol: "SYNQ", currency: "USD", figi: "BBG00TESTSYQ" });
    expect(candidateSymbols(subject, odd)).toMatchObject([{ symbol: "SYNQ", method: "openfigi_figi" }]);
    expect(figiHints(odd, subject)).toEqual({ figiSecurityType: null, figiMarketSector: null, figiExchCode: "US", figiName: "SYNTHETIC Q INC" });
    expect(figiHints([{ ...odd[0], ticker: "SYNQ" }], subject)).toMatchObject({ figiSecurityType: "Common Stock", figiMarketSector: "Equity", figiName: null });
  });

  it("skips duplicate candidates (the first method names it) and keeps every source that gave it", () => {
    const candidates = candidateSymbols(instrument({ symbol: "NVDA", exchange: "XNAS", figi: "BBG000BBJQV0" }), [
      { ticker: "NVDA", exchCode: "US", name: null, securityType: null, marketSector: null }
    ]);
    expect(candidates).toEqual([{ symbol: "NVDA", method: "openfigi_figi", sources: ["openfigi_figi"] }]);
    // A fund match OpenFIGI also lists is tried once, as both.
    const both = candidateSymbols(instrument({ symbol: "ROP.SE", exchange: "EBS", currency: "CHF", isin: "GB00ZZ998879" }), listings, [{ symbol: "ROG.SW", fund: true }]);
    expect(both).toEqual([{ symbol: "ROG.SW", method: "yahoo_isin", sources: ["yahoo_isin", "openfigi_isin"] }]);
  });
});

describe("choosing among candidates", () => {
  const check = (medianDeviation: string | null, medianCloseDeviation: string | null, passed: boolean | null = true): PriceCheck => ({
    anchors: passed === null ? 0 : 2,
    withinBand: passed === null ? 0 : 2,
    medianRatio: null,
    medianDeviation,
    medianCloseDeviation,
    maxDeviation: null,
    currencyPath: "EUR→EUR",
    passed,
    skipped: { noClose: 0, noFx: 0 }
  });
  const evaluation = (symbol: string, method: "openfigi_isin" | "yahoo_isin", priceCheck: PriceCheck): CandidateEvaluation => {
    const record = { symbol, method, outcome: priceCheck.passed ? ("passed" as const) : ("unverified" as const), detail: null };
    return { accepted: true, status: priceCheck.passed ? "RESOLVED" : "RESOLVED_UNVERIFIED", record, sources: [method], sharedRecord: record, priceCheck, fxSkips: [] } as unknown as CandidateEvaluation;
  };
  const failed = (symbol: string): CandidateEvaluation => {
    const record = { symbol, method: "openfigi_isin" as const, outcome: "not_found" as const, detail: null };
    return { accepted: false, failure: "not_found", priceCheck: null, record, sources: [record.method], sharedRecord: record, fxSkips: [] };
  };
  const chosen = (list: CandidateEvaluation[]) => chooseCandidate(list)?.record.symbol ?? null;

  it("ranks passing listings by median deviation, then distance from the close; a tie keeps the order", () => {
    expect(agreesBetter(check("0.001", "0.01"), check("0.002", "0"))).toBe(true);
    expect(agreesBetter(check("0.002", "0"), check("0.001", "0.01"))).toBe(false);
    // Inside both venues' session ranges (deviation 0), the closes decide.
    expect(agreesBetter(check("0", "0.0003"), check("0", "0.005"))).toBe(true);
    expect(agreesBetter(check("0", "0.005"), check("0", "0.005"))).toBe(false);
  });

  it("takes the closest passing listing, else the first unverified one an identifier provider gave, and never an unverified search match", () => {
    const unverified = check(null, null, null);
    expect(chosen([evaluation("XYZ.MI", "openfigi_isin", check("0", "0.005")), evaluation("XYZ.PA", "openfigi_isin", check("0", "0.0002"))])).toBe("XYZ.PA");
    expect(chosen([evaluation("XYZ.MI", "openfigi_isin", check("0", "0.005")), evaluation("XYZ.PA", "openfigi_isin", check("0", "0.005"))])).toBe("XYZ.MI");
    expect(chosen([evaluation("ABCDF", "openfigi_isin", unverified), failed("ABCD.L"), evaluation("ABCDG", "openfigi_isin", check("0.01", "0.01"))])).toBe("ABCDG");
    expect(chosen([evaluation("0P0000ZZZ1", "yahoo_isin", unverified), evaluation("ABCDF", "openfigi_isin", unverified)])).toBe("ABCDF");
    expect(chosen([evaluation("0P0000ZZZ1", "yahoo_isin", unverified), failed("ABCD.L")])).toBeNull();
    expect(chosen([evaluation("0P0000ZZZ1", "yahoo_isin", check("0.01", "0.01"))])).toBe("0P0000ZZZ1");
  });

  it("judges a candidate by every source that gave it, not only the first", () => {
    const unverified = check(null, null, null);
    const merged = (symbol: string, priceCheck: PriceCheck) => ({ ...evaluation(symbol, "yahoo_isin", priceCheck), sources: ["yahoo_isin", "openfigi_isin"] }) as CandidateEvaluation;
    // An unverified listing the search and OpenFIGI both gave is a fallback; the search's alone is not.
    expect(chosen([merged("ROG.SW", unverified)])).toBe("ROG.SW");
    expect(chosen([evaluation("ROG.SW", "yahoo_isin", unverified)])).toBeNull();
    // The own listing that OpenFIGI also gave is kept over a slightly closer one.
    const own = ownListingTest({ symbol: "ROG", exchange: "SIX" })!;
    expect(chooseCandidate([evaluation("ROG.VX", "openfigi_isin", check("0", "0.001")), merged("ROG.SW", check("0", "0.003"))], own)?.record.symbol).toBe("ROG.SW");
    expect(chooseCandidate([evaluation("ROG.VX", "openfigi_isin", check("0", "0.001")), evaluation("ROG.SW", "yahoo_isin", check("0", "0.003"))], own)?.record.symbol).toBe("ROG.VX");
  });

  it("keeps the instrument's own listing over one that is closer by less than half a point", () => {
    const own = ownListingTest({ symbol: "XYZ", exchange: "LSEETF" })!;
    expect([own("XYZ.L"), own("XYZ.MI"), own("XYZ"), own("XYZU.L")]).toEqual([true, false, false, false]);
    // Without an exchange, the ledger's ticker on any venue is its own listing.
    const anyVenue = ownListingTest({ symbol: "xyz", exchange: null })!;
    expect([anyVenue("XYZ.L"), anyVenue("XYZ.MI"), anyVenue("XYZ"), anyVenue("XYZU.L")]).toEqual([true, true, true, false]);
    expect(ownListingTest({ symbol: null, exchange: "LSEETF" })).toBeUndefined();
    // A share class is part of the ticker: the other class is never the own listing.
    for (const written of ["QRS.B", "QRS B", "qrs/b"]) {
      const classB = ownListingTest({ symbol: written, exchange: "NYSE" })!;
      expect([classB("QRS-B"), classB("QRS"), classB("QRS-A"), classB("QRS-B.L")], written).toEqual([true, false, false, false]);
    }
    // A ledger ticker written with its venue's suffix names that listing, not a class.
    const suffixed = ownListingTest({ symbol: "XYZ.L", exchange: null })!;
    expect([suffixed("XYZ.L"), suffixed("XYZ"), suffixed("XYZ.MI"), suffixed("XYZ-L")]).toEqual([true, false, false, false]);
    expect(ownListingTest({ symbol: "XYZ.L", exchange: "LSEETF" })!("XYZ.L")).toBe(true);
    expect(ownListingTest({ symbol: "XYZ.SE", exchange: null })!("XYZ.SW")).toBe(true);
    // On another venue the suffix reads as a class, as before.
    const classL = ownListingTest({ symbol: "XYZ.L", exchange: "NYSE" })!;
    expect([classL("XYZ-L"), classL("XYZ.L"), classL("XYZ")]).toEqual([true, false, false]);
    // A trailing dot is not part of the ticker.
    const dotted = ownListingTest({ symbol: "RR.", exchange: "XLON" })!;
    expect([dotted("RR.L"), dotted("RR"), dotted("RR-.L")]).toEqual([true, false, false]);
    // Interactive Brokers' listing-exchange codes map to the venue's suffix.
    expect(["LSEETF", "IBIS2", "AEB", "SBF", "BVME.ETF", "ARCA"].map((code) => yahooSuffixForExchange(code))).toEqual([".L", ".DE", ".AS", ".PA", ".MI", ""]);

    const pick = (list: CandidateEvaluation[]) => chooseCandidate(list, own)?.record.symbol ?? null;
    // Another venue's close fell a hair nearer: the trades cannot tell the two apart.
    expect(pick([evaluation("XYZ.L", "openfigi_isin", check("0", "0.004")), evaluation("XYZ.SW", "openfigi_isin", check("0", "0.0002"))])).toBe("XYZ.L");
    expect(pick([evaluation("XYZU.L", "openfigi_isin", check("0", "0.0002")), evaluation("XYZ.L", "openfigi_isin", check("0.003", "0.004"))])).toBe("XYZ.L");
    // Materially closer (more than half a point on either measure) still wins.
    expect(pick([evaluation("XYZ.L", "openfigi_isin", check("0.02", "0.02")), evaluation("XYZ.SW", "openfigi_isin", check("0", "0.0002"))])).toBe("XYZ.SW");
    expect(pick([evaluation("XYZ.L", "openfigi_isin", check("0", "0.0061")), evaluation("XYZ.SW", "openfigi_isin", check("0", "0.001"))])).toBe("XYZ.SW");
    // An own listing that did not pass, or was never verified, is not preferred.
    expect(pick([failed("XYZ.L"), evaluation("XYZ.SW", "openfigi_isin", check("0", "0.001"))])).toBe("XYZ.SW");
    expect(pick([evaluation("XYZ.L", "openfigi_isin", check(null, null, null)), evaluation("XYZ.SW", "openfigi_isin", check("0", "0.001"))])).toBe("XYZ.SW");
    // A listing only the search found is never preferred; it can still win by being closest.
    expect(pick([evaluation("XYZ.SW", "openfigi_isin", check("0", "0.0002")), evaluation("XYZ.L", "yahoo_isin", check("0", "0.004"))])).toBe("XYZ.SW");
    expect(pick([evaluation("XYZ.SW", "openfigi_isin", check("0", "0.004")), evaluation("XYZ.L", "yahoo_isin", check("0", "0.0002"))])).toBe("XYZ.L");
    // Of two own listings (no exchange known), the closer one.
    const pickAny = (list: CandidateEvaluation[]) => chooseCandidate(list, anyVenue)?.record.symbol ?? null;
    expect(pickAny([evaluation("XYZU.L", "openfigi_isin", check("0", "0")), evaluation("XYZ.MI", "openfigi_isin", check("0", "0.004")), evaluation("XYZ.L", "openfigi_isin", check("0", "0.002"))])).toBe("XYZ.L");
    expect(nearlyAgree(check("0", "0.005"), check("0.005", "0"))).toBe(true);
    expect(nearlyAgree(check("0", "0.0051"), check("0", "0"))).toBe(false);
  });

  it("lets the own listing in the trades' currency win outright over a listing that needed a conversion", () => {
    const converted = (symbol: string, method: "openfigi_isin" | "yahoo_isin", priceCheck: PriceCheck, needsConversion: boolean) =>
      ({ ...evaluation(symbol, method, priceCheck), needsConversion }) as CandidateEvaluation;
    const instrument = { symbol: "XYZ", exchange: "LSEETF" };
    const pick = (list: CandidateEvaluation[], on: { symbol: string; exchange: string | null } = instrument) =>
      chooseCandidate(list, ownListingTest(on), ownListingInTradeCurrencyTest(on))?.record.symbol ?? null;
    const own = converted("XYZ.L", "openfigi_isin", check("0", "0.012"), false);
    const euroLine = converted("XYZ.DE", "openfigi_isin", check("0", "0.001"), true);
    // A line in another currency sat a point nearer the trade's close: the own listing still wins.
    expect(pick([own, euroLine])).toBe("XYZ.L");
    expect(pick([euroLine, own])).toBe("XYZ.L");
    // The same choice when no FX was stored and that line could only be unverified.
    expect(pick([own, converted("XYZ.DE", "openfigi_isin", check(null, null, null), true)])).toBe("XYZ.L");
    // A listing in the trades' currency still competes under the near-tie margin.
    expect(pick([own, converted("XYZU.L", "openfigi_isin", check("0", "0.001"), false), euroLine])).toBe("XYZU.L");
    expect(pick([converted("XYZ.L", "openfigi_isin", check("0", "0.004"), false), converted("XYZU.L", "openfigi_isin", check("0", "0.001"), false), euroLine])).toBe("XYZ.L");
    // With no exchange known, the ledger's ticker on any venue is an own listing, and the line in the trades' currency
    // wins the same way: in either order, and whether the other line passed or could only be unverified.
    const noExchange = { symbol: "XYZ", exchange: null };
    expect(ownListingOnExchangeTest(noExchange)).toBeUndefined();
    expect(pick([own, euroLine], noExchange)).toBe("XYZ.L");
    expect(pick([euroLine, own], noExchange)).toBe("XYZ.L");
    expect(pick([converted("XYZ", "openfigi_isin", check("0", "0.012"), false), converted("XYZ.TO", "openfigi_isin", check("0", "0.0048"), true)], noExchange)).toBe("XYZ");
    expect(pick([converted("XYZ", "openfigi_isin", check("0", "0.012"), false), converted("XYZ.TO", "openfigi_isin", check(null, null, null), true)], noExchange)).toBe("XYZ");
    // Two lines in the trades' currency still compete by closeness; a line under another ticker is not an own listing.
    expect(pick([own, converted("XYZ.MI", "openfigi_isin", check("0", "0.001"), false), euroLine], noExchange)).toBe("XYZ.MI");
    expect(pick([converted("XYZU.L", "openfigi_isin", check("0", "0.012"), false), euroLine], noExchange)).toBe("XYZ.DE");
    // Not when the own listing came only from the search, or it needed a conversion itself.
    expect(pick([converted("XYZ.L", "yahoo_isin", check("0", "0.012"), false), euroLine], noExchange)).toBe("XYZ.DE");
    // A converted line the rule put out of the running does not come back as a near tie of the winner: another
    // ticker in the trades' currency agrees materially better than the own line, and the euro line sits within
    // the margin of that winner. In either order, and the same when the euro line could only be unverified.
    const other = converted("ALT", "openfigi_isin", check("0", "0.001"), false);
    const nearEuro = converted("XYZ.DE", "openfigi_isin", check("0", "0.002"), true);
    expect(pick([own, other, nearEuro], noExchange)).toBe("ALT");
    expect(pick([nearEuro, other, own], noExchange)).toBe("ALT");
    expect(pick([own, other, converted("XYZ.DE", "openfigi_isin", check(null, null, null), true)], noExchange)).toBe("ALT");
    // A file that states an exchange the suffix map does not know did say where it trades: the any-venue rule is
    // off, and the listings compete by closeness as before.
    const unmapped = { symbol: "XYZ", exchange: "ZZUNKNOWN" };
    expect(ownListingInTradeCurrencyTest(unmapped)).toBeUndefined();
    expect(pick([own, euroLine], unmapped)).toBe("XYZ.DE");
    expect(pick([converted("XYZ.L", "yahoo_isin", check("0", "0.012"), false), euroLine])).toBe("XYZ.DE");
    expect(pick([converted("XYZ.L", "openfigi_isin", check("0", "0.012"), true), euroLine])).toBe("XYZ.DE");
    // Another share class is never the own listing.
    const classB = { symbol: "QRS.B", exchange: "NYSE" };
    expect(pick([converted("QRS", "openfigi_isin", check("0", "0.012"), false), converted("QRS-B.DE", "openfigi_isin", check("0", "0.001"), true)], classB)).toBe("QRS-B.DE");
    expect(pick([converted("QRS-B", "openfigi_isin", check("0", "0.012"), false), converted("QRS.DE", "openfigi_isin", check("0", "0.001"), true)], classB)).toBe("QRS-B");
  });

  it("never takes a listing only a user's lookup or a model suggested unverified, nor prefers it as the own listing", () => {
    const unverified = check(null, null, null);
    const from = (symbol: string, sources: CandidateMethod[], priceCheck: PriceCheck) =>
      ({ ...evaluation(symbol, "openfigi_isin", priceCheck), record: { symbol, method: sources[0], outcome: priceCheck.passed ? "passed" : "unverified", detail: null }, sources }) as CandidateEvaluation;
    for (const method of ["user_lookup", "model_suggestion"] as const) {
      expect(TRUSTED_SOURCES.has(method), method).toBe(false);
      // Unverified: never the fallback, whether alone or after another guess.
      expect(chosen([from("ABC.L", [method], unverified)]), method).toBeNull();
      expect(chosen([evaluation("0P0000ZZZ1", "yahoo_isin", unverified), from("ABC.L", [method], unverified)]), method).toBeNull();
      // An identifier provider's unverified listing is still the fallback over it.
      expect(chosen([from("ABC.L", [method], unverified), evaluation("ABC.DE", "openfigi_isin", unverified)]), method).toBe("ABC.DE");
      // Passing: it can win by agreeing most closely.
      expect(chosen([evaluation("ABC.DE", "openfigi_isin", check("0", "0.02")), from("ABC.L", [method], check("0", "0.001"))]), method).toBe("ABC.L");
      // ...but it is never kept as the own listing over a closer one.
      const own = ownListingTest({ symbol: "ABC", exchange: "LSEETF" })!;
      expect(chooseCandidate([evaluation("ABC.DE", "openfigi_isin", check("0", "0.001")), from("ABC.L", [method], check("0", "0.003"))], own)?.record.symbol, method).toBe("ABC.DE");
      // Nor does it switch on the rule that the own listing in the trades' currency wins outright.
      const on = { symbol: "ABC", exchange: "LSEETF" };
      const ownLine = { ...from("ABC.L", [method], check("0", "0.012")), needsConversion: false } as CandidateEvaluation;
      const euroLine = { ...evaluation("ABC.DE", "openfigi_isin", check("0", "0.001")), needsConversion: true } as CandidateEvaluation;
      expect(chooseCandidate([ownLine, euroLine], ownListingTest(on), ownListingInTradeCurrencyTest(on))?.record.symbol, method).toBe("ABC.DE");
      // A listing a trusted source also named keeps that source's standing.
      expect(chosen([from("ABC.L", [method, "openfigi_isin"], unverified)]), method).toBe("ABC.L");
      expect(chosen([from("ABC.L", [method, "ledger_symbol"], unverified)]), method).toBe("ABC.L");
    }
    expect([...TRUSTED_SOURCES].sort()).toEqual(["exchange_suffix", "ledger_symbol", "manual", "openfigi_figi", "openfigi_isin"]);
  });

  it("makes a link due by its status and retry day", () => {
    const now = new Date("2024-01-12T10:00:00Z");
    const before = new Date("2024-01-12T00:00:00Z");
    const after = new Date("2024-01-13T00:00:00Z");
    expect(linkIsDue({ status: MarketLinkStatus.RESOLVED, nextAttemptAt: null }, now)).toBe(false);
    expect(linkIsDue({ status: MarketLinkStatus.RESOLVED, nextAttemptAt: before }, now)).toBe(true);
    expect(linkIsDue({ status: MarketLinkStatus.RESOLVED, nextAttemptAt: after }, now)).toBe(false);
    expect(linkIsDue({ status: MarketLinkStatus.RESOLVED_UNVERIFIED, nextAttemptAt: null }, now)).toBe(true);
    expect(linkIsDue({ status: MarketLinkStatus.RESOLVED_UNVERIFIED, nextAttemptAt: after }, now)).toBe(false);
    expect(linkIsDue({ status: MarketLinkStatus.UNRESOLVED, nextAttemptAt: before }, now)).toBe(true);
    expect(linkIsDue({ status: MarketLinkStatus.PRICE_CHECK_FAILED, nextAttemptAt: after }, now)).toBe(false);
    expect(linkIsDue({ status: MarketLinkStatus.MANUAL, nextAttemptAt: before }, now)).toBe(false);
    expect(linkIsDue({ status: MarketLinkStatus.NO_MARKET_DATA, nextAttemptAt: null }, now)).toBe(false);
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
    // The distance from the close ignores the range: |15.60/14.10 − 1| and |19.80/17.92 − 1|.
    expect(withRange.medianCloseDeviation).toBe("0.105647");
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

describe("market identifiers from the catalogue's canonical aliases", () => {
  // Synthetic identifiers whose check digits agree.
  const ISIN = "US0000WPRT01";
  const OTHER_ISIN = "US0000WPXA04";
  const alias = (aliasType: string, aliasValue: string, instrumentId = "i1") => ({ instrumentId, aliasType, aliasValue });

  it("takes an ISIN learned after the instrument was created, so resolution searches by it", () => {
    const bare = instrument({ symbol: "WPRT", exchange: "NYSE" });
    expect(figiJobFor(bare)).toBeNull();
    const learned = withCanonicalIdentifiers(bare, [alias("isin", ISIN), alias("isin", "US0000WPCH02", "i2")]);
    expect(learned).toMatchObject({ isin: ISIN, figi: null });
    expect(figiJobFor(learned)).toEqual({ idType: "ID_ISIN", idValue: ISIN });
    expect(isinSearchFor(learned)).toBe(ISIN);
    expect(withCanonicalIdentifiers(bare, [alias("figi", "BBG000WPXC05")]).figi).toBe("BBG000WPXC05");
  });

  it("keeps the column over a disagreeing alias, and takes nothing from aliases that disagree or are not of their shape", () => {
    expect(withCanonicalIdentifiers(instrument({ isin: ISIN }), [alias("isin", OTHER_ISIN)]).isin).toBe(ISIN);
    expect(withCanonicalIdentifiers(instrument({}), [alias("isin", ISIN), alias("isin", OTHER_ISIN)]).isin).toBeNull();
    expect(withCanonicalIdentifiers(instrument({}), [alias("isin", "US0000WPRT02")]).isin).toBeNull();
    const unchanged = instrument({ isin: ISIN });
    expect(withCanonicalIdentifiers(unchanged, [alias("isin", ISIN)])).toBe(unchanged);
  });
});

describe("suggested listings a run fetches, and those left unchecked", () => {
  it("fetches those no other source tried, each once, at most two, in the model's order", () => {
    expect(suggestionsToTry([" SYNA.L ", "SYNB.DE", "SYNA.L", "SYNC.PA"], new Set())).toEqual(["SYNA.L", "SYNB.DE"]);
    expect(suggestionsToTry(["SYNA.L", "SYNB.DE", "SYNC.PA"], new Set(["SYNA.L"]))).toEqual(["SYNB.DE", "SYNC.PA"]);
    expect(suggestionsToTry(["not a ticker", ""], new Set())).toEqual([]);
  });

  it("says a suggestion is unchecked until a record of the model's method names it", () => {
    const own = { symbol: "SYNA", method: "ledger_symbol" };
    // The run that asked had no time left: only the identifier pass is on record.
    expect(suggestionsLeftUnchecked(["SYNB.DE"], [own])).toBe(true);
    expect(suggestionsLeftUnchecked(["SYNB.DE"], [])).toBe(true);
    expect(suggestionsLeftUnchecked(["SYNB.DE"], [own, { symbol: "SYNB.DE", method: "model_suggestion" }])).toBe(false);
    // One of two fetched before the time ran out.
    expect(suggestionsLeftUnchecked(["SYNB.DE", "SYNC.PA"], [{ symbol: "SYNB.DE", method: "model_suggestion" }])).toBe(true);
    // A third suggestion is never fetched by a run, and one another source tried needs no fetch.
    const both = [{ symbol: "SYNB.DE", method: "model_suggestion" }, { symbol: "SYNC.PA", method: "model_suggestion" }];
    expect(suggestionsLeftUnchecked(["SYNB.DE", "SYNC.PA", "SYND.MI"], both)).toBe(false);
    expect(suggestionsLeftUnchecked(["SYNA"], [own])).toBe(false);
    expect(suggestionsLeftUnchecked([], [own])).toBe(false);
  });
});
