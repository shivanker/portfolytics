import { describe, expect, it } from "vitest";
import { settledCash } from "@/lib/ledger/settlement";

const trading212 = { currency: "GBP", institutionSlug: "trading212" };

describe("settled cash", () => {
  it("keeps account-currency amounts unchanged", () => {
    const settled = settledCash({ currency: "GBP", amount: "-1194", fxRate: null }, trading212);
    expect(settled.currency).toBe("GBP");
    expect(settled.amount.toString()).toBe("-1194");
  });

  it("converts a Trading 212 foreign trade into account currency at the reported rate", () => {
    // Real shape: a USD sale reported net of its FX fee, with USD-per-GBP rate.
    const settled = settledCash({ currency: "USD", amount: "8301.1245", fxRate: "1.25" }, trading212);
    expect(settled.currency).toBe("GBP");
    expect(settled.amount.toString()).toBe("6640.8996");
  });

  it("preserves the sign of converted outflows", () => {
    const settled = settledCash({ currency: "EUR", amount: "-230", fxRate: "1.15" }, trading212);
    expect(settled.currency).toBe("GBP");
    expect(settled.amount.toString()).toBe("-200");
  });

  it("turns pence into pounds without needing a rate", () => {
    const settled = settledCash({ currency: "GBX", amount: "-4320", fxRate: null }, trading212);
    expect(settled.currency).toBe("GBP");
    expect(settled.amount.toString()).toBe("-43.2");
  });

  it("turns pence into pounds for any broker and ignores a rate when pounds are the account currency", () => {
    expect(settledCash({ currency: "GBX", amount: "500" }, { currency: "GBP", institutionSlug: "other" }).amount.toString()).toBe("5");
    const withRate = settledCash({ currency: "GBX", amount: "500", fxRate: "100" }, trading212);
    expect(withRate.currency).toBe("GBP");
    expect(withRate.amount.toString()).toBe("5");
  });

  it("leaves foreign cash in its own currency for brokers whose rate semantics are unverified", () => {
    const settled = settledCash(
      { currency: "USD", amount: "-1000", fxRate: "1.25" },
      { currency: "GBP", institutionSlug: "interactive-brokers" }
    );
    expect(settled.currency).toBe("USD");
    expect(settled.amount.toString()).toBe("-1000");
  });

  it("does not convert without a usable rate or account currency", () => {
    expect(settledCash({ currency: "USD", amount: "10", fxRate: null }, trading212).currency).toBe("USD");
    expect(settledCash({ currency: "USD", amount: "10", fxRate: "0" }, trading212).currency).toBe("USD");
    expect(settledCash({ currency: "USD", amount: "10", fxRate: "1" }, trading212).currency).toBe("USD");
    expect(
      settledCash({ currency: "USD", amount: "10", fxRate: "1.25" }, { currency: null, institutionSlug: "trading212" }).currency
    ).toBe("USD");
  });

  it("normalizes currency code case and spacing", () => {
    const settled = settledCash({ currency: " usd ", amount: "125", fxRate: "1.25" }, { currency: "gbp", institutionSlug: "Trading212" });
    expect(settled.currency).toBe("GBP");
    expect(settled.amount.toString()).toBe("100");
  });
});
