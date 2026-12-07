import { noStoreJson } from "@/lib/api/response";
import { importRouteError } from "@/lib/import/route-errors";
import { importBatchOutcome } from "@/lib/import/batch-outcome";
import { rollbackImportBatch } from "@/lib/ledger/ingestion";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";
import { refuseMovedWrite } from "@/lib/security/move-lock";
import { rebuildAfterLedgerChange } from "@/lib/valuation/jobs";

/**
 * Seconds the platform lets this function run (docs/DEPLOYMENT.md "Function durations"): the
 * Hobby plan's maximum: up to four serializable rollback attempts of at most 35 s each
 * (`LEDGER_TRANSACTION_LIMITS`), then the valuation rebuild.
 */
export const maxDuration = 300;

/**
 * Rolls back an import batch, then rebuilds the valuation in the same request. The rollback
 * stands whatever happens after it; `afterRollback` reports the rebuild's status. The answer is
 * the batch's bounded outcome (`importBatchOutcome`).
 */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  let userId: string | null = null;
  try {
    const vault = await requireApiVault();
    refuseMovedWrite(vault);
    userId = vault.userId;
    const { id } = await params;
    const batch = await rollbackImportBatch(prisma, vault, id);
    const afterRollback = await rebuildAfterLedgerChange(prisma, vault, { backfill: false });
    return noStoreJson({ ...importBatchOutcome(batch), afterRollback });
  } catch (error) {
    return importRouteError("imports.rollback_failed", userId, error);
  }
}
