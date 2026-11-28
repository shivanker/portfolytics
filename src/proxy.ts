/**
 * Next.js proxy (formerly middleware). One job: refuse cross-site mutating API requests
 * (`src/lib/security/origin.ts`), in one place rather than in each route.
 */
import { NextResponse, type NextRequest } from "next/server";
import { PRIVATE_NO_STORE } from "@/lib/api/response";
import { env } from "@/lib/env";
import { log } from "@/lib/log";
import { checkOrigin } from "@/lib/security/origin";

export function proxy(request: NextRequest) {
  const verdict = checkOrigin(request.method, request.headers.get("origin"), [request.nextUrl.origin, env.APP_URL]);
  if (verdict === "ok") return NextResponse.next();
  log.warn("security.origin_rejected", { reason: verdict });
  return NextResponse.json({ error: "Cross-origin request refused" }, { status: 403, headers: { "Cache-Control": PRIVATE_NO_STORE } });
}

export const config = {
  matcher: "/api/:path*"
};
