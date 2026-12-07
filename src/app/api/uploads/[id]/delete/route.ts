import { noStoreJson } from "@/lib/api/response";
import { importRouteError } from "@/lib/import/route-errors";
import { deleteUnimportedUpload } from "@/lib/ledger/ingestion";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";
import { refuseMovedWrite } from "@/lib/security/move-lock";

/**
 * Deletes one of the user's uploads that no import uses: a file that failed to parse, or one
 * whose staging never finished (review 2, finding 8). 404 for an upload that is not the user's;
 * 409 for one an import or evidence uses (discard the preview or roll back the import instead).
 * The ledger is unchanged, so nothing is rebuilt.
 */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  let userId: string | null = null;
  try {
    const vault = await requireApiVault();
    refuseMovedWrite(vault);
    userId = vault.userId;
    const { id } = await params;
    return noStoreJson(await deleteUnimportedUpload(prisma, vault, id));
  } catch (error) {
    return importRouteError("imports.upload_delete_failed", userId, error);
  }
}
