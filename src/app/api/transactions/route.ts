import { jsonError, noStoreJson } from "@/lib/api/response";
import { prisma } from "@/lib/prisma";
import { withAccounts } from "@/lib/ledger/accounts";
import { requireApiVault } from "@/lib/security/auth";

export async function GET() {
  try {
    const vault = await requireApiVault();
    const rows = await prisma.transaction.findMany({
      where: { userId: vault.userId },
      orderBy: [{ tradeDate: "desc" }, { createdAt: "desc" }],
      include: { instrument: true },
      take: 500
    });
    return noStoreJson({ transactions: await withAccounts(prisma, vault, rows) });
  } catch (error) {
    return jsonError(error);
  }
}
