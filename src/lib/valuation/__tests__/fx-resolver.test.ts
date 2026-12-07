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

describe("createFxResolver with sealed live rates (WP31)", () => {
  // A build at 09:00 London on Monday 7 Dec decided these against Friday's daily rates.
  const live = new Map([
    ["GBP", { quote: "GBP", rate: D("0.85"), quotedAt: new Date("2026-12-07T09:00:00Z"), sessionEnd: new Date("2026-12-07T23:59:00Z") }],
    ["USD", { quote: "USD", rate: D("1.0625"), quotedAt: new Date("2026-12-07T09:00:00Z"), sessionEnd: new Date("2026-12-07T23:59:00Z") }]
  ]);
  // Monday's daily fixing (14:15 Frankfurt) is stored after the build.
  const rows = fxRows({ "2026-12-04": { GBP: "0.84", USD: "1.12" }, "2026-12-07": { GBP: "0.845", USD: "1.1" } });
  const options = { rates: live, valuationDate: "2026-12-07", timeZone: "Europe/London" };

  it("decides live rates again against the newest daily rate without sealed: a newer fixing sets them aside", () => {
    const decided = createFxResolver(rows, "EUR", [], options);
    expect(decided.rate("USD", "GBP", "2026-12-07")).toMatchObject({ source: "ECB" });
    expect(decided.liveSetAside().get("USD")).toBe("OLDER_THAN_DAILY");
  });

  it("applies sealed rates on the valuation date as they are, whatever daily rate was stored since", () => {
    const sealed = createFxResolver(rows, "EUR", [], { ...options, sealed: true });
    const rate = sealed.rate("USD", "GBP", "2026-12-07");
    expect(rate).toMatchObject({ source: "LIVE", rateDate: "2026-12-07", stale: false });
    expect(rate!.rate.toFixed()).toBe("0.8");
    expect([...sealed.liveUsed().keys()].sort()).toEqual(["GBP", "USD"]);
    // Every other day is daily.
    expect(sealed.rate("USD", "GBP", "2026-12-04")).toMatchObject({ source: "ECB" });
  });

  it("is live only when every leg that is not EUR is sealed; otherwise both legs are daily", () => {
    const onlyUsd = createFxResolver(rows, "EUR", [], { ...options, rates: new Map([["USD", live.get("USD")!]]), sealed: true });
    expect(onlyUsd.rate("USD", "GBP", "2026-12-07")).toMatchObject({ source: "ECB" });
    expect(onlyUsd.rate("USD", "EUR", "2026-12-07")).toMatchObject({ source: "LIVE" });
    expect(onlyUsd.liveDecision("GBP", "2026-12-07")).toEqual({ use: false, reason: "NO_LIVE_RATE" });
  });
});
