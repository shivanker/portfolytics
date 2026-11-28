import { jsonError, noStoreJson } from "@/lib/api/response";
import { getValuationStatus } from "@/lib/analytics/services";
import { recomputeValuation } from "@/lib/analytics/services/recompute";
import { env } from "@/lib/env";
import { log, safeError } from "@/lib/log";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";

/**
 * Seconds the platform lets this function run (docs/DEPLOYMENT.md "Function durations"): a
 * forced valuation rebuild (about 7.5 s measured for 18,000 transactions over ten years) with a
 * wide margin for a slower platform CPU.
 */
export const maxDuration = 120;

/**
 * Rebuilds the session user's valuation inline (forced) and answers 200 with
 * `{ result: { status: "BUILT" | "SKIPPED_UNCHANGED" | "BUSY", runId? }, valuation }`, where
 * `valuation` is the same object `GET /api/analytics/status` returns. A failed build answers
 * 500 without details.
 */
export async function POST() {
  const started = Date.now();
  let userId: string | null = null;
  try {
    const vault = await requireApiVault();
    userId = vault.userId;
    const answer = await recomputeValuation({ prisma, getValuationStatus, demo: env.ANALYTICS_DEMO_DATA }, vault);
    log.event("valuation.recompute", { userId, status: answer.result.status, runId: answer.result.runId ?? null, durationMs: Date.now() - started });
    return noStoreJson(answer);
  } catch (error) {
    if (userId) log.error("valuation.recompute_failed", { userId, error: safeError(error), durationMs: Date.now() - started });
    return jsonError(error);
  }
}
