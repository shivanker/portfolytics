import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { authCookieName } from "@/lib/security/auth";

export async function POST(request: Request) {
  (await cookies()).delete(authCookieName);
  return NextResponse.redirect(new URL("/login", request.url), 303);
}
