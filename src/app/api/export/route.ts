import { jsonError, PRIVATE_NO_STORE } from "@/lib/api/response";
import { buildUserExport } from "@/lib/export/user-export";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";

export async function GET() {
  try {
    const vault = await requireApiVault();
    const payload = await buildUserExport(prisma, vault);
    return new Response(JSON.stringify(payload, null, 2), {
      headers: {
        "Content-Type": "application/json",
        "Content-Disposition": `attachment; filename="portfolytics-export-${vault.userId}.json"`,
        "Cache-Control": PRIVATE_NO_STORE
      }
    });
  } catch (error) {
    return jsonError(error);
  }
}
