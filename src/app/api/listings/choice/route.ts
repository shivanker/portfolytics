import { z } from "zod";
import { noStoreJson } from "@/lib/api/response";
import { chooseListing, clearListingChoice, requestProviders } from "@/lib/listings/choose";
import { listingRouteError, readListingBody } from "@/lib/listings/errors";
import type { ChooseListingRequest, ClearListingChoiceRequest } from "@/lib/listings/types";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";
import { refuseMovedWrite } from "@/lib/security/move-lock";

/**
 * Seconds the platform lets this function run (docs/DEPLOYMENT.md "Function durations"): as the
 * check route's (the fetch starts within the listing budget less its reserve; then that request,
 * the FX request, the FX rates' store, and one choice transaction). A DELETE writes only the
 * user's row and needs far less; both methods share the file's duration.
 */
export const maxDuration = 195;

const token = z.string().max(64);
// The column is a 32-bit integer: a larger number names no stored revision and is refused here, not by the database.
const revision = z.number().int().positive().max(2_147_483_647);
const origin = z.enum(["CONFIRMED", "CANDIDATE", "LOOKUP", "SUGGESTION"]);

const putSchema: z.ZodType<ChooseListingRequest> = z.union([
  z
    .object({ instrumentToken: token, kind: z.literal("LISTING"), symbol: z.string().max(64), origin, expectedRevision: revision.nullable(), acknowledgeMismatch: z.boolean().optional() })
    .strict(),
  z.object({ instrumentToken: token, kind: z.literal("NO_MARKET_DATA"), expectedRevision: revision.nullable() }).strict()
]);
const deleteSchema: z.ZodType<ClearListingChoiceRequest> = z.object({ instrumentToken: token, expectedRevision: revision }).strict();

/**
 * PUT /api/listings/choice: records the user's own choice of how one of their instruments is
 * priced (a listing, or no market price), over the revision the client read; answers the row again
 * and whether the stored valuation is now stale (`ChooseListingResponse`). The shared market link
 * is never written. The valuation is not rebuilt: the page offers Update now.
 */
export async function PUT(request: Request) {
  let userId: string | null = null;
  try {
    const vault = await requireApiVault();
    refuseMovedWrite(vault);
    userId = vault.userId;
    const body = await readListingBody(request, putSchema);
    return noStoreJson(await chooseListing({ prisma, providers: body.kind === "LISTING" ? requestProviders() : null }, vault, body));
  } catch (error) {
    return listingRouteError("listings.choose_failed", userId, error);
  }
}

/** DELETE /api/listings/choice: clears the user's choice (over the revision read), so the shared link prices the instrument again. */
export async function DELETE(request: Request) {
  let userId: string | null = null;
  try {
    const vault = await requireApiVault();
    refuseMovedWrite(vault);
    userId = vault.userId;
    const body = await readListingBody(request, deleteSchema);
    return noStoreJson(await clearListingChoice({ prisma, providers: null }, vault, body));
  } catch (error) {
    return listingRouteError("listings.clear_failed", userId, error);
  }
}
