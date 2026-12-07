import { noStoreJson } from "@/lib/api/response";
import { importRouteError } from "@/lib/import/route-errors";
import { importBatchOutcome } from "@/lib/import/batch-outcome";
import { readBoundedBody } from "@/lib/import/upload";
import { commitImportBatch } from "@/lib/ledger/ingestion";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";
import { refuseMovedWrite } from "@/lib/security/move-lock";
import { rebuildAfterLedgerChange } from "@/lib/valuation/jobs";
import { transfersToReviewAfter } from "@/lib/valuation/snapshot-store";

/**
 * Seconds the platform lets this function run (docs/DEPLOYMENT.md "Function durations"): the
 * Hobby plan's maximum. Before the answer: up to four serializable commit attempts of at most 35 s
 * each (`LEDGER_TRANSACTION_LIMITS`), the read that counts pending instruments (no provider
 * request), and the valuation rebuild: 220 s.
 */
export const maxDuration = 300;

/**
 * Commits a staged import, then counts the user's instruments still without a market listing
 * (no provider request: the commit answers without waiting for providers, WP32 phase 1) and
 * rebuilds the valuation. `afterCommit.marketData` is `{ status: "ON_NEXT_VISIT" |
 * "NOTHING_TO_DO" | "DISABLED", instrumentsPending }` or `{ status: "FAILED" }`: with instruments
 * pending the import form drives `POST /api/market-data/prepare` while the user stays, and the next
 * page the user opens prepares them if not (WP30). The commit stands whatever happens after it;
 * `afterCommit` reports the follow-up's statuses and counts. The answer is the
 * batch's bounded outcome (`importBatchOutcome`: counts and evidence outcomes, never its rows or
 * statement summary), so a large commit cannot exceed the platform's response limit.
 *
 * Optional JSON body `{ "acceptSelfCheckFailure": true }`: the user has seen which of the
 * statement's own figures its rows do not reproduce and commits anyway. Without it, a statement
 * that fails its self-check is refused with 409 and `code: "SELF_CHECK_FAILED"`.
 */
async function commitOptions(request: Request): Promise<{ acceptSelfCheckFailure: boolean }> {
  if (!request.body) return { acceptSelfCheckFailure: false };
  const body = await readBoundedBody(request, 1024);
  if (body.byteLength === 0) return { acceptSelfCheckFailure: false };
  try {
    const parsed = JSON.parse(new TextDecoder().decode(body)) as { acceptSelfCheckFailure?: unknown } | null;
    return { acceptSelfCheckFailure: parsed?.acceptSelfCheckFailure === true };
  } catch {
    throw Object.assign(new Error("The commit request is not valid JSON"), { status: 400 });
  }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "SELF_CHECK_FAILED" ? "SELF_CHECK_FAILED" : undefined;
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  let userId: string | null = null;
  try {
    const vault = await requireApiVault();
    refuseMovedWrite(vault);
    userId = vault.userId;
    const { id } = await params;
    const options = await commitOptions(request);
    const batch = await commitImportBatch(prisma, vault, id, options);
    const afterCommit = await rebuildAfterLedgerChange(prisma, vault, { backfill: false, countPending: true });
    // Present only when there are possible transfers to review (the import form's notice), as
    // counted by the build this commit's rebuild made; with that build's id.
    const toReview = await transfersToReviewAfter(prisma, vault, afterCommit.valuation);
    return noStoreJson({ ...importBatchOutcome(batch), afterCommit, ...(toReview?.count ? { transfersToReview: toReview.count, transfersToReviewRunId: toReview.runId } : {}) });
  } catch (error) {
    const code = errorCode(error);
    if (code) return noStoreJson({ error: (error as Error).message, code }, { status: 409 });
    return importRouteError("imports.commit_failed", userId, error);
  }
}
