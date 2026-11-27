import { describe, expect, it } from "vitest";
import { D } from "@/lib/decimal";
import { createFxResolver } from "@/lib/valuation/fx-resolver";
import { buildBaseCurrencySeries } from "@/lib/valuation/reference-series";
import { closes, fxRows } from "./builders";

const fx = createFxResolver(fxRows({ "2024-01-01": { GBP: "0.8", USD: "1.0" }, "2024-01-04": { GBP: "0.8", USD: "1.2" } }), "EUR");

function series(points: ReturnType<typeof buildBaseCurrencySeries>) {
  return points.map((p) => [p.date, p.close.toFixed(), p.stale]);
}

describe("buildBaseCurrencySeries", () => {
  it("calendar-fills pence closes in pounds, starting at the first close", () => {
    const points = buildBaseCurrencySeries({
      closes: closes({ "2024-01-02": "250", "2024-01-05": "260" }),
      splits: [],
      quoteCurrency: "GBp",
      base: "GBP",
      fx,
      from: "2024-01-01",
      to: "2024-01-06"
    });
    expect(series(points)).toEqual([
      ["2024-01-02", "2.5", false],
      ["2024-01-03", "2.5", false],
      ["2024-01-04", "2.5", false],
      ["2024-01-05", "2.6", false],
      ["2024-01-06", "2.6", false]
    ]);
  });

  it("converts each day at that day's rate and marks closes older than 5 days stale", () => {
    const points = buildBaseCurrencySeries({
      closes: closes({ "2024-01-02": "100" }),
      splits: [],
      quoteCurrency: "USD",
      base: "GBP",
      fx,
      from: "2024-01-03",
      to: "2024-01-08"
    });
    expect(series(points)).toEqual([
      ["2024-01-03", "80", false],
      ["2024-01-04", D(100).times(D("0.8").div("1.2")).toDecimalPlaces(10).toFixed(), false],
      ["2024-01-05", D(100).times(D("0.8").div("1.2")).toDecimalPlaces(10).toFixed(), false],
      ["2024-01-06", D(100).times(D("0.8").div("1.2")).toDecimalPlaces(10).toFixed(), false],
      ["2024-01-07", D(100).times(D("0.8").div("1.2")).toDecimalPlaces(10).toFixed(), false],
      ["2024-01-08", D(100).times(D("0.8").div("1.2")).toDecimalPlaces(10).toFixed(), true]
    ]);
  });

  it("expresses closes before a split in the window's final units", () => {
    const points = buildBaseCurrencySeries({
      closes: closes({ "2024-01-02": "100", "2024-01-03": "51" }),
      splits: [{ exDate: "2024-01-03", ratio: D(2) }, { exDate: "2024-02-01", ratio: D(3) }],
      quoteCurrency: "GBP",
      base: "GBP",
      fx,
      from: "2024-01-02",
      to: "2024-01-03"
    });
    expect(series(points)).toEqual([
      ["2024-01-02", "50", false],
      ["2024-01-03", "51", false]
    ]);
  });

  it("omits days without FX", () => {
    const points = buildBaseCurrencySeries({
      closes: closes({ "2024-01-02": "100" }),
      splits: [],
      quoteCurrency: "JPY",
      base: "GBP",
      fx,
      from: "2024-01-02",
      to: "2024-01-03"
    });
    expect(points).toEqual([]);
  });
});
