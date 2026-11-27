import { jsonError, noStoreJson } from "@/lib/api/response";
import { prisma } from "@/lib/prisma";
import { requireApiUser } from "@/lib/security/auth";

export async function GET() {
  try {
    const user = await requireApiUser();
    const transactions = await prisma.transaction.findMany({
      where: { userId: user.id },
      orderBy: [{ tradeDate: "desc" }, { createdAt: "desc" }],
      include: { account: true, instrument: true },
      take: 500
    });
    return noStoreJson({ transactions });
  } catch (error) {
    return jsonError(error);
  }
}
