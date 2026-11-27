import { describe, expect, it } from "vitest";
import { chainExposureSources, wholeInstrumentExposure } from "@/lib/analytics/classification/exposure";
import { buildSeedIndex, defaultSeedIndex, resolveClassification, stockRegionFromListing, type ClassifiableInstrument } from "@/lib/analytics/classification/resolve";
import { classificationOptions, classificationOverrideSchema, instrumentTypeOf } from "@/lib/analytics/classification/taxonomy";

const base: ClassifiableInstrument = { id: "i1", name: "Example Holdings Inc", symbol: "EXMP", isin: "US0000000001", figi: null, exchange: "XNAS", currency: "USD" };

const seed = buildSeedIndex([{ keys: ["isin:US0000000001"], classification: { sector: "INDUSTRIALS", region: "GLOBAL" } }]);

describe("resolveClassification", () => {
  it("applies precedence user > seed > provider > heuristic > none, per field", () => {
    const resolved = resolveClassification({
      instrument: base,
      hints: { yahooInstrumentType: "EQUITY" },
      seed,
      override: { sector: "UTILITIES" }
    });
    expect(resolved.sector).toEqual({ value: "UTILITIES", source: "user" });
    expect(resolved.region).toEqual({ value: "GLOBAL", source: "seed" });
    expect(resolved.vehicle).toEqual({ value: "STOCK", source: "provider" });
    expect(resolved.assetClass).toEqual({ value: "EQUITY", source: "provider" });
    expect(resolved.country).toEqual({ value: "", source: "none" });

    const bare = resolveClassification({ instrument: { ...base, isin: null }, hints: null, seed, override: null });
    expect(bare.vehicle).toEqual({ value: "UNCLASSIFIED", source: "none" });
    expect(bare.sector).toEqual({ value: "UNCLASSIFIED", source: "none" });
  });

  it("derives a region from the listing venue only for a STOCK", () => {
    const stock = resolveClassification({ instrument: { ...base, isin: null }, hints: { figiSecurityType: "Common Stock" }, seed, override: null });
    expect(stock.region).toEqual({ value: "US", source: "heuristic" });
    const londonStock = resolveClassification({ instrument: { ...base, isin: null, symbol: "BARC.L", exchange: null, currency: "GBX" }, hints: { yahooInstrumentType: "EQUITY" }, seed, override: null });
    expect(londonStock.region.value).toBe("UK");
    // A London-listed fund tracking nothing recognisable gets no region from its venue.
    const fund = resolveClassification({ instrument: { ...base, isin: null, name: "Example Opportunities UCITS ETF", symbol: "EXOP.L", exchange: "XLON", currency: "GBP" }, hints: null, seed, override: null });
    expect(fund.vehicle).toEqual({ value: "ETF", source: "heuristic" });
    expect(fund.region).toEqual({ value: "UNCLASSIFIED", source: "none" });
    expect(stockRegionFromListing({ ...base, exchange: null, symbol: "MC.PA", currency: "EUR" })).toBe("EUROPE_EX_UK");
  });

  it("an unknown taxonomy value is rejected by the schema and ignored when stored", () => {
    expect(classificationOverrideSchema.safeParse({ sector: "SPACE_TOURISM" }).success).toBe(false);
    expect(classificationOverrideSchema.safeParse({ region: "CASH" }).success).toBe(false);
    expect(classificationOverrideSchema.safeParse({ country: "GBR" }).success).toBe(false);
    expect(classificationOverrideSchema.safeParse({}).success).toBe(false);
    expect(classificationOverrideSchema.safeParse({ sector: "health_care", region: null }).data).toEqual({ sector: "HEALTH_CARE", region: null });
    const resolved = resolveClassification({ instrument: base, hints: null, seed, override: { sector: "SPACE_TOURISM" } });
    expect(resolved.sector).toEqual({ value: "INDUSTRIALS", source: "seed" });
  });

  it("classifies the seeded UCITS ETFs, gold, and US stocks", () => {
    const iitu = resolveClassification({ instrument: { id: "x", name: "iShares S&P 500 Information Technology Sector UCITS ETF", symbol: "IITU.L", isin: null, figi: null, exchange: null, currency: "GBP" }, hints: null, seed: defaultSeedIndex, override: null });
    expect([iitu.assetClass.value, iitu.vehicle.value, iitu.sector.value, iitu.region.value, iitu.sector.source]).toEqual(["EQUITY", "ETF", "INFORMATION_TECHNOLOGY", "US", "seed"]);
    const sgln = resolveClassification({ instrument: { id: "y", name: "iShares Physical Gold ETC", symbol: "SGLN.L", isin: null, figi: null, exchange: null, currency: "GBX" }, hints: null, seed: defaultSeedIndex, override: null });
    expect([sgln.assetClass.value, sgln.vehicle.value, sgln.sector.value, sgln.region.value]).toEqual(["COMMODITY", "ETC", "PRECIOUS_METALS", "GLOBAL"]);
    const nvda = resolveClassification({ instrument: { id: "z", name: "NVIDIA", symbol: "NVDA", isin: null, figi: null, exchange: null, currency: "USD" }, hints: null, seed: defaultSeedIndex, override: null });
    expect([nvda.vehicle.value, nvda.sector.value, nvda.region.value]).toEqual(["STOCK", "INFORMATION_TECHNOLOGY", "US"]);
    // A bare US ticker never matches a foreign line with another currency.
    const other = resolveClassification({ instrument: { id: "w", name: "Not NVIDIA", symbol: "NVDA", isin: null, figi: null, exchange: null, currency: "EUR" }, hints: null, seed: defaultSeedIndex, override: null });
    expect(other.sector.source).not.toBe("seed");
  });

  it("names a fund's region from its index, not its venue", () => {
    const india = resolveClassification({ instrument: { id: "q", name: "Franklin FTSE India UCITS ETF", symbol: "XXIN.L", isin: null, figi: null, exchange: "XLON", currency: "GBP" }, hints: null, seed: defaultSeedIndex, override: null });
    expect([india.region.value, india.country.value, india.region.source]).toEqual(["EMERGING", "IN", "heuristic"]);
    const health = resolveClassification({ instrument: { id: "h", name: "Example MSCI World Health Care UCITS ETF", symbol: "XXHC.L", isin: null, figi: null, exchange: null, currency: "GBP" }, hints: null, seed: defaultSeedIndex, override: null });
    expect([health.sector.value, health.region.value]).toEqual(["HEALTH_CARE", "GLOBAL"]);
  });
});

describe("taxonomy helpers and exposure seam", () => {
  it("maps vehicles to instrument types", () => {
    expect(["STOCK", "ETF", "FUND", "INVESTMENT_TRUST", "ETC", "OTHER", "UNCLASSIFIED"].map(instrumentTypeOf)).toEqual(["STOCK", "FUND", "FUND", "FUND", "ETC", "OTHER", "OTHER"]);
    expect(classificationOptions().sector.some((o) => o.value === "CASH")).toBe(false);
    expect(classificationOptions().region[0]).toEqual({ value: "US", label: "United States" });
  });

  it("whole-instrument exposure puts each instrument wholly in its bucket; chains fall back", () => {
    const whole = wholeInstrumentExposure((id, dimension) => (id === "a" && dimension === "sector" ? "ENERGY" : null));
    expect(whole.exposures("a", "sector", "2026-01-01")).toEqual([{ bucket: "ENERGY", weight: 1 }]);
    expect(whole.exposures("b", "sector", "2026-01-01")).toBeNull();
    const lookThrough = { exposures: (id: string) => (id === "b" ? [{ bucket: "US", weight: 0.6 }, { bucket: "UK", weight: 0.4 }] : null) };
    const chained = chainExposureSources(lookThrough, whole);
    expect(chained.exposures("b", "region", "2026-01-01")).toHaveLength(2);
    expect(chained.exposures("a", "sector", "2026-01-01")).toEqual([{ bucket: "ENERGY", weight: 1 }]);
  });

  it("gives non-equity instruments a meaningful sector", () => {
    const resolve = (name: string, symbol: string) => resolveClassification({ instrument: { id: name, name, symbol, isin: null, figi: null, exchange: null, currency: "GBP" }, hints: { yahooInstrumentType: "ETF" }, seed: defaultSeedIndex, override: null });
    expect(resolve("Example Physical Silver ETC", "XXAG.L").sector.value).toBe("PRECIOUS_METALS");
    expect(resolve("Example Broad Commodities Swap UCITS ETF", "XXCM.L")).toMatchObject({ assetClass: { value: "COMMODITY" }, sector: { value: "COMMODITIES" } });
    expect(resolve("Example Bloomberg Enhanced Roll Yield UCITS ETF", "XXRY.L").sector.value).toBe("COMMODITIES");
    expect(resolve("Example UK Gilts UCITS ETF", "XXGI.L")).toMatchObject({ assetClass: { value: "BOND" }, sector: { value: "FIXED_INCOME" } });
    expect(resolve("Example FTSE Developed Europe ex UK UCITS ETF", "XXEU.L").region.value).toBe("EUROPE_EX_UK");
    // A legacy override to "Not applicable" stays valid.
    expect(classificationOverrideSchema.safeParse({ sector: "NOT_APPLICABLE" }).success).toBe(true);
  });

  it("the seed classifies every open holding of the first real ledger in all four fields", () => {
    // Public tickers and names; currency is the listing's trading currency.
    const open: Array<[string, string, string]> = [
      ["ALAB", "USD", "Astera Labs, Inc."],
      ["ASML.AS", "EUR", "ASML Holding N.V."],
      ["CNX1.L", "GBX", "iShares NASDAQ 100 UCITS ETF USD (Acc)"],
      ["COHR", "USD", "Coherent Corp."],
      ["CSP1.L", "GBX", "iShares Core S&P 500 UCITS ETF USD (Acc)"],
      ["FRIN.L", "GBP", "Franklin FTSE India UCITS ETF"],
      ["IITU.L", "GBX", "iShares S&P 500 Information Technology Sector UCITS ETF USD (Acc)"],
      ["META", "USD", "Meta Platforms Inc. Class A Common Stock"],
      ["MGT.PA", "EUR", "Amundi DJ Global Titans 50 UCITS ETF Dist"],
      ["MRVL", "USD", "Marvell Technology, Inc."],
      ["MXL", "USD", "MaxLinear, Inc."],
      ["NVDA", "USD", "NVIDIA Corporation"],
      ["ROLG.L", "GBP", "iShares Enhanced Roll Yield Index Fund"],
      ["RUM", "USD", "RUM Group Inc. Class A Common Stock"],
      ["SGLN.L", "GBX", "iShares Physical Gold ETC"],
      ["SNDK", "USD", "Sandisk Corp."],
      ["VRT", "USD", "Vertiv Holdings Co Class A Common Stock"],
      ["VUAG.L", "GBP", "Vanguard S&P 500 UCITS ETF (USD) Accumulating (VUAA)"],
      ["VUKG.L", "GBP", "Vanguard FTSE 100 UCITS ETF (GBP) Accumulating"],
      ["XDWH.L", "USD", "Xtrackers (IE) Public Limited Company - Xtrackers MSCI World Health Care UCITS ETF"]
    ];
    for (const [symbol, currency, name] of open) {
      const c = resolveClassification({ instrument: { id: symbol, name, symbol, isin: null, figi: null, exchange: null, currency }, hints: null, seed: defaultSeedIndex, override: null });
      for (const field of ["assetClass", "vehicle", "sector", "region"] as const) {
        expect(c[field].source, `${symbol} ${field}`).toBe("seed");
        expect(c[field].value, `${symbol} ${field}`).not.toBe("UNCLASSIFIED");
      }
    }
  });
});
