import { noStoreJson } from "@/lib/api/response";
import { importRouteError } from "@/lib/import/route-errors";
import { discardStagedImportBatch } from "@/lib/ledger/ingestion";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";
import { refuseMovedWrite } from "@/lib/security/move-lock";

/**
 * Seconds the platform lets this function run (docs/DEPLOYMENT.md "Function durations"): above
 * four serializable attempts of at most 35 s each (`LEDGER_TRANSACTION_LIMITS`); nothing is
 * rebuilt.
 */
export const maxDuration = 180;

/**
 * Discards a staged import that was never committed: its rows, the batch, and its uploaded file
 * (the raw payload). 404 for a batch that is not the user's; 409 for a committed or rolled-back
 * one (a committed import is removed by rolling it back). The ledger is unchanged, so nothing is
 * rebuilt.
 */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  let userId: string | null = null;
  try {
    const vault = await requireApiVault();
    refuseMovedWrite(vault);
    userId = vault.userId;
    const { id } = await params;
    return noStoreJson(await discardStagedImportBatch(prisma, vault, id));
  } catch (error) {
    return importRouteError("imports.discard_failed", userId, error);
  }
}
