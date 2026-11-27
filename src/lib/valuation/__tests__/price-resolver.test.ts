import { describe, expect, it } from "vitest";
import { D, Decimal } from "@/lib/decimal";
import { buildFallbackAnchors, collectLedgerSplits, splitFactorsByInstrument } from "@/lib/valuation/fallback";
import { createFxResolver } from "@/lib/valuation/fx-resolver";
import type { ValuationInputs, ValuationTransaction } from "@/lib/valuation/inputs";
import { createPriceResolver } from "@/lib/valuation/price-resolver";
import { closes, fxRows, LDN, link, tx, XYZ } from "./builders";

function resolverFor(params: {
  transactions?: ValuationTransaction[];
  links?: ValuationInputs["links"];
  prices?: ValuationInputs["prices"];
  snapshotAnchors?: ValuationInputs["snapshotAnchors"];
  fx?: ValuationInputs["fxRows"];
  providerSplits?: ValuationInputs["providerSplits"];
}) {
  const transactions = params.transactions ?? [];
  const dates = transactions.map((t) => t.localDate);
  const fx = createFxResolver(params.fx ?? [], "EUR");
  const fallback = buildFallbackAnchors({
    transactions,
    dates,
    snapshotAnchors: params.snapshotAnchors ?? [],
    splits: splitFactorsByInstrument(collectLedgerSplits(transactions, dates)),
    fx
  });
  return createPriceResolver({ links: params.links ?? new Map(), prices: params.prices ?? new Map(), fallback, providerSplits: params.providerSplits });
}

const buy = (date: string, price: string, quantity = "10", currency = "USD", instrument = XYZ) =>
  tx({ date, type: "BUY", instrument, currency, quantity, price, amount: D(price).times(quantity).neg().toFixed() });
const sell = (date: string, price: string, quantity = "10", currency = "USD", instrument = XYZ) =>
  tx({ date, type: "SELL", instrument, currency, quantity: D(quantity).neg().toFixed(), price, amount: D(price).times(quantity).toFixed() });

describe("price resolver: market path", () => {
  const resolver = resolverFor({
    transactions: [buy("2024-01-01", "90")],
    links: new Map([[XYZ.id, link("mkt-XYZ", "USD")]]),
    prices: new Map([["mkt-XYZ", closes({ "2024-01-03": "100", "2024-01-04": "101" })]])
  });

  it("uses the latest close on or before the day: MARKET up to 5 days, then MARKET_STALE", () => {
    expect(resolver.priceOn(XYZ.id, "2024-01-04")).toMatchObject({ price: D(101), currency: "USD", priceDate: "2024-01-04", source: "MARKET" });
    expect(resolver.priceOn(XYZ.id, "2024-01-09")).toMatchObject({ priceDate: "2024-01-04", source: "MARKET", marketAgeDays: 5 });
    expect(resolver.priceOn(XYZ.id, "2024-01-10")).toMatchObject({ priceDate: "2024-01-04", source: "MARKET_STALE", marketAgeDays: 6 });
  });

  it("falls through to the fallback chain before the listing's first close", () => {
    expect(resolver.priceOn(XYZ.id, "2024-01-02")).toMatchObject({ price: D(90), source: "TRADE_CARRIED", priceDate: "2024-01-01" });
    expect(resolver.explain(XYZ.id, "2024-01-02").market).toMatchObject({ used: false, reason: "BEFORE_FIRST_CLOSE", firstCloseDate: "2024-01-03" });
  });

  it("uses the listing's quote currency, not the instrument's, and keeps pence", () => {
    const pence = resolverFor({
      links: new Map([[LDN.id, link("mkt-LDN", "GBp")]]),
      prices: new Map([["mkt-LDN", closes({ "2024-01-03": "1234.5" })]])
    });
    expect(pence.priceOn(LDN.id, "2024-01-03")).toMatchObject({ currency: "GBX", price: D("1234.5") });
  });

  it("ignores listings of links that are not market links", () => {
    for (const status of ["NO_MARKET_DATA", "UNRESOLVED", "PRICE_CHECK_FAILED"] as const) {
      const other = resolverFor({
        transactions: [buy("2024-01-01", "90")],
        links: new Map([[XYZ.id, link("mkt-XYZ", "USD", status)]]),
        prices: new Map([["mkt-XYZ", closes({ "2024-01-03": "100" })]])
      });
      expect(other.priceOn(XYZ.id, "2024-01-03").source).toBe("TRADE_CARRIED");
    }
  });
});

describe("price resolver: carrying a close across a split", () => {
  // 10 shares bought, then an 8-for-1 split (+70 shares) on 2024-03-06.
  const links = new Map([[XYZ.id, link("mkt-XYZ", "USD")]]);
  const split = (date: string) => tx({ date, type: "SPLIT", instrument: XYZ, currency: "USD", quantity: "70", amount: "0" });
  const preSplitCloses = closes({ "2024-03-04": "800", "2024-03-05": "760" });
  const providerSplit = new Map([["mkt-XYZ", [{ exDate: "2024-03-06", ratio: D(8) }]]]);

  it("divides a carried pre-split close by the provider's ratio when the ex-date close is missing", () => {
    const resolver = resolverFor({
      transactions: [buy("2024-03-01", "800"), split("2024-03-06")],
      links,
      prices: new Map([["mkt-XYZ", preSplitCloses]]),
      providerSplits: providerSplit
    });
    expect(resolver.priceOn(XYZ.id, "2024-03-05")).toMatchObject({ price: D(760), priceDate: "2024-03-05" });
    expect(resolver.priceOn(XYZ.id, "2024-03-05").carriedSplitFactor).toBeUndefined();
    const exDate = resolver.priceOn(XYZ.id, "2024-03-06");
    expect(exDate).toMatchObject({ priceDate: "2024-03-05", source: "MARKET", marketAgeDays: 1 });
    expect(exDate.price?.toFixed()).toBe("95");
    expect(exDate.carriedSplitFactor?.toFixed()).toBe("8");
    expect(resolver.priceOn(XYZ.id, "2024-03-08").price?.toFixed()).toBe("95");
    expect(resolver.explain(XYZ.id, "2024-03-06").market).toMatchObject({ used: true, rawClose: D(760), closeDate: "2024-03-05" });
  });

  it("uses the ledger's own split when the provider does not list it yet", () => {
    const resolver = resolverFor({
      transactions: [buy("2024-03-01", "800"), split("2024-03-06")],
      links,
      prices: new Map([["mkt-XYZ", preSplitCloses]])
    });
    expect(resolver.priceOn(XYZ.id, "2024-03-05").price?.toFixed()).toBe("760");
    expect(resolver.priceOn(XYZ.id, "2024-03-06").price?.toFixed()).toBe("95");
    expect(resolver.priceOn(XYZ.id, "2024-03-07").price?.toFixed()).toBe("95");
  });

  it("leaves a close alone once the post-split close exists", () => {
    const resolver = resolverFor({
      transactions: [buy("2024-03-01", "800"), split("2024-03-06")],
      links,
      prices: new Map([["mkt-XYZ", closes({ "2024-03-04": "800", "2024-03-05": "760", "2024-03-06": "96" })]]),
      providerSplits: providerSplit
    });
    expect(resolver.priceOn(XYZ.id, "2024-03-06").price?.toFixed()).toBe("96");
    expect(resolver.priceOn(XYZ.id, "2024-03-07").price?.toFixed()).toBe("96");
    expect(resolver.priceOn(XYZ.id, "2024-03-07").carriedSplitFactor).toBeUndefined();
  });

  it("does not divide twice when the ledger dates the split a day after the provider's ex-date", () => {
    const resolver = resolverFor({
      transactions: [buy("2024-03-01", "800"), split("2024-03-07")],
      links,
      prices: new Map([["mkt-XYZ", preSplitCloses]]),
      providerSplits: providerSplit
    });
    expect(resolver.priceOn(XYZ.id, "2024-03-06").price?.toFixed()).toBe("95");
    expect(resolver.priceOn(XYZ.id, "2024-03-07").price?.toFixed()).toBe("95");
    expect(resolver.priceOn(XYZ.id, "2024-03-09").price?.toFixed()).toBe("95");
  });

  it("does not adjust a carried close when no split fell in between", () => {
    const resolver = resolverFor({
      transactions: [buy("2024-03-01", "800"), split("2024-03-06")],
      links,
      prices: new Map([["mkt-XYZ", closes({ "2024-03-06": "96", "2024-03-07": "97" })]]),
      providerSplits: providerSplit
    });
    expect(resolver.priceOn(XYZ.id, "2024-03-10")).toMatchObject({ price: D(97), priceDate: "2024-03-07" });
    expect(resolver.priceOn(XYZ.id, "2024-03-10").carriedSplitFactor).toBeUndefined();
  });
});

describe("price resolver: fallback chain", () => {
  it("interpolates log-linearly: 100 on day 0 and 121 on day 2 give 110 on day 1", () => {
    const resolver = resolverFor({ transactions: [buy("2024-02-01", "100"), sell("2024-02-03", "121")] });
    expect(resolver.priceOn(XYZ.id, "2024-02-02")).toMatchObject({
      price: D(110),
      currency: "USD",
      priceDate: "2024-02-02",
      source: "TRADE_INTERPOLATED"
    });
    expect(resolver.priceOn(XYZ.id, "2024-02-01")).toMatchObject({ price: D(100), source: "TRADE_INTERPOLATED", priceDate: "2024-02-01" });
  });

  it("carries the last trade forward while open", () => {
    const resolver = resolverFor({ transactions: [buy("2024-02-01", "100")] });
    expect(resolver.priceOn(XYZ.id, "2024-03-15")).toMatchObject({
      price: D(100),
      priceDate: "2024-02-01",
      source: "TRADE_CARRIED",
      fallback: { method: "CARRIED_FORWARD", carriedDays: 43 }
    });
  });

  it("interpolates across a ledger 2:1 split in split-adjusted space", () => {
    const resolver = resolverFor({
      transactions: [
        buy("2024-02-01", "100"),
        tx({ date: "2024-02-06", type: "SPLIT", instrument: XYZ, currency: "USD", quantity: "10", amount: "0" }),
        sell("2024-02-11", "60", "20")
      ]
    });
    // Adjusted anchors: 50 on 02-01, 60 on 02-11.
    const adjustedOn = (elapsed: number) => new Decimal(50).times(new Decimal(60).div(50).pow(new Decimal(elapsed).div(10)));
    expect(resolver.priceOn(XYZ.id, "2024-02-05").price?.toFixed()).toBe(adjustedOn(4).times(2).toDecimalPlaces(10).toFixed());
    expect(resolver.priceOn(XYZ.id, "2024-02-06").price?.toFixed()).toBe(adjustedOn(5).toDecimalPlaces(10).toFixed());
    // Pre-split anchor returns its own raw price on its day; post-split anchor likewise.
    expect(resolver.priceOn(XYZ.id, "2024-02-01").price?.toFixed()).toBe("100");
    expect(resolver.priceOn(XYZ.id, "2024-02-11").price?.toFixed()).toBe("60");
  });

  it("keeps GBX anchors in pence and converts a GBP trade into pence", () => {
    const resolver = resolverFor({
      transactions: [
        buy("2024-02-01", "250", "10", "GBX", LDN),
        buy("2024-02-02", "251", "10", "GBX", LDN),
        buy("2024-02-03", "2.6", "10", "GBP", LDN)
      ]
    });
    expect(resolver.priceOn(LDN.id, "2024-02-02")).toMatchObject({ price: D(251), currency: "GBX" });
    expect(resolver.priceOn(LDN.id, "2024-02-03")).toMatchObject({ price: D(260), currency: "GBX" });
  });

  it("converts a trade in another currency through ECB FX on its date", () => {
    const resolver = resolverFor({
      transactions: [buy("2024-02-01", "100"), buy("2024-02-02", "100"), buy("2024-02-05", "90", "10", "EUR")],
      fx: fxRows({ "2024-02-05": { USD: "1.10" } })
    });
    expect(resolver.priceOn(XYZ.id, "2024-02-05")).toMatchObject({ price: D(99), currency: "USD" });
  });

  it("uses a broker snapshot anchor for price, and a same-day trade wins over it", () => {
    const resolver = resolverFor({
      transactions: [buy("2024-02-01", "100"), sell("2024-02-10", "130", "5")],
      snapshotAnchors: [
        { instrumentId: XYZ.id, date: "2024-02-05", price: D(120), currency: "USD" },
        { instrumentId: XYZ.id, date: "2024-02-10", price: D(999), currency: "USD" }
      ]
    });
    expect(resolver.priceOn(XYZ.id, "2024-02-05")).toMatchObject({ price: D(120), source: "BROKER_SNAPSHOT" });
    expect(resolver.priceOn(XYZ.id, "2024-02-10")).toMatchObject({ price: D(130), source: "TRADE_INTERPOLATED" });
    expect(resolver.priceOn(XYZ.id, "2024-02-03").source).toBe("TRADE_INTERPOLATED");
  });

  it("carries the first anchor backwards for a holding that predates it", () => {
    const resolver = resolverFor({ transactions: [sell("2024-02-10", "130", "5")] });
    expect(resolver.priceOn(XYZ.id, "2024-02-01")).toMatchObject({
      price: D(130),
      source: "TRADE_CARRIED",
      priceDate: "2024-02-10",
      fallback: { method: "CARRIED_BACKWARD", carriedDays: 9 }
    });
  });

  it("is UNPRICED with no anchors at all", () => {
    expect(resolverFor({}).priceOn(XYZ.id, "2024-02-01")).toMatchObject({ price: null, currency: null, priceDate: null, source: "UNPRICED" });
  });
});
