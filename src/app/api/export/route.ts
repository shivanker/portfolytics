import { NextResponse } from "next/server";
import { jsonError, PRIVATE_NO_STORE } from "@/lib/api/response";
import { buildUserExport } from "@/lib/export/user-export";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";

/**
 * The signed-in user's own export, as an attachment. Answered only for a same-origin request
 * (the browser's `Sec-Fetch-Site`): the session cookie is `SameSite=Lax`, so it travels on a
 * top-level navigation from any site, and a link elsewhere must not make the browser save the
 * decrypted portfolio unasked. The Settings page's link is a same-origin navigation.
 */
export async function GET(request: Request) {
  if (request.headers.get("sec-fetch-site") !== "same-origin") {
    return NextResponse.json(
      { error: "Download your export from the Settings page." },
      { status: 403, headers: { "Cache-Control": PRIVATE_NO_STORE } }
    );
  }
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
