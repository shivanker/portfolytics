import { jsonError, noStoreJson } from "@/lib/api/response";
import { rollbackImportBatch } from "@/lib/ledger/ingestion";
import { prisma } from "@/lib/prisma";
import { requireApiUser } from "@/lib/security/auth";

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireApiUser();
    const { id } = await params;
    const batch = await rollbackImportBatch(prisma, user.id, id);
    return noStoreJson(batch);
  } catch (error) {
    return jsonError(error);
  }
}
