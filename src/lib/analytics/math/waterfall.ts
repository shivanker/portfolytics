/**
 * "What changed" bridge (TECH_PLAN 5.9, DESIGN_SPEC "Bridge").
 *
 *   netDeposits = Σ externalFlow
 *   income      = Σ (dividends + interest)
 *   fees        = Σ fees                       (a magnitude, subtracted)
 *   fxEffect    = Σ fxEffect
 *   marketGain  = (V₁ − V₀) − netDeposits − income + fees − fxEffect   (residual)
 *
 * Every term is an exact Decimal sum, so opening + netDeposits + marketGain + fxEffect +
 * income − fees = closing holds by construction. ADJUSTMENT cash, FX conversions, and
 * UNKNOWN rows have no line of their own and land in the market-gain residual.
 */
import { Decimal } from "@/lib/decimal";

export type WaterfallDay = {
  externalFlow: Decimal;
  dividends: Decimal;
  interest: Decimal;
  fees: Decimal;
  fxEffect: Decimal;
};

export type Waterfall = {
  opening: Decimal;
  netDeposits: Decimal;
  marketGain: Decimal;
  fxEffect: Decimal;
  income: Decimal;
  fees: Decimal;
  closing: Decimal;
};

export function computeWaterfall(params: {
  opening: Decimal;
  closing: Decimal;
  netDeposits: Decimal;
  income: Decimal;
  fees: Decimal;
  fxEffect: Decimal;
}): Waterfall {
  const { opening, closing, netDeposits, income, fees, fxEffect } = params;
  const marketGain = closing.minus(opening).minus(netDeposits).minus(income).plus(fees).minus(fxEffect);
  return { opening, netDeposits, marketGain, fxEffect, income, fees, closing };
}

/** Sums the days of a window (start..end) and builds the bridge from V₀ to V₁. */
export function waterfallFromDays(opening: Decimal, closing: Decimal, days: Iterable<WaterfallDay>): Waterfall {
  let netDeposits = new Decimal(0);
  let income = new Decimal(0);
  let fees = new Decimal(0);
  let fxEffect = new Decimal(0);
  for (const day of days) {
    netDeposits = netDeposits.plus(day.externalFlow);
    income = income.plus(day.dividends).plus(day.interest);
    fees = fees.plus(day.fees);
    fxEffect = fxEffect.plus(day.fxEffect);
  }
  return computeWaterfall({ opening, closing, netDeposits, income, fees, fxEffect });
}

/** opening + netDeposits + marketGain + fxEffect + income − fees − closing (always 0). */
export function waterfallResidual(w: Waterfall): Decimal {
  return w.opening.plus(w.netDeposits).plus(w.marketGain).plus(w.fxEffect).plus(w.income).minus(w.fees).minus(w.closing);
}
