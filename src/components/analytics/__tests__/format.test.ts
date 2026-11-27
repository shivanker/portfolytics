import { describe, expect, it } from "vitest";
import {
  DASH,
  MINUS,
  benchmarkShortName,
  displaySign,
  formatAxisMoney,
  formatDateRange,
  formatGbp,
  formatInstant,
  formatLocalDate,
  formatPp,
  formatPrice,
  formatQuantity,
  formatRate,
  formatReturn,
  formatWeight,
  heatToken,
  moneyTone,
  rateTone,
  returnBasis,
  returnReason,
  toChartNumber
} from "@/lib/ui/format";
import type { ReturnFigure } from "@/lib/analytics/types";

const figure = (value: number | null, extra: Partial<ReturnFigure> = {}): ReturnFigure => ({
  value,
  annualised: true,
  basis: "MWR",
  status: value === null ? "NO_SIGN_CHANGE" : "OK",
  window: null,
  estimated: false,
  ...extra
});

describe("money", () => {
  it("formats whole pounds for headlines with grouping and the true minus sign", () => {
    expect(formatGbp("552105.60")).toBe("£552,106");
    expect(formatGbp("-1324.49")).toBe(`${MINUS}£1,324`);
    expect(formatGbp("244406.50", { signed: true })).toBe("+£244,407");
    expect(formatGbp("1234567890123.45", { decimals: 2 })).toBe("£1,234,567,890,123.45");
  });

  it("rounds half up with Decimal, not floats", () => {
    expect(formatGbp("0.005", { decimals: 2 })).toBe("£0.01");
    expect(formatGbp("1.005", { decimals: 2 })).toBe("£1.01"); // 1.005 is 1.00499… as a float
    expect(formatGbp("2.5")).toBe("£3");
  });

  it("normalises −0 and unsigned zero, and dashes unknowns", () => {
    expect(formatGbp("-0.004", { decimals: 2, signed: true })).toBe("£0.00");
    expect(formatGbp("0", { signed: true })).toBe("£0");
    expect(formatGbp(null)).toBe(DASH);
    expect(formatGbp("not a number")).toBe(DASH);
  });

  it("formats other currencies and estimates", () => {
    expect(formatGbp("45.63", { decimals: 2, currency: "USD" })).toBe("US$45.63");
    expect(formatGbp("10", { currency: "GBX" })).toBe("10p");
    expect(formatGbp("100", { approx: true })).toBe("≈£100");
  });

  it("formats native prices with at least two decimals", () => {
    expect(formatPrice("45.6312", "USD")).toBe("US$45.63");
    expect(formatPrice("2200", "GBX")).toBe("2,200.00p");
    expect(formatPrice("0.123456", "GBP")).toBe("£0.1235");
    expect(formatPrice(null, "GBP")).toBe(DASH);
  });

  it("compacts axis labels", () => {
    expect(formatAxisMoney(0)).toBe("£0");
    expect(formatAxisMoney(500)).toBe("£500");
    expect(formatAxisMoney(2500)).toBe("£2.5k");
    expect(formatAxisMoney(200000)).toBe("£200k");
    expect(formatAxisMoney(1200000)).toBe("£1.2m");
    expect(formatAxisMoney(-20000)).toBe(`${MINUS}£20k`);
  });

  it("converts decimal strings to numbers only through toChartNumber", () => {
    expect(toChartNumber("552105.60")).toBe(552105.6);
    expect(toChartNumber(null)).toBeNull();
    expect(toChartNumber("abc")).toBeNull();
  });

  it("derives tone from the displayed value", () => {
    expect(moneyTone("0.4")).toBe("neutral");
    expect(moneyTone("0.6")).toBe("gain");
    expect(moneyTone("-12")).toBe("loss");
    expect(displaySign("-0.004", 2)).toBe(0);
  });
});

describe("rates, points and weights", () => {
  it("formats signed rates and points", () => {
    expect(formatRate(0.177102)).toBe("+17.71%");
    expect(formatRate(-0.0747)).toBe(`${MINUS}7.47%`);
    expect(formatRate(0.00001)).toBe("0.00%");
    expect(formatRate(-0.00001)).toBe("0.00%");
    expect(formatRate(null)).toBe(DASH);
    expect(formatPp(-0.012758)).toBe(`${MINUS}1.28 pp`);
    expect(formatPp(0.1216)).toBe("+12.16 pp");
  });

  it("formats unsigned weights", () => {
    expect(formatWeight(0.605)).toBe("60.5%");
    expect(formatWeight(0.0062, 2)).toBe("0.62%");
    expect(formatWeight(null)).toBe(DASH);
  });

  it("formats return figures with their basis and reasons", () => {
    expect(formatReturn(figure(0.177102))).toBe("+17.71%");
    expect(formatReturn(figure(0.1, { estimated: true }))).toBe("≈+10.00%");
    expect(formatReturn(figure(0.1, { estimated: true }), { approx: false })).toBe("+10.00%");
    expect(formatReturn(figure(null))).toBe(DASH);
    expect(returnBasis(figure(0.1))).toBe("annualised");
    expect(returnBasis(figure(0.1, { annualised: false }))).toBe("period return");
    expect(returnReason(figure(null))).toMatch(/never change sign/);
    expect(returnReason(figure(0.1))).toBe("");
    expect(rateTone(-0.00001)).toBe("neutral");
  });

  it("picks heatmap cells from fixed thresholds after rounding", () => {
    expect(heatToken(-0.08)).toBe("heat-neg-3");
    expect(heatToken(-0.0799)).toBe("heat-neg-3"); // displays as −8.0
    expect(heatToken(-0.0794)).toBe("heat-neg-2"); // displays as −7.9
    expect(heatToken(-0.03)).toBe("heat-neg-2");
    expect(heatToken(-0.029)).toBe("heat-neg-1");
    expect(heatToken(-0.0004)).toBe("heat-zero"); // displays as 0.0
    expect(heatToken(0.0004)).toBe("heat-zero");
    expect(heatToken(0.029)).toBe("heat-pos-1");
    expect(heatToken(0.03)).toBe("heat-pos-2");
    expect(heatToken(0.08)).toBe("heat-pos-3");
    expect(heatToken(null)).toBe("unavailable");
  });
});

describe("quantities, dates and names", () => {
  it("keeps up to six meaningful decimals", () => {
    expect(formatQuantity("2008.811000")).toBe("2,008.811");
    expect(formatQuantity("-223.201")).toBe(`${MINUS}223.201`);
    expect(formatQuantity("113.854", { signed: true })).toBe("+113.854");
    expect(formatQuantity("0.12345678")).toBe("0.123457");
    expect(formatQuantity("1000")).toBe("1,000");
  });

  it("formats calendar days without local time", () => {
    expect(formatLocalDate("2020-08-17")).toBe("17 Aug 2020");
    expect(formatLocalDate("2024-09-05", "tick")).toBe("Sept ’24");
    expect(formatLocalDate("2026-11-20", "long")).toBe("20 November 2026");
    expect(formatLocalDate("2026-11-20", "month")).toBe("Nov 2026");
    expect(formatLocalDate("bad")).toBe(DASH);
    expect(formatDateRange("2020-08-17", "2026-11-20")).toBe("17 Aug 2020 – 20 Nov 2026");
    expect(formatDateRange("2026-11-20", "2026-11-20")).toBe("20 Nov 2026");
    expect(formatInstant("2026-11-20T05:10:04.000Z")).toBe("20 Nov 2026, 05:10 UTC");
    expect(formatInstant("2026-11-20T05:10:04.000Z", { withTime: false })).toBe("20 Nov 2026");
  });

  it("strips the proxy ticker from benchmark names", () => {
    expect(benchmarkShortName("FTSE All-World (VWRP)")).toBe("FTSE All-World");
    expect(benchmarkShortName("S&P 500")).toBe("S&P 500");
  });
});
