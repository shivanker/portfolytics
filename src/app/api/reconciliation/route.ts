import { jsonError, noStoreJson } from "@/lib/api/response";
import { prisma } from "@/lib/prisma";
import { runReconciliation } from "@/lib/ledger/reconciliation";
import { withAccounts } from "@/lib/ledger/accounts";
import { requireApiVault } from "@/lib/security/auth";

export async function GET() {
  try {
    const vault = await requireApiVault();
    const run = await prisma.reconciliationRun.findFirst({
      where: { userId: vault.userId },
      orderBy: { createdAt: "desc" },
      include: { items: { include: { instrument: true } } }
    });
    const latest = run ? { ...run, items: await withAccounts(prisma, vault, run.items) } : null;
    return noStoreJson({ latest });
  } catch (error) {
    return jsonError(error);
  }
}

export async function POST() {
  try {
    const vault = await requireApiVault();
    const run = await runReconciliation(prisma, vault);
    return noStoreJson(run);
  } catch (error) {
    return jsonError(error);
  }
}
