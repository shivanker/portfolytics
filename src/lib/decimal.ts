import Decimal from "decimal.js";

Decimal.set({
  precision: 40,
  rounding: Decimal.ROUND_HALF_UP
});

export { Decimal };

export function D(value: Decimal.Value | null | undefined): Decimal {
  if (value === null || value === undefined || value === "") {
    return new Decimal(0);
  }
  return new Decimal(value);
}

export function decimalString(value: Decimal.Value | null | undefined, places = 6): string {
  return D(value).toDecimalPlaces(places).toString();
}

export function isEffectivelyZero(value: Decimal.Value, tolerance: Decimal.Value): boolean {
  return D(value).abs().lte(tolerance);
}
