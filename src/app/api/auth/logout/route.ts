import { NextResponse } from "next/server";
import { log } from "@/lib/log";
import { clearSession, noStore } from "@/lib/security/session";

/** Sign-out of this browser: expires the session cookie. */
export async function POST(request: Request) {
  const response = noStore(NextResponse.redirect(new URL("/login", request.url), 303));
  clearSession(response);
  log.event("auth.sign_out");
  return response;
}
