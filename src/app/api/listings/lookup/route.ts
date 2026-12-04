import { z } from "zod";
import { noStoreJson } from "@/lib/api/response";
import { requestProviders } from "@/lib/listings/choose";
import { listingRouteError, readListingBody } from "@/lib/listings/errors";
import { lookupListings } from "@/lib/listings/lookup";
import type { LookupListingsRequest } from "@/lib/listings/types";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";

/**
 * Seconds the platform lets this function run (docs/DEPLOYMENT.md "Function durations"): the
 * listing budget (`LISTING_REQUEST_BUDGET_MS`) with its reserve and one provider unit's overrun.
 * Lookup writes nothing but the fetch audit.
 */
export const maxDuration = 90;

const bodySchema: z.ZodType<LookupListingsRequest> = z.object({ instrumentToken: z.string().max(64), query: z.string().max(200) }).strict();

/**
 * POST /api/listings/lookup: candidate listings for one of the user's instruments from a ticker or
 * an ISIN the user typed, each with the user's own evidence (`LookupListingsResponse`). The query
 * is never logged.
 */
export async function POST(request: Request) {
  let userId: string | null = null;
  try {
    const vault = await requireApiVault();
    userId = vault.userId;
    const body = await readListingBody(request, bodySchema);
    return noStoreJson(await lookupListings({ prisma, providers: requestProviders() }, vault, body));
  } catch (error) {
    return listingRouteError("listings.lookup_failed", userId, error);
  }
}
