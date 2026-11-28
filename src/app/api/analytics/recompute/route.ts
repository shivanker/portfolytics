import { jsonError, noStoreJson } from "@/lib/api/response";
import { getValuationStatus } from "@/lib/analytics/services";
import { recomputeValuation } from "@/lib/analytics/services/recompute";
import { env } from "@/lib/env";
import { prisma } from "@/lib/prisma";
import { requireApiUser } from "@/lib/security/auth";

/**
 * Rebuilds the session user's valuation inline (forced) and answers 200 with
 * `{ result: { status: "BUILT" | "SKIPPED_UNCHANGED" | "BUSY", runId? }, valuation }`, where
 * `valuation` is the same object `GET /api/analytics/status` returns. A failed build answers
 * 500 without details.
 */
export async function POST() {
  try {
    const user = await requireApiUser();
    return noStoreJson(await recomputeValuation({ prisma, getValuationStatus, demo: env.ANALYTICS_DEMO_DATA }, user.id));
  } catch (error) {
    return jsonError(error);
  }
}
