import { jsonError, noStoreJson } from "@/lib/api/response";
import { prisma } from "@/lib/prisma";
import { latestPresentedRun, runReconciliation } from "@/lib/ledger/reconciliation";
import { requireApiVault } from "@/lib/security/auth";
import { refuseMovedWrite } from "@/lib/security/move-lock";

export async function GET() {
  try {
    const vault = await requireApiVault();
    return noStoreJson({ latest: await latestPresentedRun(prisma, vault) });
  } catch (error) {
    return jsonError(error);
  }
}

export async function POST() {
  try {
    const vault = await requireApiVault();
    refuseMovedWrite(vault);
    const run = await runReconciliation(prisma, vault);
    return noStoreJson(run);
  } catch (error) {
    return jsonError(error);
  }
}
