import { z } from "zod";
import { jsonError, noStoreJson } from "@/lib/api/response";
import { readTextBody, requireJsonContentType } from "@/lib/api/request-body";
import { getValuationStatus } from "@/lib/analytics/services";
import { recomputeValuation } from "@/lib/analytics/services/recompute";
import { env } from "@/lib/env";
import { log, safeError } from "@/lib/log";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";
import { refuseMovedWrite } from "@/lib/security/move-lock";

/**
 * Seconds the platform lets this function run (docs/DEPLOYMENT.md "Function durations"): a
 * forced valuation rebuild (about 7.5 s measured for 18,000 transactions over ten years) with a
 * wide margin for a slower platform CPU.
 */
export const maxDuration = 120;

const MAX_BODY_BYTES = 256;

/** The optional body: `{ "force": false }` asks for a rebuild only when the inputs changed. */
const bodySchema = z.object({ force: z.boolean().optional() }).strict();

function badRequest(message: string) {
  return Object.assign(new Error(message), { status: 400 });
}

/**
 * Whether to force the rebuild. No body (the manual "Update now") forces it, as before; a JSON
 * body may say `{ "force": false }` (the automatic update a page starts when it opens). Any other
 * body is refused with 400 (415 for a body that is not JSON) before anything is built.
 */
async function readForce(request: Request): Promise<boolean> {
  if (!request.body || request.headers.get("content-length") === "0") return true;
  requireJsonContentType(request);
  const text = await readTextBody(request, MAX_BODY_BYTES);
  if (text === "") return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw badRequest("Request body must be valid JSON");
  }
  const result = bodySchema.safeParse(parsed);
  if (!result.success) throw badRequest("The request body may only say whether to force the rebuild");
  return result.data.force ?? true;
}

/** A refusal of the request itself (a bad body, no session): not a failed build. */
function isRequestRefusal(error: unknown): boolean {
  const status = typeof error === "object" && error !== null ? Number((error as { status?: unknown }).status) : NaN;
  return Number.isInteger(status) && status >= 400 && status < 500;
}

/**
 * Rebuilds the session user's valuation inline and answers 200 with
 * `{ result: { status: "BUILT" | "SKIPPED_UNCHANGED" | "BUSY", runId? }, valuation }`, where
 * `valuation` is the same object `GET /api/analytics/status` returns. Forced unless the body is
 * `{ "force": false }`. A failed build answers 500 without details.
 */
export async function POST(request: Request) {
  const started = Date.now();
  let userId: string | null = null;
  try {
    const vault = await requireApiVault();
    refuseMovedWrite(vault);
    userId = vault.userId;
    const force = await readForce(request);
    const answer = await recomputeValuation({ prisma, getValuationStatus, demo: env.ANALYTICS_DEMO_DATA }, vault, { force });
    log.event("valuation.recompute", { userId, status: answer.result.status, forced: force, runId: answer.result.runId ?? null, durationMs: Date.now() - started });
    return noStoreJson(answer);
  } catch (error) {
    if (userId && !isRequestRefusal(error)) log.error("valuation.recompute_failed", { userId, error: safeError(error), durationMs: Date.now() - started });
    return jsonError(error);
  }
}
