import { loadListingSummary } from "@/lib/listings/review";
import { listingRouteError, ListingRouteError } from "@/lib/listings/errors";
import { noStoreJson } from "@/lib/api/response";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";

/**
 * Seconds the platform lets this function run (docs/DEPLOYMENT.md "Function durations"): one read
 * of the user's ledger and the shared listings it names (a 20 s allowance), no provider request.
 */
export const maxDuration = 30;

const BATCH_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * GET /api/listings/summary[?batch=<batch id>]: how many of the user's held instruments are priced
 * from market listings and how many want a look (`ListingSummary`), over the whole ledger or the
 * instruments of one committed batch of the user's (else 404). Counts only; read-only.
 */
export async function GET(request: Request) {
  let userId: string | null = null;
  try {
    const vault = await requireApiVault();
    userId = vault.userId;
    const batch = new URL(request.url).searchParams.get("batch");
    if (batch !== null && !BATCH_ID.test(batch)) throw new ListingRouteError("Import not found", 404, "INVALID_REQUEST");
    return noStoreJson(await loadListingSummary(prisma, vault, batch !== null ? { batchId: batch } : undefined));
  } catch (error) {
    return listingRouteError("listings.summary_failed", userId, error);
  }
}
