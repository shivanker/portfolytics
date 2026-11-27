import { describe, expect, it } from "vitest";
import { waterfallFromDays, waterfallResidual, type WaterfallDay } from "@/lib/analytics/math/waterfall";
import { D } from "@/lib/decimal";

function day(p: Partial<Record<keyof WaterfallDay, string>>): WaterfallDay {
  return {
    externalFlow: D(p.externalFlow ?? 0),
    dividends: D(p.dividends ?? 0),
    interest: D(p.interest ?? 0),
    fees: D(p.fees ?? 0),
    fxEffect: D(p.fxEffect ?? 0)
  };
}

describe("waterfall", () => {
  it("parts sum exactly to closing with a deposit, a USD gain, an FX move, a dividend, a fee, and an embedded stamp duty", () => {
    // Day 1: deposit £10,000; buy 10 XYZ at $100 (USD/GBP 1.25 → £800); buy 100 ABC.L at £5.00
    // with £2.50 stamp duty inside the £502.50 consideration. Close: 800 + 500 + 8,697.50 cash.
    const day1 = day({ externalFlow: "10000", fees: "2.50" });
    // Day 2: XYZ $110 at USD/GBP 1.10 → £1,000, FX effect 10 × 110 × (1/1.10 − 1/1.25) = £120;
    // ABC £5.20 → £520; ABC dividend £3; platform FEE £1. Cash 8,699.50.
    const day2 = day({ dividends: "3", fees: "1", fxEffect: "120" });
    const closing = D("1000").plus("520").plus("8699.50");
    const w = waterfallFromDays(D(0), closing, [day1, day2]);
    expect(w.closing.toFixed(2)).toBe("10219.50");
    expect(w.netDeposits.toFixed(2)).toBe("10000.00");
    expect(w.income.toFixed(2)).toBe("3.00");
    expect(w.fees.toFixed(2)).toBe("3.50");
    expect(w.fxEffect.toFixed(2)).toBe("120.00");
    // Local price moves only: XYZ 10 × $10 × (1/1.25) = £80, ABC 100 × £0.20 = £20.
    expect(w.marketGain.toFixed(2)).toBe("100.00");
    expect(waterfallResidual(w).isZero()).toBe(true);
  });

  it("ADJUSTMENT cash lands in market gain", () => {
    // Flat prices; an ADJUSTMENT row credits £5 cash with no line of its own.
    const w = waterfallFromDays(D("2000"), D("2005"), [day({}), day({})]);
    expect(w.marketGain.toFixed(2)).toBe("5.00");
    expect(waterfallResidual(w).isZero()).toBe(true);
  });

  it("holds exactly for awkward decimals", () => {
    const days = [day({ externalFlow: "0.333333333333", fees: "0.000000000001", fxEffect: "-12.345678901234" }), day({ interest: "0.01", dividends: "7.777777777777" })];
    const w = waterfallFromDays(D("1234.567890123456"), D("9876.543210987654"), days);
    expect(waterfallResidual(w).isZero()).toBe(true);
  });
});
