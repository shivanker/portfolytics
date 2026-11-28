import Link from "next/link";
import { requireUser } from "@/lib/security/auth";
import { FallbackShell } from "@/components/analytics/shell/FallbackShell";
import { EmptyState } from "@/components/analytics/shared/states";

/**
 * 404 for a holding the user never held (or never held in the given account): the service
 * returned null. Rendered with a 404 status by `notFound()`.
 */
export default async function HoldingNotFound() {
  const user = await requireUser();
  return (
    <FallbackShell user={{ email: user.email, baseCurrency: user.baseCurrency }} title="Holding not found">
      <EmptyState
        title="There is no position in this instrument in your accounts"
        actions={
          <Link href="/holdings" className="btn btn-solid">
            Back to Holdings
          </Link>
        }
      >
        The link may be out of date, or the instrument was never held in the selected account.
      </EmptyState>
    </FallbackShell>
  );
}
