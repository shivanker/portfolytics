import { z } from "zod";
import { jsonError, noStoreJson } from "@/lib/api/response";
import { readTextBody, requireJsonContentType } from "@/lib/api/request-body";
import { MAX_TRANSFER_DECISIONS_PER_REQUEST, recordTransferDecisions } from "@/lib/ledger/transfer-links";
import { log, safeError } from "@/lib/log";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";
import { refuseMovedWrite } from "@/lib/security/move-lock";
import { rebuildAfterLedgerChange } from "@/lib/valuation/jobs";
import { transfersToReviewAfter } from "@/lib/valuation/snapshot-store";

/**
 * Seconds the platform lets this function run (docs/DEPLOYMENT.md "Function durations"): one
 * transaction (`TRANSFER_TRANSACTION_LIMITS`, at most 35 s), then the valuation rebuild.
 */
export const maxDuration = 120;

/** Up to 100 pairs in each of two lists and 100 ids, with room to spare; anything larger is refused unread. */
const MAX_BODY_BYTES = 64 * 1024;

const zId = z.string().min(1).max(64);
const zPair = z.object({ outTransactionId: zId, inTransactionId: zId }).strict();
const bodySchema = z
  .object({
    approve: z.array(zPair).max(MAX_TRANSFER_DECISIONS_PER_REQUEST).default([]),
    dismiss: z.array(zPair).max(MAX_TRANSFER_DECISIONS_PER_REQUEST).default([]),
    unlink: z.array(zId).max(MAX_TRANSFER_DECISIONS_PER_REQUEST).default([])
  })
  .strict();

function statusError(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

/**
 * POST /api/transfers: records the user's decisions about transfers between their own accounts
 * (docs/ARCHITECTURE.md "Transfers Between The User's Own Accounts"): `approve` links withdrawal
 * and deposit pairs, `dismiss` marks pairs as not a transfer, and `unlink` deletes recorded links
 * by id. All are recorded in one transaction, all or none, and one valuation rebuild follows.
 * Only row ids come from the body; each row is read back for this user and checked. The answer
 * is counts only: what was recorded, the rebuild's status, and how many pairs are left to review
 * with the id of the build that counted them (both null unless that build includes the change).
 */
export async function POST(request: Request) {
  let userId: string | null = null;
  try {
    const vault = await requireApiVault();
    refuseMovedWrite(vault);
    userId = vault.userId;
    requireJsonContentType(request);
    const text = await readTextBody(request, MAX_BODY_BYTES);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw statusError("Request body must be valid JSON", 400);
    }
    const parsed = bodySchema.safeParse(json);
    if (!parsed.success) {
      throw statusError(`Body must be { "approve"?: [{ "outTransactionId", "inTransactionId" }], "dismiss"?: [...], "unlink"?: [id] }, at most ${MAX_TRANSFER_DECISIONS_PER_REQUEST} of each`, 400);
    }
    const { approve, dismiss, unlink } = parsed.data;
    if (approve.length + dismiss.length + unlink.length === 0) throw statusError("Nothing to record", 400);

    const outcome = await recordTransferDecisions(prisma, vault, { approve, dismiss, unlink });
    const afterChange = await rebuildAfterLedgerChange(prisma, vault, { backfill: false });
    // The count to review comes with the build that counted it, and only from a build that
    // includes these decisions (null after a busy or failed rebuild).
    const toReview = await transfersToReviewAfter(prisma, vault, afterChange.valuation);
    return noStoreJson({ ...outcome, afterChange, transfersToReview: toReview?.count ?? null, transfersToReviewRunId: toReview?.runId ?? null });
  } catch (error) {
    const response = jsonError(error, "Could not record the transfers. Please try again.");
    if (response.status >= 500) log.error("transfers.record_failed", { userId, error: safeError(error) });
    return response;
  }
}
