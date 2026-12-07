/**
 * The listing routes' errors (WP28): a status, a stable code the client branches on, a message the
 * user can read, and for a refused choice the evidence that refused it. Messages never carry a
 * provider's text, a query, or anything else from the request beyond the listing symbol the user
 * typed (`ListingErrorBody`).
 */
import { NextResponse } from "next/server";
import type { z } from "zod";
import { readTextBody, requireJsonContentType } from "@/lib/api/request-body";
import { PRIVATE_NO_STORE } from "@/lib/api/response";
import { log, safeError } from "@/lib/log";
import { UserMoved } from "@/lib/security/move-lock";
import type { ListingErrorBody, ListingErrorCode, ListingEvidence } from "@/lib/listings/types";

export class ListingRouteError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: ListingErrorCode,
    readonly evidence?: ListingEvidence
  ) {
    super(message);
    this.name = "ListingRouteError";
  }
}

export type ListingRouteEvent =
  | "listings.summary_failed"
  | "listings.check_failed"
  | "listings.choose_failed"
  | "listings.clear_failed"
  | "listings.lookup_failed"
  | "listings.suggest_failed";

/**
 * How a listing route answers a failure: a `ListingRouteError` as its body; another error with a
 * 4xx status (the session check, the body checks) with `INVALID_REQUEST` and its message (a moved
 * user's write with `USER_MOVED`); anything
 * else as a 500 with a fixed message and no code. A 5xx is logged once, redacted (`safeError`),
 * with the user id; a 4xx is not logged (the user already has its message).
 */
export function listingRouteError(event: ListingRouteEvent, userId: string | null, error: unknown): NextResponse {
  let status = 500;
  let body: ListingErrorBody | { error: string } = { error: "Something went wrong. Please try again." };
  if (error instanceof ListingRouteError) {
    status = error.status;
    body = { error: error.message, code: error.code, ...(error.evidence ? { evidence: error.evidence } : {}) };
  } else if (typeof error === "object" && error !== null && "status" in error) {
    const candidate = Number((error as { status: unknown }).status);
    if (Number.isInteger(candidate) && candidate >= 400 && candidate <= 499 && error instanceof Error) {
      status = candidate;
      body = { error: error.message, code: error instanceof UserMoved ? "USER_MOVED" : "INVALID_REQUEST" };
    } else if (Number.isInteger(candidate) && candidate >= 500 && candidate <= 599) {
      status = candidate;
    }
  }
  if (status >= 500) log.error(event, { userId, error: safeError(error) });
  return NextResponse.json(body, { status, headers: { "Cache-Control": PRIVATE_NO_STORE } });
}

/** The most a listing route reads of a request body. */
export const LISTING_BODY_MAX_BYTES = 4_096;

/**
 * A listing route's JSON body: `application/json`, at most `LISTING_BODY_MAX_BYTES` (refused unread
 * when the length says more), valid UTF-8 and JSON, and of the route's schema; otherwise 4xx with
 * `INVALID_REQUEST` (or the size and content-type statuses).
 */
export async function readListingBody<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  requireJsonContentType(request);
  const text = await readTextBody(request, LISTING_BODY_MAX_BYTES);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ListingRouteError("Request body must be valid JSON", 400, "INVALID_REQUEST");
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new ListingRouteError("Invalid request body", 400, "INVALID_REQUEST");
  return parsed.data;
}
