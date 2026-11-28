import { jsonError, noStoreJson } from "@/lib/api/response";
import { rollbackImportBatch } from "@/lib/ledger/ingestion";
import { prisma } from "@/lib/prisma";
import { requireApiUser } from "@/lib/security/auth";
import { rebuildAfterLedgerChange } from "@/lib/valuation/jobs";

/**
 * Rolls back an import batch, then rebuilds the valuation in the same request. The rollback
 * stands whatever happens after it; `afterRollback` reports the rebuild's status.
 */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireApiUser();
    const { id } = await params;
    const batch = await rollbackImportBatch(prisma, user.id, id);
    const afterRollback = await rebuildAfterLedgerChange(prisma, user.id, { backfill: false });
    return noStoreJson({ ...batch, afterRollback });
  } catch (error) {
    return jsonError(error);
  }
}
