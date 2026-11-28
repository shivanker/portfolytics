import { NextResponse } from "next/server";
import { log, safeError } from "@/lib/log";
import { prisma } from "@/lib/prisma";
import { clearSession, endSession, noStore, readSessionToken } from "@/lib/security/session";

/**
 * Sign-out of this browser: deletes the session's row, so the cookie (even with AUTH_SECRET)
 * opens nothing again, and expires the cookie. Redirects to /login whatever happens.
 */
export async function POST(request: Request) {
  const response = noStore(NextResponse.redirect(new URL("/login", request.url), 303));
  clearSession(response);
  try {
    const ended = await endSession(prisma, readSessionToken(request));
    log.event("auth.sign_out", { ended });
  } catch (error) {
    log.error("auth.sign_out_failed", { error: safeError(error) });
  }
  return response;
}
