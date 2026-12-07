import { z } from "zod";
import { noStoreJson } from "@/lib/api/response";
import { checkListing, requestProviders } from "@/lib/listings/choose";
import { listingRouteError, readListingBody } from "@/lib/listings/errors";
import type { CheckListingRequest } from "@/lib/listings/types";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";
import { refuseMovedWrite } from "@/lib/security/move-lock";

/**
 * Seconds the platform lets this function run (docs/DEPLOYMENT.md "Function durations"): the
 * listing's fetch starts within the listing budget (`LISTING_REQUEST_BUDGET_MS`) less its reserve;
 * then that request and the FX request its check may make, the FX rates' store
 * (`REQUEST_TRANSACTION_OPTIONS`), and one choice transaction
 * (`LISTING_CHOICE_TRANSACTION_LIMITS`) storing the fetched closes.
 */
export const maxDuration = 195;

const bodySchema: z.ZodType<CheckListingRequest> = z.object({ instrumentToken: z.string().max(64), symbol: z.string().max(64) }).strict();

/**
 * POST /api/listings/check: fetches one listing for one of the user's instruments and answers the
 * user's own evidence (`CheckListingResponse`). Stores the fetched closes (shared reference data)
 * when the chart stated a currency; writes no choice and no link.
 */
export async function POST(request: Request) {
  let userId: string | null = null;
  try {
    const vault = await requireApiVault();
    refuseMovedWrite(vault);
    userId = vault.userId;
    const body = await readListingBody(request, bodySchema);
    return noStoreJson(await checkListing({ prisma, providers: requestProviders() }, vault, body));
  } catch (error) {
    return listingRouteError("listings.check_failed", userId, error);
  }
}
