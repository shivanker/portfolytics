import { describe, expect, it } from "vitest";
import { majorCurrency, minorDivisor, normalizeQuoteCurrency, resolveQuoteCurrency } from "@/lib/market-data/currency";

describe("quote currency", () => {
  it("normalises GBp to GBX and keeps ISO codes", () => {
    expect(normalizeQuoteCurrency("GBp")).toBe("GBX");
    expect(normalizeQuoteCurrency("GBX")).toBe("GBX");
    expect(normalizeQuoteCurrency("GBP")).toBe("GBP");
    expect(normalizeQuoteCurrency("usd")).toBe("USD");
    expect(normalizeQuoteCurrency(null)).toBeNull();
    expect(normalizeQuoteCurrency(" ")).toBeNull();
  });

  it("prefers the provider's currency", () => {
    expect(resolveQuoteCurrency("GBp", ["GBP"])).toEqual({ ok: true, currency: "GBX", inferred: false });
    expect(resolveQuoteCurrency("GBP", ["GBX"])).toEqual({ ok: true, currency: "GBP", inferred: false });
  });

  it("infers a null provider currency from agreeing ledger trades", () => {
    expect(resolveQuoteCurrency(null, ["USD", "usd", "USD"])).toEqual({ ok: true, currency: "USD", inferred: true });
    expect(resolveQuoteCurrency(null, ["GBX", "GBp"])).toEqual({ ok: true, currency: "GBX", inferred: true });
  });

  it("fails on mixed ledger currencies or no trades", () => {
    expect(resolveQuoteCurrency(null, ["GBP", "GBX"])).toEqual({ ok: false, reason: "mixed_trade_currencies", currencies: ["GBP", "GBX"] });
    expect(resolveQuoteCurrency(null, [])).toEqual({ ok: false, reason: "no_trades", currencies: [] });
  });

  it("maps minor units to their cash currency", () => {
    expect(majorCurrency("GBX")).toBe("GBP");
    expect(majorCurrency("GBp")).toBe("GBP");
    expect(majorCurrency("USD")).toBe("USD");
    expect(minorDivisor("GBX")).toBe(100);
    expect(minorDivisor("EUR")).toBe(1);
  });
});
