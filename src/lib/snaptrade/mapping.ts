import { parse as parseLossless } from "lossless-json";
import { AccountType, TransactionSource, TransactionType } from "@prisma/client";
import { z } from "zod";
import { D } from "@/lib/decimal";
import type { CanonicalAccount, CanonicalTransaction, InstrumentIdentity } from "@/lib/ledger/types";

export const SNAPTRADE_PROVIDER = "snaptrade";

// SnapTrade returns money and quantities as JSON numbers. Parsing them as
// native JS floats would violate the exact-decimal invariant, so every number
// in a SnapTrade payload is decoded to its exact decimal string literal.
export function parseSnapTradeJson(raw: string): unknown {
  return parseLossless(raw, undefined, (value) => value);
}

const decimalString = z.string();

const currencyRefSchema = z
  .object({ code: z.string().optional() })
  .passthrough()
  .nullable()
  .optional();

const syncStatusDateSchema = z.string().nullable().optional();

export const snapTradeAccountSchema = z
  .object({
    id: z.string().min(1),
    brokerage_authorization: z.string().nullable().optional(),
    name: z.string().nullable().optional(),
    number: z.string().nullable().optional(),
    institution_account_id: z.string().nullable().optional(),
    institution_name: z.string().min(1),
    account_category: z.string().nullable().optional(),
    status: z.string().nullable().optional(),
    raw_type: z.string().nullable().optional(),
    is_paper: z.boolean().optional(),
    balance: z
      .object({
        total: z
          .object({
            amount: decimalString.nullable().optional(),
            currency: z.string().nullable().optional()
          })
          .passthrough()
          .nullable()
          .optional()
      })
      .passthrough()
      .nullable()
      .optional(),
    sync_status: z
      .object({
        transactions: z
          .object({
            initial_sync_completed: z.boolean().optional(),
            last_successful_sync: syncStatusDateSchema
          })
          .passthrough()
          .nullable()
          .optional(),
        holdings: z
          .object({
            initial_sync_completed: z.boolean().optional(),
            last_successful_sync: syncStatusDateSchema,
            holdings_unavailable: z.boolean().optional()
          })
          .passthrough()
          .nullable()
          .optional()
      })
      .passthrough()
      .nullable()
      .optional()
  })
  .passthrough();

export const snapTradeAccountsResponseSchema = z.array(snapTradeAccountSchema);

const snapTradeSymbolSchema = z
  .object({
    id: z.string().optional(),
    symbol: z.string().optional(),
    raw_symbol: z.string().optional(),
    description: z.string().nullable().optional(),
    currency: currencyRefSchema,
    exchange: z
      .object({
        code: z.string().nullable().optional(),
        mic_code: z.string().nullable().optional()
      })
      .passthrough()
      .nullable()
      .optional(),
    figi_code: z.string().nullable().optional()
  })
  .passthrough();

const snapTradeOptionSymbolSchema = z
  .object({
    ticker: z.string().optional(),
    description: z.string().nullable().optional()
  })
  .passthrough();

export const snapTradeActivitySchema = z
  .object({
    id: z.string().min(1),
    symbol: snapTradeSymbolSchema.nullable().optional(),
    option_symbol: snapTradeOptionSymbolSchema.nullable().optional(),
    currency_universal_symbol: snapTradeSymbolSchema.nullable().optional(),
    price: decimalString.nullable().optional(),
    units: decimalString.nullable().optional(),
    amount: decimalString.nullable().optional(),
    currency: currencyRefSchema,
    type: z.string().min(1),
    option_type: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
    trade_date: z.string().nullable().optional(),
    settlement_date: z.string().nullable().optional(),
    fee: decimalString.nullable().optional(),
    fx_rate: decimalString.nullable().optional(),
    institution: z.string().nullable().optional(),
    external_reference_id: z.string().nullable().optional()
  })
  .passthrough();

export const snapTradeActivitiesPageSchema = z
  .object({
    data: z.array(snapTradeActivitySchema),
    pagination: z
      .object({
        offset: z.coerce.number().optional(),
        limit: z.coerce.number().optional(),
        total: z.coerce.number().optional()
      })
      .passthrough()
      .nullable()
      .optional()
  })
  .passthrough();

const snapTradeInstrumentSchema = z
  .object({
    kind: z.string().optional(),
    id: z.string().optional(),
    symbol: z.string().optional(),
    raw_symbol: z.string().optional(),
    description: z.string().nullable().optional(),
    currency: z.string().nullable().optional(),
    exchange: z.string().nullable().optional(),
    figi_instrument: z
      .object({ figi_code: z.string().nullable().optional() })
      .passthrough()
      .nullable()
      .optional()
  })
  .passthrough();

export const snapTradePositionsResponseSchema = z
  .object({
    results: z.array(
      z
        .object({
          instrument: snapTradeInstrumentSchema,
          units: decimalString.nullable().optional(),
          price: decimalString.nullable().optional(),
          cost_basis: decimalString.nullable().optional(),
          currency: z.string().nullable().optional(),
          cash_equivalent: z.boolean().nullable().optional()
        })
        .passthrough()
    ),
    data_freshness: z.object({ as_of: z.string().min(1) }).passthrough()
  })
  .passthrough();

export const snapTradeBalancesResponseSchema = z.array(
  z
    .object({
      currency: currencyRefSchema,
      cash: decimalString.nullable().optional(),
      buying_power: decimalString.nullable().optional()
    })
    .passthrough()
);

export type SnapTradeAccount = z.infer<typeof snapTradeAccountSchema>;
export type SnapTradeActivity = z.infer<typeof snapTradeActivitySchema>;
export type SnapTradeActivitiesPage = z.infer<typeof snapTradeActivitiesPageSchema>;
export type SnapTradePositionsResponse = z.infer<typeof snapTradePositionsResponseSchema>;
export type SnapTradeBalancesResponse = z.infer<typeof snapTradeBalancesResponseSchema>;

export function slugifyInstitutionName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "unknown-institution";
}

function mapRawAccountType(rawType: string | null | undefined): AccountType | undefined {
  if (!rawType) return undefined;
  if (/isa/i.test(rawType)) return AccountType.ISA;
  if (/sipp|pension|retirement|rrsp|401k|\bira\b/i.test(rawType)) return AccountType.PENSION;
  return undefined;
}

export type SnapTradeAccountIdentity = {
  institutionSlug: string;
  institutionName: string;
  // Raw durable-key candidates in priority order: institution-provided stable
  // id first, then brokerage account number, then the rotatable SnapTrade id.
  candidates: string[];
  canonical: Omit<CanonicalAccount, "durableKey">;
  holdingsEvidenceUsable: boolean;
  holdingsAsOf: string | null;
  transactionsSyncedThrough: string | null;
  category: string | null;
};

export function deriveSnapTradeAccountIdentity(account: SnapTradeAccount): SnapTradeAccountIdentity {
  const institutionSlug = slugifyInstitutionName(account.institution_name);
  const candidates: string[] = [];
  const institutionAccountId = account.institution_account_id?.trim();
  const number = account.number?.trim();
  if (institutionAccountId) candidates.push(`inst:${institutionAccountId}`);
  if (number) candidates.push(`num:${number}`);
  candidates.push(`stid:${account.id}`);

  const holdings = account.sync_status?.holdings;
  const holdingsEvidenceUsable =
    holdings?.holdings_unavailable !== true && holdings?.initial_sync_completed === true;

  return {
    institutionSlug,
    institutionName: account.institution_name,
    candidates,
    canonical: {
      institutionSlug,
      name: account.name?.trim() || `${account.institution_name} ${number ?? account.id}`.trim(),
      accountType: mapRawAccountType(account.raw_type),
      currency: account.balance?.total?.currency ?? undefined,
      externalId: account.id,
      brokerAccountRef: number || undefined
    },
    holdingsEvidenceUsable,
    holdingsAsOf: holdings?.last_successful_sync ?? null,
    transactionsSyncedThrough: account.sync_status?.transactions?.last_successful_sync ?? null,
    category: account.account_category ?? null
  };
}

function instrumentIdentityFromSymbol(
  symbol: z.infer<typeof snapTradeSymbolSchema>
): InstrumentIdentity {
  const aliases: InstrumentIdentity["aliases"] = [];
  if (symbol.id) {
    aliases.push({ source: SNAPTRADE_PROVIDER, aliasType: "universal_symbol_id", aliasValue: symbol.id });
  }
  if (symbol.symbol) {
    aliases.push({ source: SNAPTRADE_PROVIDER, aliasType: "symbol", aliasValue: symbol.symbol });
  }
  return {
    symbol: symbol.symbol ?? symbol.raw_symbol,
    name: symbol.description ?? undefined,
    figi: symbol.figi_code ?? undefined,
    exchange: symbol.exchange?.code ?? symbol.exchange?.mic_code ?? undefined,
    currency: symbol.currency?.code ?? undefined,
    aliases
  };
}

function mapActivityType(activity: SnapTradeActivity): TransactionType {
  const staticMap: Record<string, TransactionType> = {
    BUY: TransactionType.BUY,
    SELL: TransactionType.SELL,
    REI: TransactionType.BUY,
    DIVIDEND: TransactionType.DIVIDEND,
    SUBSTITUTE_DIVIDEND: TransactionType.DIVIDEND,
    STOCK_DIVIDEND: TransactionType.DIVIDEND,
    CONTRIBUTION: TransactionType.DEPOSIT,
    WITHDRAWAL: TransactionType.WITHDRAWAL,
    INTEREST: TransactionType.INTEREST,
    FEE: TransactionType.FEE,
    TAX: TransactionType.TAX,
    EXTERNAL_ASSET_TRANSFER_IN: TransactionType.TRANSFER_IN,
    EXTERNAL_ASSET_TRANSFER_OUT: TransactionType.TRANSFER_OUT,
    SPLIT: TransactionType.SPLIT,
    ADJUSTMENT: TransactionType.ADJUSTMENT
  };
  const mapped = staticMap[activity.type];
  if (mapped) return mapped;

  if (activity.type === "TRANSFER") {
    // In-kind transfers often report a zero cash leg, so direction comes from
    // the first non-zero of amount then units.
    for (const candidate of [activity.amount, activity.units]) {
      if (candidate === null || candidate === undefined) continue;
      const value = D(candidate);
      if (value.isZero()) continue;
      return value.isNegative() ? TransactionType.TRANSFER_OUT : TransactionType.TRANSFER_IN;
    }
    return TransactionType.UNKNOWN;
  }

  return TransactionType.UNKNOWN;
}

// Activity types that legitimately carry no cash amount. Any other type with
// a missing amount stays INVALID and reviewable instead of fabricating a
// zero-cost trade.
const ASSET_ONLY_ACTIVITY_TYPES = new Set([
  "SPLIT",
  "STOCK_DIVIDEND",
  "TRANSFER",
  "EXTERNAL_ASSET_TRANSFER_IN",
  "EXTERNAL_ASSET_TRANSFER_OUT",
  "OPTIONEXPIRATION",
  "OPTIONASSIGNMENT",
  "OPTIONEXERCISE"
]);

function parseInstant(value: string | null | undefined): Date | undefined {
  if (!value) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

export function mapSnapTradeActivity(
  activity: SnapTradeActivity,
  account: CanonicalAccount
): CanonicalTransaction {
  const type = mapActivityType(activity);
  const tradeDate = parseInstant(activity.trade_date) ?? parseInstant(activity.settlement_date);
  const settleDate = parseInstant(activity.settlement_date);

  // When price/amount/fee are denominated in a security (crypto quote pairs),
  // `currency` is null; an empty currency keeps the row INVALID and reviewable
  // instead of guessing a fiat denomination.
  const currency = activity.currency?.code ?? "";

  const symbol = activity.symbol ?? null;
  const instrument: InstrumentIdentity | undefined = symbol
    ? instrumentIdentityFromSymbol(symbol)
    : activity.option_symbol?.ticker
      ? {
          symbol: activity.option_symbol.ticker,
          name: activity.option_symbol.description ?? undefined,
          aliases: [
            {
              source: SNAPTRADE_PROVIDER,
              aliasType: "option_ticker",
              aliasValue: activity.option_symbol.ticker
            }
          ]
        }
      : undefined;

  return {
    source: TransactionSource.SNAPTRADE,
    account,
    type,
    tradeDate: tradeDate ?? new Date("Invalid"),
    settleDate,
    currency,
    quantity: activity.units ?? undefined,
    price: activity.price ?? undefined,
    // SnapTrade normalizes signs: balance-increasing activity is positive,
    // balance-decreasing is negative. Preserve them as reported.
    amount: activity.amount ?? (ASSET_ONLY_ACTIVITY_TYPES.has(activity.type) ? "0" : null),
    fees: activity.fee ?? "0",
    fxRate: activity.fx_rate ?? undefined,
    externalId: activity.id,
    description: activity.description ?? activity.type,
    instrument,
    metadata: {
      snapTrade: {
        activityId: activity.id,
        type: activity.type,
        optionType: activity.option_type ?? null,
        externalReferenceId: activity.external_reference_id ?? null,
        institution: activity.institution ?? null
      }
    }
  };
}

export type MappedPositionRow = {
  identity: InstrumentIdentity;
  quantity: string;
  marketValue?: string;
  currency?: string;
};

export class SnapTradeEvidenceError extends Error {}

export function mapSnapTradePositions(parsed: SnapTradePositionsResponse): {
  asOf: Date;
  rows: MappedPositionRow[];
} {
  const asOf = parseInstant(parsed.data_freshness.as_of);
  if (!asOf) {
    throw new SnapTradeEvidenceError(
      `Positions response has an invalid data_freshness.as_of: ${parsed.data_freshness.as_of}`
    );
  }

  const rows = parsed.results.map((position, index) => {
    const instrument = position.instrument;
    const label = instrument.symbol ?? instrument.raw_symbol ?? instrument.id ?? `#${index + 1}`;
    if (position.units === null || position.units === undefined) {
      throw new SnapTradeEvidenceError(
        `Position ${label} has no units; cannot assert complete position evidence`
      );
    }

    const aliases: InstrumentIdentity["aliases"] = [];
    if (instrument.id) {
      aliases.push({ source: SNAPTRADE_PROVIDER, aliasType: "instrument_id", aliasValue: instrument.id });
    }
    if (instrument.symbol) {
      aliases.push({ source: SNAPTRADE_PROVIDER, aliasType: "symbol", aliasValue: instrument.symbol });
    }
    const identity: InstrumentIdentity = {
      symbol: instrument.symbol ?? instrument.raw_symbol,
      name: instrument.description ?? undefined,
      figi: instrument.figi_instrument?.figi_code ?? undefined,
      exchange: instrument.exchange ?? undefined,
      currency: instrument.currency ?? undefined,
      assetType: instrument.kind,
      aliases
    };
    if (!identity.symbol && !identity.figi && !aliases.length) {
      throw new SnapTradeEvidenceError(
        `Position ${label} carries no usable instrument identity; cannot assert complete position evidence`
      );
    }

    const currency = position.currency ?? instrument.currency ?? undefined;
    const marketValue =
      position.price !== null && position.price !== undefined && currency
        ? D(position.units).times(D(position.price)).toString()
        : undefined;

    return {
      identity,
      quantity: position.units,
      marketValue,
      currency: marketValue ? currency : undefined
    } satisfies MappedPositionRow;
  });

  return { asOf, rows };
}

export function mapSnapTradeBalances(parsed: SnapTradeBalancesResponse): Array<{
  currency: string;
  balance: string;
}> {
  const byCurrency = new Map<string, ReturnType<typeof D>>();
  for (const [index, balance] of parsed.entries()) {
    const currency = balance.currency?.code?.trim().toUpperCase();
    if (!currency) {
      throw new SnapTradeEvidenceError(
        `Balance row ${index + 1} has no currency code; cannot assert complete cash evidence`
      );
    }
    if (balance.cash === null || balance.cash === undefined) {
      throw new SnapTradeEvidenceError(
        `Balance for ${currency} reports no cash value; cannot assert complete cash evidence`
      );
    }
    const previous = byCurrency.get(currency);
    byCurrency.set(currency, previous ? previous.plus(D(balance.cash)) : D(balance.cash));
  }

  return [...byCurrency.entries()].map(([currency, balance]) => ({
    currency,
    balance: balance.toString()
  }));
}

export function toReportingDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}
