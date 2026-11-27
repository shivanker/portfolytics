import type { MarketLinkStatus, TransactionType } from "@prisma/client";
import type { LocalDate } from "@/lib/analytics/types";
import { toLocalDate } from "@/lib/analytics/dates";
import { D, Decimal } from "@/lib/decimal";
import type { ValuationAccount, ValuationInputs, ValuationTransaction } from "@/lib/valuation/inputs";

/** Shared builders for the valuation unit tests. Synthetic data only. */

export const TZ = "Europe/London";

export const T212_ACCOUNT = {
  name: "Trading 212 ISA",
  currency: "GBP",
  institution: { name: "Trading 212", slug: "trading212" }
};
export const IBKR_ACCOUNT = {
  name: "IBKR GIA",
  currency: "GBP",
  institution: { name: "Interactive Brokers", slug: "interactive-brokers" }
};

export const XYZ = { id: "inst-xyz", name: "XYZ Corp", symbol: "XYZ", currency: "USD" };
export const LDN = { id: "inst-ldn", name: "London Fund", symbol: "LDN", currency: "GBX" };

let sequence = 0;

export function tx(
  fields: {
    date?: LocalDate;
    at?: string; // ISO instant; overrides `date`
    type: TransactionType;
    amount: Decimal.Value;
    currency?: string;
    quantity?: Decimal.Value | null;
    price?: Decimal.Value | null;
    fees?: Decimal.Value | null;
    taxes?: Decimal.Value | null;
    fxRate?: Decimal.Value | null;
    accountId?: string;
    account?: typeof T212_ACCOUNT;
    instrument?: { id: string; name: string; symbol: string | null; currency: string | null } | null;
    id?: string;
  }
): ValuationTransaction {
  sequence += 1;
  const tradeDate = new Date(fields.at ?? `${fields.date}T12:00:00.000Z`);
  const instrument = fields.instrument === undefined ? null : fields.instrument;
  return {
    id: fields.id ?? `tx-${String(sequence).padStart(5, "0")}`,
    tradeDate,
    localDate: toLocalDate(tradeDate, TZ),
    accountId: fields.accountId ?? "acct-a",
    instrumentId: instrument?.id ?? null,
    type: fields.type,
    currency: fields.currency ?? "GBP",
    quantity: fields.quantity ?? null,
    price: fields.price ?? null,
    amount: fields.amount,
    fees: fields.fees ?? 0,
    taxes: fields.taxes ?? 0,
    fxRate: fields.fxRate ?? null,
    account: fields.account ?? T212_ACCOUNT,
    instrument
  };
}

/** ECB rows from "units per EUR" maps keyed by date. */
export function fxRows(byDate: Record<LocalDate, Record<string, Decimal.Value>>) {
  const rows: ValuationInputs["fxRows"] = [];
  for (const [date, quotes] of Object.entries(byDate)) {
    for (const [quote, rate] of Object.entries(quotes)) rows.push({ date, quote, rate: D(rate) });
  }
  return rows;
}

export function closes(byDate: Record<LocalDate, Decimal.Value>) {
  return Object.entries(byDate)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([date, close]) => ({ date, close: D(close) }));
}

export function buildInputs(fields: Partial<ValuationInputs> & { transactions: ValuationTransaction[]; valuationDate: LocalDate }): ValuationInputs {
  const instruments = new Map<string, { name: string; symbol: string | null; isin: string | null }>();
  const accounts = new Map<string, ValuationAccount>();
  for (const t of fields.transactions) {
    if (t.instrument) instruments.set(t.instrument.id, { name: t.instrument.name, symbol: t.instrument.symbol, isin: null });
    accounts.set(t.accountId, {
      name: t.account.name,
      currency: t.account.currency,
      institutionSlug: t.account.institution.slug,
      accountType: "ISA"
    });
  }
  return {
    userId: "user-1",
    baseCurrency: "GBP",
    timeZone: TZ,
    accounts,
    instruments,
    links: new Map(),
    prices: new Map(),
    providerSplits: new Map(),
    fxRows: [],
    snapshotAnchors: [],
    ...fields
  };
}

export function link(marketSymbolId: string, quoteCurrency: string | null, status: MarketLinkStatus = "RESOLVED") {
  return { marketSymbolId, status, quoteCurrency, symbol: marketSymbolId.replace(/^mkt-/, "") };
}

/** Turns Decimal fields into strings for readable `toEqual` comparisons. */
export function plain<T extends object>(row: T): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => [key, value instanceof Decimal ? value.toFixed() : value])
  );
}
