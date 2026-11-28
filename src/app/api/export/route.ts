import { NextResponse } from "next/server";
import { jsonError, PRIVATE_NO_STORE } from "@/lib/api/response";
import { textByteStream } from "@/lib/export/json-stream";
import { streamUserExport } from "@/lib/export/user-export";
import { log, safeError } from "@/lib/log";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";

export const dynamic = "force-dynamic";
/**
 * Seconds the platform lets this function run, sending included (docs/DEPLOYMENT.md
 * "Function durations"): the Hobby plan's maximum, because a large export streams for as long
 * as the client takes to download it.
 */
export const maxDuration = 300;

/**
 * The signed-in user's own export, as an attachment. Answered only for a same-origin request
 * (the browser's `Sec-Fetch-Site`): the session cookie is `SameSite=Lax`, so it travels on a
 * top-level navigation from any site, and a link elsewhere must not make the browser save the
 * decrypted portfolio unasked. The Settings page's link is a same-origin navigation.
 *
 * The body is streamed (`streamUserExport`), so it is never held whole and the platform's limit
 * on a buffered response does not apply. The session is checked before the response starts. A
 * failure after that cannot change the status, so the stream breaks off (the browser reports a
 * failed download) and the failure is logged as `safeError` only.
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
    const body = textByteStream(streamUserExport(prisma, vault), (error) => log.error("export.stream_failed", { error: safeError(error) }));
    return new Response(body, {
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
