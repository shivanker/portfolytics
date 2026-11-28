import type { AccountType, TransactionSource, TransactionType } from "@prisma/client";
import type { Decimal } from "@/lib/decimal";

export type InstrumentIdentity = {
  name?: string;
  symbol?: string;
  isin?: string;
  cusip?: string;
  figi?: string;
  exchange?: string;
  currency?: string;
  assetType?: string;
  aliases?: Array<{ source: string; aliasType: string; aliasValue: string }>;
};

export type CanonicalAccount = {
  institutionSlug: string;
  name: string;
  accountType?: AccountType;
  currency?: string;
  durableKey: string;
  externalId?: string;
  brokerAccountRef?: string;
};

export type CanonicalTransaction = {
  source: TransactionSource;
  account: CanonicalAccount;
  type: TransactionType;
  tradeDate: Date;
  settleDate?: Date;
  currency: string;
  quantity?: Decimal | string | number | null;
  price?: Decimal | string | number | null;
  /**
   * The currency `price` is quoted in, set only when it is not `currency` (Trading 212: a share
   * priced in another currency than the cash that moved). Never used for cash or cost; only price
   * anchors and the cross-check read such a price.
   */
  priceCurrency?: string;
  amount: Decimal | string | number | null;
  fees?: Decimal | string | number | null;
  taxes?: Decimal | string | number | null;
  fxRate?: Decimal | string | number | null;
  externalId?: string;
  description?: string;
  instrument?: InstrumentIdentity;
  metadata?: Record<string, unknown>;
  rawPayloadId?: string;
  stableRowKey?: string;
};

export type CanonicalPosition = {
  account: CanonicalAccount;
  instrument: InstrumentIdentity;
  asOf: Date;
  quantity: Decimal | string | number;
  marketValue?: Decimal | string | number | null;
  currency?: string;
  source: TransactionSource;
};

export type CanonicalCashBalance = {
  account: CanonicalAccount;
  asOf: Date;
  currency: string;
  balance: Decimal | string | number;
  source: TransactionSource;
};

export type IngestionCounts = {
  inserted: number;
  skipped: number;
  duplicate: number;
  conflict: number;
  error: number;
};

export type ClassifiedTransaction =
  | { disposition: "NEW"; transaction: CanonicalTransaction; dedupKey: string }
  // transactionId is null for a row that repeats an earlier row of its own batch at preview (no ledger row yet).
  | { disposition: "DUPLICATE"; transaction: CanonicalTransaction; dedupKey: string; transactionId: string | null }
  | { disposition: "CONFLICT"; transaction: CanonicalTransaction; dedupKey: string; transactionId: string | null; conflicts: string[] }
  | { disposition: "INVALID"; transaction: CanonicalTransaction; dedupKey?: string; errors: string[] };
