/**
 * Quote-currency normalisation (TECH_PLAN 2.4, validation step 2). Listings quote in ISO
 * codes, except London pence, which Yahoo spells "GBp" and the ledger spells "GBX".
 */
import { minorUnit } from "@/lib/ledger/settlement";

/** "GBp" → "GBX", "usd" → "USD", "" or null → null. */
export function normalizeQuoteCurrency(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === "GBp" || trimmed.toUpperCase() === "GBX") return "GBX";
  return trimmed.toUpperCase();
}

export type CurrencyInference =
  | { ok: true; currency: string; inferred: boolean }
  | { ok: false; reason: "no_trades" | "mixed_trade_currencies"; currencies: string[] };

/**
 * The listing's quote currency. When the provider reports one, that wins. When it reports
 * null, the currency of the instrument's priced ledger trades is used if they all agree.
 */
export function resolveQuoteCurrency(providerRaw: string | null, tradeCurrencies: Array<string | null | undefined>): CurrencyInference {
  const reported = normalizeQuoteCurrency(providerRaw);
  if (reported) return { ok: true, currency: reported, inferred: false };
  const distinct = [...new Set(tradeCurrencies.map((value) => normalizeQuoteCurrency(value)).filter((value): value is string => !!value))].sort();
  if (distinct.length === 0) return { ok: false, reason: "no_trades", currencies: [] };
  if (distinct.length > 1) return { ok: false, reason: "mixed_trade_currencies", currencies: distinct };
  return { ok: true, currency: distinct[0], inferred: true };
}

/** The real cash currency behind a quote unit: GBX → GBP, everything else unchanged. */
export function majorCurrency(currency: string): string {
  return minorUnit(currency)?.major ?? normalizeQuoteCurrency(currency) ?? currency;
}

/** Minor units per major unit (100 for GBX, 1 otherwise). */
export function minorDivisor(currency: string): number {
  return minorUnit(currency)?.divisor ?? 1;
}
