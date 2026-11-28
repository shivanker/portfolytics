import { describe, expect, it } from "vitest";
import { checkInstrumentText, isFigi, isInstrumentName, isIsin, isTickerSymbol } from "@/lib/ledger/identifiers";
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
