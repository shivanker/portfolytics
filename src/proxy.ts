/**
 * Next.js proxy (formerly middleware), on every page and API request:
 *
 * - refuses cross-site mutating API requests (`src/lib/security/origin.ts`), in one place
 *   rather than in each route;
 * - sets the Content-Security-Policy (`src/lib/security/headers.ts`): a per-request nonce for
 *   pages, passed to Next.js on the request so its inline scripts carry it, and a policy that
 *   allows nothing for API responses.
 */
import { NextResponse, type NextRequest } from "next/server";
import { PRIVATE_NO_STORE } from "@/lib/api/response";
import { env } from "@/lib/env";
import { log } from "@/lib/log";
import { API_CONTENT_SECURITY_POLICY, newCspNonce, pageContentSecurityPolicy } from "@/lib/security/headers";
import { checkOrigin } from "@/lib/security/origin";

const CSP = "Content-Security-Policy";

export function proxy(request: NextRequest) {
  if (request.nextUrl.pathname === "/api" || request.nextUrl.pathname.startsWith("/api/")) {
    const verdict = checkOrigin(request.method, request.headers.get("origin"), [request.nextUrl.origin, env.APP_URL]);
    if (verdict !== "ok") {
      log.warn("security.origin_rejected", { reason: verdict });
      return NextResponse.json({ error: "Cross-origin request refused" }, { status: 403, headers: { "Cache-Control": PRIVATE_NO_STORE, [CSP]: API_CONTENT_SECURITY_POLICY } });
    }
    const response = NextResponse.next();
    response.headers.set(CSP, API_CONTENT_SECURITY_POLICY);
    return response;
  }
  const policy = pageContentSecurityPolicy(newCspNonce());
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(CSP, policy);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set(CSP, policy);
  return response;
}

export const config = {
  // Everything but the build's static files, the icons, and the web app manifest.
  matcher: ["/((?!_next/static|_next/image|icon\\.svg|favicon\\.ico|apple-icon\\.png|icons/|manifest\\.webmanifest).*)"]
};
