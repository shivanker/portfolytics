import { jsonError, noStoreJson } from "@/lib/api/response";
import { queueValuationRecompute } from "@/lib/analytics/services/recompute";
import { requireApiUser } from "@/lib/security/auth";

/** Enqueues `valuation-<userId>-manual-<minute>` through a bounded queue client; 202 with the job id. */
export async function POST() {
  try {
    const user = await requireApiUser();
    const jobId = await queueValuationRecompute(user.id);
    return noStoreJson({ jobId }, { status: 202 });
  } catch (error) {
    return jsonError(error);
  }
}
