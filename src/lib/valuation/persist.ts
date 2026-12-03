/**
 * Builds and stores one user's valuation snapshot (docs/ARCHITECTURE.md "Valuation Snapshot").
 *
 * 1. Fingerprint the inputs; return SKIPPED_UNCHANGED when the stored build has the same
 *    fingerprint (unless `force`).
 * 2. Take the user's build lease. One build per user runs at a time; a second answers BUSY. A
 *    lease older than 15 minutes is treated as abandoned (a request that timed out or a
 *    process that died) and taken over.
 * 3. Read the fingerprint again and every input (the user's ledger through the ledger loader,
 *    shared reference data) from one state of the database (`readLedgerSnapshot`), so the
 *    fingerprint the build stores describes exactly the rows it computed from: rows committed
 *    and rolled back again while it ran cannot be in its figures under a fingerprint that
 *    matches. The fingerprint's read also gives the settings (base currency, time zone) the
 *    build computes under and stores as its metadata. Then compute with the pure engine and
 *    encode the three blobs outside any transaction.
 * 4. Store the build and release the lease in one statement. Readers see either the old build
 *    or the new one, never a mixture.
 *
 * On failure the lease is released, the failure time recorded, the previous build stays in
 * place, and the error is rethrown. `now` only sets the valuation date (today in the user's
 * zone); the lease is judged by the real clock.
 */
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { LocalDate } from "@/lib/analytics/types";
import { toDbDate } from "@/lib/analytics/dates";
import { readLedgerSnapshot } from "@/lib/ledger/loader";
import { log, safeError } from "@/lib/log";
import { computeValuation } from "@/lib/valuation/engine";
import { readValuationFingerprint } from "@/lib/valuation/fingerprint";
import { loadValuationInputs } from "@/lib/valuation/inputs";
import { encodeValuationSnapshot, transferSummaryOf } from "@/lib/valuation/snapshot";
import { claimBuildLease, readSnapshotState, releaseFailedBuild, storeBuild, type SnapshotMeta } from "@/lib/valuation/snapshot-store";
import { VALUATION_ENGINE_VERSION } from "@/lib/valuation/version";
import type { VaultContext } from "@/lib/vault/context";
import { fingerprintIndex } from "@/lib/vault/indexes";

export type RebuildStatus = "SKIPPED_UNCHANGED" | "BUILT" | "BUSY";
/** `runId` is the stored build's id (the "run" of the route and DTO contracts). */
export type RebuildResult = { status: RebuildStatus; runId?: string };

/**
 * Test seams: `afterFingerprint` runs inside the build's snapshot read once its fingerprint is
 * read, before the inputs are; `beforeStore` after the build is computed and encoded, while it
 * holds the lease.
 */
export type RebuildHooks = { afterFingerprint?: () => Promise<void> | void; beforeStore?: (buildId: string) => Promise<void> | void };

function dbDate(date: LocalDate | null) {
  return date ? toDbDate(date) : null;
}

export async function rebuildValuation(
  prisma: PrismaClient,
  vault: VaultContext,
  opts?: { force?: boolean; now?: Date; hooks?: RebuildHooks }
): Promise<RebuildResult> {
  const userId = vault.userId;
  if (!opts?.force) {
    const current = await readValuationFingerprint(prisma, userId, { now: opts?.now });
    const { snapshot } = await readSnapshotState(prisma, vault);
    // Stored keyed (docs/ARCHITECTURE.md "Valuation Snapshot"); compared in the same form.
    if (snapshot && snapshot.inputsHash === fingerprintIndex(vault, current.hash)) return { status: "SKIPPED_UNCHANGED", runId: snapshot.id };
  }

  const buildId = randomUUID();
  const started = new Date();
  if (!(await claimBuildLease(prisma, userId, buildId, started))) return { status: "BUSY" };

  try {
    // The fingerprint and every input from one state of the database. The settings come from
    // the fingerprint's own read: the engine computes under them and the build stores them as
    // its metadata, so the three never name different settings.
    const { fingerprint, inputs } = await readLedgerSnapshot(prisma, async (db) => {
      const fingerprint = await readValuationFingerprint(db, userId, { now: opts?.now });
      await opts?.hooks?.afterFingerprint?.();
      const inputs = await loadValuationInputs(db, vault, { valuationDate: fingerprint.valuationDate, settings: fingerprint.settings });
      return { fingerprint, inputs };
    });
    const { baseCurrency, timeZone } = fingerprint.settings;
    // Read in the same snapshot, the decisions the build applied are those its fingerprint names.
    const builtHash = fingerprintIndex(vault, fingerprint.hash);
    const computeStarted = Date.now();
    const result = computeValuation(inputs);
    const computeMs = Date.now() - computeStarted;
    const blobs = encodeValuationSnapshot(result, transferSummaryOf(inputs.transferReview, result));
    await opts?.hooks?.beforeStore?.(buildId);
    const stored = await storeBuild(prisma, vault, {
      buildId,
      engineVersion: VALUATION_ENGINE_VERSION,
      inputsHash: builtHash,
      baseCurrency,
      timeZone,
      fromDate: dbDate(result.fromDate),
      toDate: toDbDate(result.toDate),
      latestPriceDate: dbDate(result.latestPriceDate),
      buildStartedAt: started,
      builtAt: new Date(),
      durationMs: Date.now() - started.getTime(),
      computeMs,
      blobs
    });
    if (!stored) throw new Error("The valuation build lost its lease before it was stored");
    return { status: "BUILT", runId: buildId };
  } catch (error) {
    try {
      await releaseFailedBuild(prisma, userId, buildId);
    } catch (cleanupError) {
      log.error("valuation.lease_release_failed", { userId, cleanupError: safeError(cleanupError) });
    }
    throw error;
  }
}

/** What readers and the trust strip need to know about a user's valuation. */
export type ValuationState = {
  /** The stored build, or null when the user has none yet. */
  snapshot: SnapshotMeta | null;
  /** The SHA-256 fingerprint of the current inputs (the stored build keeps only its keyed form). */
  currentHash: string;
  /** The stored build was made from the current inputs. */
  isCurrent: boolean;
  /** A build holds the user's lease. */
  running: boolean;
  /** A build failed after the stored one was made. */
  lastFailedAt: Date | null;
};

export async function getValuationState(prisma: PrismaClient, vault: VaultContext, opts?: { now?: Date }): Promise<ValuationState> {
  const userId = vault.userId;
  const [state, fingerprint] = await Promise.all([readSnapshotState(prisma, vault), readValuationFingerprint(prisma, userId, { now: opts?.now })]);
  const currentHash = fingerprint.hash;
  return {
    snapshot: state.snapshot,
    currentHash,
    isCurrent: Boolean(state.snapshot && state.snapshot.inputsHash === fingerprintIndex(vault, currentHash)),
    running: state.building,
    lastFailedAt: state.lastFailedAt
  };
}
