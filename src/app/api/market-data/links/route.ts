import { UserRole } from "@prisma/client";
import { jsonError, noStoreJson } from "@/lib/api/response";
import { listMarketLinks } from "@/lib/market-data/links";
import { prisma } from "@/lib/prisma";
import { requireApiUser } from "@/lib/security/auth";

/** Market-link status for every instrument (ADMIN only; links are global, not user data). */
export async function GET() {
  try {
    const user = await requireApiUser();
    if (user.role !== UserRole.ADMIN) {
      throw Object.assign(new Error("Only an admin can view market links"), { status: 403 });
    }
    return noStoreJson({ links: await listMarketLinks(prisma) });
  } catch (error) {
    return jsonError(error);
  }
}
