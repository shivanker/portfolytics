import { jsonError, noStoreJson } from "@/lib/api/response";
import { prisma } from "@/lib/prisma";
import { runReconciliation } from "@/lib/ledger/reconciliation";
import { requireApiUser } from "@/lib/security/auth";

export async function GET() {
  try {
    const user = await requireApiUser();
    const latest = await prisma.reconciliationRun.findFirst({
      where: { userId: user.id },
      orderBy: { createdAt: "desc" },
      include: { items: { include: { account: true, instrument: true } } }
    });
    return noStoreJson({ latest });
  } catch (error) {
    return jsonError(error);
  }
}

export async function POST() {
  try {
    const user = await requireApiUser();
    const run = await runReconciliation(prisma, user.id);
    return noStoreJson(run);
  } catch (error) {
    return jsonError(error);
  }
}
