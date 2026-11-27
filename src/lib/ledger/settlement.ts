import { D, Decimal } from "@/lib/decimal";

/**
 * Canonical cash semantics for a ledger transaction.
 *
 * `amount` is the signed net cash movement in `currency`: any commission, FX fee, stamp
 * duty, or withholding tax is already inside it. `fees` and `taxes` are a breakdown of
 * that amount, kept for display and analysis, and must never be applied to it again.
 */
export type SettledCash = {
  currency: string;
  amount: Decimal;
};

export type SettlementInput = {
  currency: string;
  amount: Decimal.Value | null | undefined;
  fxRate?: Decimal.Value | null;
};

export type SettlementAccount = {
  currency?: string | null;
  institutionSlug?: string | null;
};

/** Quote units that are a fraction of a real cash currency (London prices in pence). */
const MINOR_UNITS: Record<string, { major: string; divisor: number }> = {
  GBX: { major: "GBP", divisor: 100 }
};

/**
 * The real cash currency behind a minor quote unit, and how many minor units make one major
 * unit: `minorUnit("GBX")` is `{ major: "GBP", divisor: 100 }`. Null for a currency that is
 * already a major unit. The ledger and analytics share this one table. Yahoo's "GBp"
 * spelling is pence too (upper-casing it would wrongly read pounds).
 */
export function minorUnit(currency: string): { major: string; divisor: number } | null {
  const trimmed = (currency ?? "").trim();
  const entry = MINOR_UNITS[trimmed === "GBp" ? "GBX" : normalizeCurrency(trimmed)];
  return entry ? { ...entry } : null;
}

/**
 * Brokers whose reported `fxRate` is verified to mean "the cash leg was converted into the
 * account currency at this many units of transaction currency per one unit of account
 * currency". Only these accounts have foreign-currency cash converted at read time; for
 * every other broker the rate is treated as informational and cash stays in the transaction
 * currency, which is what a multi-currency account (IBKR) actually holds. Verify the rate's
 * direction against real payloads before adding a broker here.
 */
const ACCOUNT_CURRENCY_SETTLEMENT_INSTITUTIONS = new Set(["trading212"]);

function normalizeCurrency(value: string | null | undefined): string {
  return (value ?? "").trim().toUpperCase();
}

export function settlesInAccountCurrency(account: SettlementAccount): boolean {
  return ACCOUNT_CURRENCY_SETTLEMENT_INSTITUTIONS.has((account.institutionSlug ?? "").trim().toLowerCase());
}

/**
 * The cash a transaction actually moved, in the currency the broker moved it in.
 *
 * Read-time only: stored transaction rows are never rewritten.
 */
export function settledCash(tx: SettlementInput, account: SettlementAccount = {}): SettledCash {
  const currency = normalizeCurrency(tx.currency);
  const accountCurrency = normalizeCurrency(account.currency);
  const amount = D(tx.amount);
  const minor = MINOR_UNITS[currency];

  const rate = tx.fxRate === null || tx.fxRate === undefined || tx.fxRate === "" ? null : D(tx.fxRate);
  // A rate of exactly 1 between two different currencies is a "no conversion" placeholder,
  // not a real quote, so it must not relabel a foreign amount as account currency.
  const converted =
    rate !== null &&
    rate.gt(0) &&
    !rate.eq(1) &&
    accountCurrency !== "" &&
    currency !== accountCurrency &&
    settlesInAccountCurrency(account);

  // Pence to pounds is definitional, so it wins over a reported rate whenever the major
  // unit is already the account currency.
  if (minor && (!converted || minor.major === accountCurrency)) {
    return { currency: minor.major, amount: amount.div(minor.divisor) };
  }
  if (converted) {
    return { currency: accountCurrency, amount: amount.div(rate) };
  }
  return { currency, amount };
}
