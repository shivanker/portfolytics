import { describe, expect, it } from "vitest";
import { liveFxOverlay, SimpleFx, type FxRow } from "@/lib/analytics/services/fx";
import { D } from "@/lib/decimal";

const DAILY: FxRow[] = [
  { date: "2026-12-04", quote: "GBP", rate: D("0.84") },
  { date: "2026-12-04", quote: "USD", rate: D("1.05") },
  { date: "2026-12-04", quote: "JPY", rate: D("160") }
];
const LIVE = liveFxOverlay("2026-12-07", [
  { currency: "GBP", perEuro: "0.8", quotedAt: "2026-12-07T10:00:00.000Z", sessionEnd: "2026-12-07T23:59:00.000Z" },
  { currency: "USD", perEuro: "1.1", quotedAt: "2026-12-07T10:00:00.000Z", sessionEnd: "2026-12-07T23:59:00.000Z" }
]);

describe("SimpleFx with a live overlay (WP31)", () => {
  it("is the daily rates exactly when the build used no live rate", () => {
    expect(liveFxOverlay("2026-12-07", [])).toBeUndefined();
    const plain = new SimpleFx(DAILY);
    const empty = new SimpleFx(DAILY, liveFxOverlay("2026-12-07", []));
    for (const date of ["2026-12-04", "2026-12-07"]) expect(empty.rate("USD", "GBP", date)).toEqual(plain.rate("USD", "GBP", date));
    expect(plain.rate("USD", "GBP", "2026-12-07")).toEqual({ rate: D("0.84").div(D("1.05")), rateDate: "2026-12-04", stale: false });
  });

  it("converts on the overlay's date at live rates when every non-EUR leg has one", () => {
    const fx = new SimpleFx(DAILY, LIVE);
    expect(fx.rate("USD", "GBP", "2026-12-07")).toEqual({ rate: D("0.8").div(D("1.1")), rateDate: "2026-12-07", stale: false });
    // EUR as one leg; minor units divided first.
    expect(fx.rate("EUR", "GBP", "2026-12-07")?.rate.toFixed()).toBe("0.8");
    expect(fx.convert(D("250"), "GBp", "EUR", "2026-12-07")?.value.toFixed()).toBe("3.125");
  });

  it("keeps both legs daily when one leg has no live rate, and every other date daily", () => {
    const fx = new SimpleFx(DAILY, LIVE);
    expect(fx.rate("JPY", "GBP", "2026-12-07")).toEqual({ rate: D("0.84").div(D("160")), rateDate: "2026-12-04", stale: false });
    expect(fx.rate("USD", "GBP", "2026-12-06")).toEqual({ rate: D("0.84").div(D("1.05")), rateDate: "2026-12-04", stale: false });
    expect(fx.rate("USD", "GBP", "2026-12-08")?.rateDate).toBe("2026-12-04");
  });
});
