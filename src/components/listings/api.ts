/**
 * The browser side of the listing routes (docs/PLAN.md WP28 "Routes"): one JSON request, its
 * answer, or a failure said in words. Nothing here logs, stores, or puts a query in a URL; the
 * bodies travel only in the request.
 */
import type { ListingErrorBody, ListingErrorCode, ListingEvidence } from "@/lib/listings/types";

export type ListingFailure = {
  ok: false;
  /** HTTP status, or 0 when the request never reached the server. */
  status: number;
  code: ListingErrorCode | null;
  /** A user-safe sentence: the route's own message when it gave one. */
  message: string;
  evidence?: ListingEvidence;
};
export type ListingResult<T> = { ok: true; data: T } | ListingFailure;

/** What to say when a route gave no message of its own. */
export function fallbackMessage(status: number): string {
  if (status === 0) return "Couldn’t reach Portfolytics. Check your connection and try again.";
  if (status === 401 || status === 403) return "Your session has ended. Sign in again to continue.";
  if (status === 404) return "This instrument is no longer in your ledger. Reload the page.";
  if (status === 409) return "This instrument changed while you were looking at it.";
  if (status === 429 || status === 503) return "The price provider is busy. Try again in a minute.";
  if (status === 504) return "That took too long to finish. Try again in a minute.";
  if (status >= 500) return "Something went wrong on our side. Try again in a minute.";
  return "That request could not be completed. Try again.";
}

function isErrorBody(value: unknown): value is Partial<ListingErrorBody> {
  return typeof value === "object" && value !== null;
}

/** Sends one request to a listing route and reads its JSON answer or its `ListingErrorBody`. */
export async function listingRequest<T>(url: string, method: "GET" | "POST" | "PUT" | "DELETE", body?: unknown): Promise<ListingResult<T>> {
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      cache: "no-store",
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  } catch {
    return { ok: false, status: 0, code: null, message: fallbackMessage(0) };
  }
  let json: unknown = null;
  try {
    json = await response.json();
  } catch {
    json = null;
  }
  if (response.ok) {
    if (json === null) return { ok: false, status: response.status, code: null, message: fallbackMessage(500) };
    return { ok: true, data: json as T };
  }
  const error = isErrorBody(json) ? json : {};
  const message = typeof error.error === "string" && error.error.trim() !== "" ? error.error : fallbackMessage(response.status);
  return {
    ok: false,
    status: response.status,
    code: typeof error.code === "string" ? (error.code as ListingErrorCode) : null,
    message,
    evidence: error.evidence
  };
}

/** A stale save: another tab or window changed the choice, or the listing's currency moved. */
export function isConflict(failure: ListingFailure): boolean {
  return failure.status === 409 || failure.code === "REVISION_CONFLICT" || failure.code === "LISTING_CURRENCY_CHANGED";
}
