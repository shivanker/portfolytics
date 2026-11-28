import { jsonError, noStoreJson } from "@/lib/api/response";
import { discardStagedImportBatch } from "@/lib/ledger/ingestion";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";

/**
 * Discards a staged import that was never committed: its rows, the batch, and its uploaded file
 * (the raw payload). 404 for a batch that is not the user's; 409 for a committed or rolled-back
 * one (a committed import is removed by rolling it back). The ledger is unchanged, so nothing is
 * rebuilt.
 */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const vault = await requireApiVault();
    const { id } = await params;
    return noStoreJson(await discardStagedImportBatch(prisma, vault, id));
  } catch (error) {
    return jsonError(error);
  }
}
