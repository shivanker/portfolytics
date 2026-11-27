import { jsonError } from "@/lib/api/response";
import { buildUserExport } from "@/lib/export/user-export";
import { prisma } from "@/lib/prisma";
import { requireApiUser } from "@/lib/security/auth";

export async function GET() {
  try {
    const user = await requireApiUser();
    const payload = await buildUserExport(prisma, user.id);
    return new Response(JSON.stringify(payload, null, 2), {
      headers: {
        "Content-Type": "application/json",
        "Content-Disposition": `attachment; filename="portfolytics-export-${user.id}.json"`,
        "Cache-Control": "no-store"
      }
    });
  } catch (error) {
    return jsonError(error);
  }
}
