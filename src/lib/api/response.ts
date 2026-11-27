import { NextResponse } from "next/server";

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
  return NextResponse.json({ error: message }, { status });
}

export function noStoreJson<T>(payload: T, init?: ResponseInit) {
  const response = NextResponse.json(payload, init);
  response.headers.set("Cache-Control", "no-store");
  return response;
}
