/**
 * How the import routes (preview, commit, rollback, discard, and deleting an upload) answer a
 * failure: the usual bounded JSON error, and for a 5xx outcome one log line with the user id and
 * the redacted error (`safeError`: class, code, stack location; never its message), so a failing
 * import leaves a trace for the operator without anything from the file (review 2, finding 11).
 * A 4xx is the user's to fix and its message is already in the response; nothing is logged.
 */
import type { NextResponse } from "next/server";
import { jsonError } from "@/lib/api/response";
import { log, safeError } from "@/lib/log";

export type ImportRouteEvent = "imports.preview_failed" | "imports.commit_failed" | "imports.rollback_failed" | "imports.discard_failed" | "imports.upload_delete_failed";

export function importRouteError(event: ImportRouteEvent, userId: string | null, error: unknown): NextResponse {
  const response = jsonError(error);
  if (response.status >= 500) log.error(event, { userId, error: safeError(error) });
  return response;
}
