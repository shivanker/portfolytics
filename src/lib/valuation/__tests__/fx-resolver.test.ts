import { describe, expect, it } from "vitest";
import { D } from "@/lib/decimal";
import { createFxResolver, impliedFxObservations } from "@/lib/valuation/fx-resolver";
import { fxRows } from "./builders";

const fx = createFxResolver(
  fxRows({
    "2024-01-05": { GBP: "0.86", USD: "1.0750", CHF: "0.93" }, // Friday
    "2024-01-08": { GBP: "0.80", USD: "1.0000" } // Monday; no CHF that day
  }),
  "EUR"
);

describe("createFxResolver", () => {
  it("crosses through EUR: GBP→USD = EURUSD / EURGBP", () => {
    expect(fx.rate("GBP", "USD", "2024-01-08")).toEqual({ rate: D("1.25"), rateDate: "2024-01-08", stale: false, source: "ECB" });
    expect(fx.rate("USD", "GBP", "2024-01-08")?.rate.toFixed()).toBe("0.8");
    expect(fx.rate("EUR", "GBP", "2024-01-05")?.rate.toFixed()).toBe("0.86");
    expect(fx.rate("GBP", "EUR", "2024-01-08")?.rate.toFixed()).toBe("1.25");
  });

  it("carries the Friday rate over the weekend", () => {
    const saturday = fx.rate("USD", "GBP", "2024-01-06");
    expect(saturday?.rateDate).toBe("2024-01-05");
    expect(saturday?.stale).toBe(false);
    expect(saturday?.rate.toFixed()).toBe(D("0.86").div("1.0750").toFixed());
  });

  it("is stale more than 7 days after the last ECB day, and before the first", () => {
    expect(fx.rate("CHF", "GBP", "2024-01-12")?.stale).toBe(false); // 7 days after 01-05
    const late = fx.rate("CHF", "GBP", "2024-01-13");
    expect(late?.stale).toBe(true);
    expect(late?.rateDate).toBe("2024-01-05");
    const early = fx.rate("USD", "GBP", "2024-01-01");
    expect(early).toMatchObject({ rateDate: "2024-01-05", stale: true });
  });

  it("returns null for a currency with no rates", () => {
    expect(fx.rate("JPY", "GBP", "2024-01-08")).toBeNull();
    expect(fx.convert(D(100), "JPY", "GBP", "2024-01-08")).toBeNull();
  });

  it("converts pence through the minor-unit table", () => {
    expect(fx.rate("GBX", "GBP", "2024-01-08")?.rate.toFixed()).toBe("1");
    expect(fx.convert(D(250), "GBX", "GBP", "2024-01-08")?.value.toFixed()).toBe("2.5");
    expect(fx.convert(D(250), "GBp", "GBP", "2024-01-08")?.value.toFixed()).toBe("2.5");
    expect(fx.convert(D(250), "GBX", "USD", "2024-01-08")?.value.toFixed()).toBe("3.125");
    expect(fx.convert(D("2.5"), "GBP", "GBX", "2024-01-08")?.value.toFixed()).toBe("250");
    expect(fx.convert(D(10), "USD", "GBX", "2024-01-08")?.value.toFixed()).toBe("800");
  });

  it("needs no rows for a same-currency conversion", () => {
    const empty = createFxResolver([], "EUR");
    expect(empty.convert(D(7), "GBP", "GBP", "2024-01-08")).toEqual({ value: D(7), stale: false });
    expect(empty.rate("USD", "GBP", "2024-01-08")).toBeNull();
  });

  it("falls back to ledger-implied rates only where ECB has no rate for the currency", () => {
    const implied = impliedFxObservations(
      [
        { currency: "USD", fxRate: "1.25", account: { currency: "GBP", institution: { slug: "trading212" } } },
        { currency: "CHF", fxRate: "1.10", account: { currency: "GBP", institution: { slug: "trading212" } } },
        { currency: "SEK", fxRate: "13", account: { currency: "GBP", institution: { slug: "interactive-brokers" } } }, // not a converting broker
        { currency: "GBX", fxRate: null, account: { currency: "GBP", institution: { slug: "trading212" } } },
        { currency: "EUR", fxRate: "1", account: { currency: "GBP", institution: { slug: "trading212" } } } // placeholder
      ],
      ["2024-01-02", "2024-01-02", "2024-01-02", "2024-01-02", "2024-01-02"]
    );
    expect(implied.map((o) => [o.from, o.to, o.rate.toFixed()])).toEqual([
      ["USD", "GBP", "0.8"],
      ["CHF", "GBP", D(1).div("1.10").toFixed()]
    ]);
    const withEcb = createFxResolver(fxRows({ "2024-01-02": { GBP: "0.8", USD: "1.1" } }), "EUR", implied);
    expect(withEcb.rate("USD", "GBP", "2024-01-02")).toMatchObject({ source: "ECB", stale: false });
    expect(withEcb.rate("USD", "GBP", "2024-01-02")?.rate.toFixed()).toBe(D("0.8").div("1.1").toFixed());
    expect(withEcb.rate("CHF", "GBP", "2024-01-05")).toMatchObject({ source: "LEDGER", rateDate: "2024-01-02", stale: false });
    expect(withEcb.rate("GBP", "CHF", "2024-01-05")?.rate.toFixed()).toBe("1.1");
    expect(withEcb.rate("CHF", "GBP", "2024-01-20")?.stale).toBe(true);
    expect(withEcb.convert(D(100), "CHF", "GBX", "2024-01-02")?.value.toFixed()).toBe(D(10000).div("1.10").toFixed());
    expect(withEcb.rate("SEK", "GBP", "2024-01-02")).toBeNull();
  });
});
