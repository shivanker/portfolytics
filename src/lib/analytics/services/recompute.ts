/**
 * The "Update now" request (TECH_PLAN 7.4), run inline: a whole-user rebuild in the request,
 * then the resulting valuation state. The manual button forces the rebuild; the automatic
 * update a page starts when it opens on an out-of-date valuation does not (`force: false`), so
 * a snapshot another tab or request already made current answers SKIPPED_UNCHANGED after one
 * fingerprint read. A build already running for the user (in
 * another request or a script) answers BUSY instead of starting a second one; the client then
 * follows `GET /api/analytics/status` until that build finishes. A failed build has already
 * marked its run FAILED and the error propagates to the route, which answers 500 without
 * details.
 */
import type { PrismaClient } from "@prisma/client";
import type { TrustSummary } from "@/lib/analytics/types";
import { rebuildValuation, type RebuildStatus } from "@/lib/valuation/persist";
import type { VaultContext } from "@/lib/vault/context";

export type RecomputeResult = {
  result: { status: RebuildStatus; runId?: string };
  valuation: TrustSummary["valuation"];
};

export async function recomputeValuation(
  deps: { prisma: PrismaClient; getValuationStatus: (vault: VaultContext) => Promise<TrustSummary["valuation"]>; demo?: boolean },
  vault: VaultContext,
  opts: { force?: boolean; now?: Date } = {}
): Promise<RecomputeResult> {
  // Demo fixtures are not built from a ledger; there is nothing to rebuild.
  if (deps.demo) return { result: { status: "SKIPPED_UNCHANGED" }, valuation: await deps.getValuationStatus(vault) };
  const built = await rebuildValuation(deps.prisma, vault, { force: opts.force ?? true, now: opts.now ?? new Date() });
  const result = built.runId ? { status: built.status, runId: built.runId } : { status: built.status };
  return { result, valuation: await deps.getValuationStatus(vault) };
}
