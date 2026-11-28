import { jsonError, noStoreJson } from "@/lib/api/response";
import { commitImportBatch } from "@/lib/ledger/ingestion";
import { prisma } from "@/lib/prisma";
import { requireApiUser } from "@/lib/security/auth";
import { rebuildAfterLedgerChange } from "@/lib/valuation/jobs";

/**
 * Commits a staged import, then, in the same request, backfills market data for instruments
 * new to the ledger (time-budgeted) and rebuilds the valuation. The commit stands whatever
 * happens after it; `afterCommit` reports the follow-up's statuses and counts.
 */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireApiUser();
    const { id } = await params;
    const batch = await commitImportBatch(prisma, user.id, id);
    const afterCommit = await rebuildAfterLedgerChange(prisma, user.id, { backfill: true });
    return noStoreJson({ ...batch, afterCommit });
  } catch (error) {
    return jsonError(error);
  }
}
