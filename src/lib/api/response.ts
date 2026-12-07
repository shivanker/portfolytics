import { NextResponse } from "next/server";
import { UserMoved } from "@/lib/security/move-lock";

/**
 * Every API response is private and never stored by a browser, proxy, or CDN
 * (docs/PRIVACY_MODEL.md "Rules for code" 2). The log canary test checks it on every route.
 */
export const PRIVATE_NO_STORE = "private, no-store";

export function jsonError(error: unknown, fallback = "Something went wrong") {
  const candidateStatus =
    typeof error === "object" && error !== null && "status" in error
      ? Number((error as { status: unknown }).status)
      : 500;
  const status =
    Number.isInteger(candidateStatus) && candidateStatus >= 400 && candidateStatus <= 599
      ? candidateStatus
      : 500;
  const message =
    status < 500 && error instanceof Error ? error.message : fallback;
  // A moved user's write (409) says so by code, so a client can tell it from other conflicts.
  const body = error instanceof UserMoved ? { error: message, code: error.code } : { error: message };
  return NextResponse.json(body, { status, headers: { "Cache-Control": PRIVATE_NO_STORE } });
}

export function noStoreJson<T>(payload: T, init?: ResponseInit) {
  const response = NextResponse.json(payload, init);
  response.headers.set("Cache-Control", PRIVATE_NO_STORE);
  return response;
}
