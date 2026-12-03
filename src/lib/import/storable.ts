import { Decimal } from "@/lib/decimal";
import type { CanonicalTransaction } from "@/lib/ledger/types";

/**
 * The ledger stores money and quantities as `numeric(36,12)`: at most twelve decimal places and
 * at most twenty-four integer digits (`storedNumeric` in `src/lib/vault/rows.ts` rounds beyond
 * the first and refuses beyond the second). A script-only importer checks every figure it derives
 * against that rule before anything is stored, so a value is never rounded on the way in and a
 * refusal comes before the raw payload is written, not during the economic write.
 */
const PLACES = 12;
const LIMIT = new Decimal(10).pow(24);

/** Why `value` cannot be stored exactly, or null when it can. */
export function unstorableReason(value: Decimal.Value): string | null {
  const decimal = new Decimal(value);
  if (!decimal.isFinite()) return "is not a finite number";
  if (decimal.decimalPlaces() > PLACES) return `has more than ${PLACES} decimal places, which the ledger cannot store exactly`;
  if (decimal.abs().gte(LIMIT)) return "has more than 24 integer digits, more than the ledger can store";
  return null;
}

const FIELDS = ["amount", "quantity", "price", "fees", "taxes", "fxRate"] as const;

/** Every figure of every row against the storage rule: one problem per offending field. */
export function unstorableFields(transactions: CanonicalTransaction[]): string[] {
  const problems: string[] = [];
  for (const tx of transactions) {
    for (const field of FIELDS) {
      const value = tx[field];
      if (value === undefined || value === null) continue;
      const reason = unstorableReason(value);
      if (reason) problems.push(`${tx.externalId ?? "a row"}: its ${field} ${reason}`);
    }
  }
  return problems;
}
