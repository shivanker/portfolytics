/**
 * The one order of ledger rows (docs/simplification/IMPLEMENTATION.md section 1.8): the trade
 * instant, then, between rows of the same instant, the type's rank within a day, then the import
 * identity (`dedupKey`) in byte order. Nothing else decides: not the file's order, not the order
 * rows were inserted in.
 *
 * A row from a source that gives only a date sits at the start of that date in its source's zone
 * (UTC for the CSV formats, the statement's zone for Interactive Brokers), so every row of a
 * date-only day shares one instant and the rank decides: cash in, purchases, sales, income and
 * charges, cash out. A date-only purchase is then replayed before a sale written above it in a
 * newest-first file, and the cost that remains is the purchase's average, not the older lot's.
 */
import type { TransactionType } from "@prisma/client";

const RANK: Record<TransactionType, number> = {
  DEPOSIT: 0,
  TRANSFER_IN: 0,
  BUY: 1,
  VEST: 1,
  SELL: 2,
  DIVIDEND: 3,
  INTEREST: 3,
  FEE: 3,
  TAX: 3,
  ADJUSTMENT: 3,
  FX: 3,
  SPLIT: 3,
  UNKNOWN: 3,
  WITHDRAWAL: 4,
  TRANSFER_OUT: 4
};

/** A row's place among rows of the same instant: 0 cash in, 1 purchases, 2 sales, 3 income, charges and the rest, 4 cash out. */
export function rankOf(type: TransactionType): number {
  return RANK[type];
}

export type LedgerOrdered = { tradeDate: Date; type: TransactionType; dedupKey: string };

/** Byte order of two strings' UTF-8 encodings (import identities are ASCII, where it is code-unit order). */
function compareBytes(a: string, b: string): number {
  if (a === b) return 0;
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/** Ledger order: the trade instant, then `rankOf`, then `dedupKey` in byte order. */
export function compareLedgerOrder(a: LedgerOrdered, b: LedgerOrdered): number {
  return a.tradeDate.getTime() - b.tradeDate.getTime() || rankOf(a.type) - rankOf(b.type) || compareBytes(a.dedupKey, b.dedupKey);
}
