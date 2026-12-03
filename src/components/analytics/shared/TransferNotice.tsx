import Link from "next/link";
import { transfersToReviewText } from "@/lib/ui/format";

/**
 * "3 possible transfers between your accounts to review", linking to that section of the
 * Reconciliation page. The count comes from the stored valuation build (never from a URL);
 * nothing renders when it is zero.
 */
export function TransferNotice({ count, className = "" }: { count: number | null | undefined; className?: string }) {
  if (!count || count <= 0) return null;
  return (
    <p className={`text-compact ${className}`} role="status">
      <Link href="/reconciliation#transfers" className="link-action">
        {transfersToReviewText(count)} ↗
      </Link>
    </p>
  );
}
