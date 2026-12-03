import { describe, expect, it } from "vitest";
import {
  aliasProblem,
  checkInstrumentIdentity,
  normalizeInstrumentIdentity,
  checkInstrumentText,
  isAssetType,
  isContractId,
  isCurrencyCode,
  isCusip,
  isExchangeCode,
  isFigi,
  isInstrumentName,
  isIsin,
  isTickerSymbol,
  isValidFigi
} from "@/lib/ledger/identifiers";
import { CLASSIFICATION_SEED } from "@/lib/analytics/classification/seed";

describe("instrument identifier shapes (review 2, finding 3)", () => {
  it("accepts every symbol the classification seed and the fixtures use", () => {
    const seed = CLASSIFICATION_SEED.flatMap((entry) => entry.keys)
      .filter((key) => key.startsWith("symbol:"))
      .map((key) => key.slice("symbol:".length).split("@")[0]);
    const fixtures = ["XMPL", "SMPL", "VWRP", "GNRC", "ABC", "ZZPROBE", "CNRYSTM", "CNRYTKR", "LCNRY", "LCSTM"];
    const shapes = ["BRK.B", "BRK-B", "BRK/B", "BRK B", "VUSA.L", "ASML.AS", "VNGA80.MI", "0700", "005930.KS", "RR.", "BT.A", "VUSAl", "P911.DE"];
    for (const symbol of [...seed, ...fixtures, ...shapes]) expect(isTickerSymbol(symbol), symbol).toBe(true);
    expect(seed.length).toBeGreaterThan(100);
  });

  it("refuses free text as a symbol", () => {
    for (const text of ["", "Apple Inc. ordinary shares", "free text", "A  B", "../../etc", "AAPL?x=1", "<b>", ".ABC", "A".repeat(25), "AAPL\n"]) {
      expect(isTickerSymbol(text), text).toBe(false);
    }
  });

  it("accepts ISINs with a check digit that agrees, and nothing else", () => {
    const seed = CLASSIFICATION_SEED.flatMap((entry) => entry.keys).filter((key) => key.startsWith("isin:")).map((key) => key.slice(5));
    for (const isin of [...seed, "US0378331005", "GB00B03MLX29", "IE00BK5BQT80", "US99999XMP17", "GB00SAMPLE09", "XS0GENERIC00"]) expect(isIsin(isin), isin).toBe(true);
    for (const isin of ["US0378331006", "US99999XMP10", "us0378331005", "US037833100", "Free text here", "XS0LOGCANARY"]) expect(isIsin(isin), isin).toBe(false);
  });

  it("checks a FIGI's shape and a name's length and characters", () => {
    expect(isFigi("BBG000B9XRY4")).toBe(true);
    expect(isFigi("BBG000ORIGINAL")).toBe(false);
    expect(isInstrumentName("Vanguard FTSE All-World UCITS ETF (USD) Accumulating")).toBe(true);
    expect(isInstrumentName("x".repeat(121))).toBe(false);
    expect(isInstrumentName("Name\u0000")).toBe(false);
  });

  it("upper-cases an ISIN and names the field that fails", () => {
    expect(checkInstrumentText({ symbol: " VWRP ", isin: "ie00bk5bqt80", name: "Vanguard" })).toEqual({ ok: true, symbol: "VWRP", isin: "IE00BK5BQT80", name: "Vanguard" });
    expect(checkInstrumentText({ isin: "IE00BK5BQT81" })).toMatchObject({ ok: false, reason: expect.stringContaining("is not a valid ISIN") });
    expect(checkInstrumentText({ symbol: "free text with many words" })).toMatchObject({ ok: false, reason: expect.stringContaining("is not a ticker") });
  });
});

describe("the catalogue's write boundary (WP22, review finding 4)", () => {
  it("checks a CUSIP's and a FIGI's check digit", () => {
    for (const cusip of ["037833100", "123456782", "00000D101"]) expect(isCusip(cusip), cusip).toBe(true);
    for (const cusip of ["123456789", "03783310", "037833100X", "free text", "o37833100"]) expect(isCusip(cusip), cusip).toBe(false);
    for (const figi of ["BBG000B9XRY4", "BBG000BLNNH6", "BBG000TST004", "BBG000BBK0R0"]) expect(isValidFigi(figi), figi).toBe(true);
    // A wrong check digit, a vowel, the shape alone, a reserved prefix, lower case, too long.
    for (const figi of ["BBG000B9XRY5", "BBG00TEST001", "BBG000000AB1", "GBG000B9XRY4", "bbg000b9xry4", "BBG000ORIGINAL"]) {
      expect(isValidFigi(figi), figi).toBe(false);
    }
    expect(isFigi("BBG00TEST001")).toBe(true);
  });

  it("checks exchange, currency, asset type, and contract id shapes", () => {
    for (const exchange of ["NASDAQ", "NYSE", "LSEETF", "IBIS2", "XNAS", "BATS-EU", "X.LON"]) expect(isExchangeCode(exchange), exchange).toBe(true);
    for (const exchange of ["nyse", "NYSE; drop", "NEW YORK", "", "A".repeat(25), "NYSE\n"]) expect(isExchangeCode(exchange), exchange).toBe(false);
    for (const currency of ["USD", "GBP", "GBX"]) expect(isCurrencyCode(currency), currency).toBe(true);
    for (const currency of ["usd", "GBp", "US", "USDX", "£"]) expect(isCurrencyCode(currency), currency).toBe(false);
    for (const type of ["fund", "option", "closed_end_fund"]) expect(isAssetType(type), type).toBe(true);
    for (const type of ["Fund", "free text", "", "fund!"]) expect(isAssetType(type), type).toBe(false);
    for (const conid of ["1", "265598", "123456789012"]) expect(isContractId(conid), conid).toBe(true);
    for (const conid of ["", "1234567890123", "26559 8", "ABC", "-1"]) expect(isContractId(conid), conid).toBe(false);
  });

  it("accepts exactly the aliases the importers write", () => {
    for (const alias of [
      { source: "canonical", aliasType: "symbol", aliasValue: "ABC" },
      { source: "canonical", aliasType: "symbol", aliasValue: "ABC B:NYSE" },
      { source: "canonical", aliasType: "isin", aliasValue: "US00000ABC09" },
      { source: "canonical", aliasType: "cusip", aliasValue: "037833100" },
      { source: "canonical", aliasType: "figi", aliasValue: "BBG000TST004" },
      { source: "trading212", aliasType: "symbol", aliasValue: "ABC" },
      { source: "schwab", aliasType: "symbol", aliasValue: "ABC.B" },
      { source: "ibkr", aliasType: "symbol", aliasValue: "ABC" },
      { source: "ibkr", aliasType: "conid", aliasValue: "265598" }
    ]) {
      expect(aliasProblem(alias), JSON.stringify(alias)).toBeNull();
    }
    const problems = [
      { source: "my-broker", aliasType: "symbol", aliasValue: "ABC" },
      { source: "canonical", aliasType: "conid", aliasValue: "1" },
      { source: "canonical", aliasType: "symbol", aliasValue: "ABC:nyse" },
      { source: "canonical", aliasType: "symbol", aliasValue: "ABC:NYSE:X" },
      { source: "canonical", aliasType: "isin", aliasValue: "US00000ABC08" },
      { source: "trading212", aliasType: "conid", aliasValue: "1" },
      { source: "trading212", aliasType: "note", aliasValue: "free text" },
      { source: "trading212", aliasType: "symbol", aliasValue: "free text here" },
      { source: "ibkr", aliasType: "conid", aliasValue: "12a" },
      { source: "ibkr", aliasType: "constructor", aliasValue: "1" }
    ].map(aliasProblem);
    expect(problems.every(Boolean)).toBe(true);
    expect(problems[0]).toContain("does not name the canonical identifiers or a catalogue broker");
    expect(problems[1]).toContain("is not a kind of alias that source has");
    expect(problems[8]).toContain("not of its shape");
  });

  it("checks every field of an identity that can reach the catalogue", () => {
    const good = {
      symbol: "ABC B",
      isin: "us00000abc09",
      cusip: "037833100",
      figi: "bbg000tst004",
      name: "ABC Corp class B",
      exchange: "NYSE",
      currency: "USD",
      assetType: "fund",
      aliases: [
        { source: "ibkr", aliasType: "conid", aliasValue: "111" },
        // A broker outside the catalogue never reaches a shared row; resolution drops it.
        { source: "my-broker", aliasType: "anything", aliasValue: "free text" }
      ]
    };
    // What passed is returned in the form the catalogue stores: identifiers upper-cased.
    expect(checkInstrumentIdentity(good)).toEqual({ ok: true, identity: { ...good, isin: "US00000ABC09", figi: "BBG000TST004" } });
    expect(checkInstrumentIdentity({ symbol: "ABC", exchange: "" })).toEqual({ ok: true, identity: { symbol: "ABC", exchange: "" } });
    const reason = (change: Record<string, unknown>) => {
      const checked = checkInstrumentIdentity({ ...good, ...change });
      return checked.ok ? null : checked.reason;
    };
    expect(reason({ symbol: "free text with words" })).toContain("is not a ticker");
    expect(reason({ isin: "US00000ABC08" })).toContain("is not a valid ISIN");
    expect(reason({ cusip: "123456789" })).toContain("is not a valid CUSIP");
    expect(reason({ figi: "BBG00TEST001" })).toContain("is not a valid FIGI");
    expect(reason({ exchange: "New York" })).toContain("is not an exchange code");
    expect(reason({ currency: "dollars" })).toContain("is not a currency code");
    expect(reason({ assetType: "Exchange traded fund" })).toContain("is not an asset type");
    expect(reason({ name: "x".repeat(121) })).toContain("longer than 120 characters");
    expect(reason({ aliases: [{ source: "ibkr", aliasType: "conid", aliasValue: "not digits" }] })).toContain("not of its shape");
    expect(reason({ aliases: [{ source: "trading212", aliasType: "isin", aliasValue: "US00000ABC09" }] })).toContain("is not a kind of alias");
  });

  it("returns the text it checked, never the text as given", () => {
    // A symbol and name with surrounding white space, a line break ending the name: the checked
    // identity, the one the catalogue looks up and stores, is the trimmed text.
    const checked = checkInstrumentIdentity({ symbol: "  ABC  ", name: "ABC Corp\n", isin: " us00000abc09 ", cusip: "", exchange: "NYSE" });
    expect(checked).toEqual({ ok: true, identity: { symbol: "ABC", name: "ABC Corp", isin: "US00000ABC09", exchange: "NYSE" } });
    expect(normalizeInstrumentIdentity({ symbol: " ", name: "\t" })).toEqual({});
    // A control character inside the name is still refused.
    const refused = checkInstrumentIdentity({ symbol: "ABC", name: "ABC\nCorp" });
    expect(refused.ok).toBe(false);
  });
});

