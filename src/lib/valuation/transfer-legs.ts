/**
 * What a valuation build applied a transfer between the user's own accounts to, in a form that
 * survives the snapshot exactly: a digest of both legs as the ledger holds them now. Pure.
 *
 * The figures a build stores are rounded (money to twelve places, `SNAPSHOT_MONEY_DECIMALS`)
 * and its leg days are the days the engine applied them on (a row dated after the valuation day
 * is applied on that day). Neither can be compared with the ledger: a settled amount with more
 * places than the snapshot keeps would never compare equal, and a future-dated leg would differ
 * until its day came. So the build also stores this digest, made from each leg's account, its
 * own ledger day, and the exact currency and signed amount it settled, and the review compares
 * it with the same digest of the rows as they are now (`linkStatus` in
 * `src/lib/ledger/transfer-section.ts`). It covers both legs: a build that applied a link to an
 * incoming row that has since been corrected does not match, whatever the outgoing leg says.
 */
import { createHash } from "node:crypto";
import type { LocalDate } from "@/lib/analytics/types";
import type { Decimal } from "@/lib/decimal";

/** One leg as the digest reads it: its account, its own ledger day, and the cash it settled (signed). */
export type TransferLegFact = { accountId: string; date: LocalDate; settled: { currency: string; amount: Decimal } };

const legText = (leg: TransferLegFact) => [leg.accountId, leg.date, leg.settled.currency, leg.settled.amount.toFixed()];

/** The digest of a link's two legs (hex SHA-256 over their exact facts, outgoing leg first). */
export function transferLegsDigest(out: TransferLegFact, arrived: TransferLegFact): string {
  return createHash("sha256").update(JSON.stringify(["transfer-legs/1", legText(out), legText(arrived)])).digest("hex");
}
