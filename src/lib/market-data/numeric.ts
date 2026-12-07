/**
 * Every number the market-data tables store (`MarketPrice.close`, `MarketSplit`'s parts,
 * `FxRate.rate`, `MarketQuote.price`, `LiveFxRate.rate`) is `numeric(24,10)`: at most ten decimal
 * places and fourteen integer digits. A provider number outside that is the entry's own malformed
 * value, decided where the answer is parsed or its rows are built, before any transaction opens:
 * one value the column cannot hold must never abort the valid writes stored with it.
 */
import { D, type Decimal } from "@/lib/decimal";

/** Decimal places a stored market number may have. */
export const MARKET_NUMERIC_SCALE = 10;
/** A stored market number stays below this in magnitude (fourteen integer digits). */
export const MARKET_NUMERIC_LIMIT = D("1e14");

/** Whether the column holds `value` exactly: finite, under the limit, and at most ten places. */
export function fitsMarketNumeric(value: Decimal): boolean {
  return value.isFinite() && value.abs().lt(MARKET_NUMERIC_LIMIT) && value.decimalPlaces() <= MARKET_NUMERIC_SCALE;
}
