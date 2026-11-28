import crypto from "node:crypto";
import type { CanonicalTransaction } from "@/lib/ledger/types";
import { D } from "@/lib/decimal";

function normalize(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).trim().toUpperCase();
}

function hash(parts: unknown[]): string {
  return crypto.createHash("sha256").update(parts.map(normalize).join("|")).digest("hex");
}

export function instrumentKey(tx: CanonicalTransaction): string {
  const instrument = tx.instrument;
  if (!instrument) return "CASH";
  const symbolKey = [instrument.symbol, instrument.exchange, instrument.currency]
    .filter(Boolean)
    .join(":");
  return normalize(
    instrument.isin ??
      instrument.figi ??
      instrument.cusip ??
      (symbolKey || instrument.name),
  );
}

/**
 * A row's import identity is `computeDedupKey`: the file's own id when it has one, otherwise a
 * hash of its facts and `stableRowKey`. The facts keep the trade *day*, not the instant.
 *
 * `identityFacts` is that hash without `stableRowKey`: two rows of one file with equal
 * `identityFacts` would have the same identity unless their `stableRowKey`s differ. Formats
 * number such rows by it (`numberOccurrences` in `src/lib/import/formats/values.ts`), so the
 * numbering can never be coarser than the identity (review 2, finding 4).
 */
export function identityFacts(tx: CanonicalTransaction): string {
  return computeDedupKey({ ...tx, externalId: undefined, stableRowKey: undefined });
}

export function computeDedupKey(tx: CanonicalTransaction): string {
  if (tx.externalId) {
    return `e:${hash([tx.source, tx.externalId])}`;
  }

  const economic = [
    tx.source,
    tx.account.durableKey,
    tx.type,
    tx.tradeDate,
    instrumentKey(tx),
    tx.quantity === undefined || tx.quantity === null ? "" : D(tx.quantity).toString(),
    tx.price === undefined || tx.price === null ? "" : D(tx.price).toString(),
    tx.amount === undefined || tx.amount === null ? "" : D(tx.amount).toString(),
    tx.currency,
    tx.stableRowKey ?? ""
  ];

  return `h:${hash(economic)}`;
}
