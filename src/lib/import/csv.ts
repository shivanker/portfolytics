import { parse } from "csv-parse/sync";
import { AccountType, TransactionSource, TransactionType } from "@prisma/client";
import type { CanonicalAccount, CanonicalTransaction } from "@/lib/ledger/types";
import { D, Decimal } from "@/lib/decimal";

type CsvRecord = Record<string, string | undefined>;

export type CsvImportOptions = {
  institutionSlug: string;
  accountName: string;
  accountType?: AccountType;
  accountCurrency?: string;
  durableAccountKey?: string;
};

export const fieldAliases: Record<string, string[]> = {
  action: ["action", "type", "transaction type", "activity type"],
  date: ["time", "date", "trade date", "transaction date", "created"],
  id: ["id", "transaction id", "reference", "activity id"],
  isin: ["isin"],
  symbol: ["ticker", "symbol", "instrument", "epic"],
  // Not "description": a description is private free text, and a name reaches the shared catalogue (review 2, finding 3).
  name: ["name", "instrument name"],
  quantity: ["no. of shares", "shares", "quantity", "qty", "units"],
  price: ["price / share", "price", "share price"],
  priceCurrency: ["currency (price / share)", "price currency"],
  total: ["total", "amount", "net amount", "value"],
  totalCurrency: ["currency (total)", "currency", "amount currency"],
  fees: ["fee", "fees", "commission", "charges"],
  taxes: ["tax", "taxes", "stamp duty"]
};

function get(record: CsvRecord, field: keyof typeof fieldAliases): string | undefined {
  const keys = Object.keys(record);
  for (const alias of fieldAliases[field]) {
    const found = keys.find((key) => key.trim().toLowerCase() === alias);
    const value = found ? record[found] : undefined;
    if (value !== undefined && value !== "") return value;
  }
  return undefined;
}

function parseDecimal(value: string | undefined): Decimal | undefined {
  if (!value) return undefined;
  const cleaned = value.replace(/[£$€,]/g, "").trim();
  if (!cleaned) return undefined;
  return new Decimal(cleaned);
}

function parseDate(value: string | undefined): Date {
  if (!value) return new Date("Invalid");
  const date = new Date(value);
  if (!Number.isNaN(date.getTime())) return date;
  const [day, month, year] = value.split(/[/-]/).map(Number);
  if (day && month && year) return new Date(Date.UTC(year, month - 1, day));
  return new Date("Invalid");
}

export function inferType(action: string | undefined): TransactionType {
  const normalized = (action ?? "").toLowerCase();
  if (normalized.includes("buy")) return TransactionType.BUY;
  if (normalized.includes("sell")) return TransactionType.SELL;
  if (normalized.includes("deposit")) return TransactionType.DEPOSIT;
  if (normalized.includes("withdraw")) return TransactionType.WITHDRAWAL;
  if (normalized.includes("dividend")) return TransactionType.DIVIDEND;
  if (normalized.includes("interest")) return TransactionType.INTEREST;
  if (normalized.includes("fee") || normalized.includes("commission")) return TransactionType.FEE;
  if (normalized.includes("tax")) return TransactionType.TAX;
  if (normalized.includes("transfer in")) return TransactionType.TRANSFER_IN;
  if (normalized.includes("transfer out")) return TransactionType.TRANSFER_OUT;
  if (normalized.includes("split")) return TransactionType.SPLIT;
  if (normalized.includes("vest")) return TransactionType.VEST;
  return TransactionType.UNKNOWN;
}

export function signedAmount(type: TransactionType, total: Decimal | undefined): Decimal {
  const value = D(total ?? 0);
  if (
    new Set<TransactionType>([
      TransactionType.BUY,
      TransactionType.WITHDRAWAL,
      TransactionType.FEE,
      TransactionType.TAX
    ]).has(type)
  ) {
    return value.abs().negated();
  }
  if (type === TransactionType.TRANSFER_OUT) return value.abs().negated();
  return value.abs();
}

export function parseTransactionsCsv(content: string, options: CsvImportOptions): CanonicalTransaction[] {
  const records = parse(content, {
    columns: true,
    skip_empty_lines: true,
    bom: true,
    trim: true
  }) as CsvRecord[];

  const account: CanonicalAccount = {
    institutionSlug: options.institutionSlug,
    name: options.accountName,
    accountType: options.accountType,
    currency: options.accountCurrency,
    durableKey: options.durableAccountKey ?? options.accountName.toLowerCase().replace(/[^a-z0-9]+/g, "-")
  };

  return records.map((record, index) => {
    const type = inferType(get(record, "action"));
    const quantity = parseDecimal(get(record, "quantity"));
    const price = parseDecimal(get(record, "price"));
    const total = parseDecimal(get(record, "total"));
    const fees = parseDecimal(get(record, "fees")) ?? new Decimal(0);
    const taxes = parseDecimal(get(record, "taxes")) ?? new Decimal(0);
    const currency = get(record, "totalCurrency") ?? get(record, "priceCurrency") ?? options.accountCurrency ?? "GBP";
    const symbol = get(record, "symbol");
    const isin = get(record, "isin");
    const name = get(record, "name");

    return {
      source: TransactionSource.CSV,
      account,
      type,
      tradeDate: parseDate(get(record, "date")),
      currency,
      quantity,
      price,
      amount: signedAmount(type, total),
      fees,
      taxes,
      externalId: get(record, "id"),
      description: get(record, "action") ?? name,
      stableRowKey: String(index + 1),
      instrument:
        symbol || isin || name
          ? {
              name,
              symbol,
              isin,
              currency: get(record, "priceCurrency") ?? currency,
              aliases: symbol ? [{ source: options.institutionSlug, aliasType: "symbol", aliasValue: symbol }] : []
            }
          : undefined,
      metadata: record
    } satisfies CanonicalTransaction;
  });
}
