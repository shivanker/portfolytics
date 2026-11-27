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
