/**
 * The request's view of one user's valuation cache. The row itself (its sealed columns, the
 * keyed fingerprint, and the build lease) is read and written only by the vault repository
 * `src/lib/vault/repos/valuation-snapshots.ts`, re-exported here for valuation callers.
 *
 * Readers get a `ValuationSnapshotView`, which opens and decodes each blob (and each position
 * series) on first use and keeps it for the life of the view, which is one request.
 */
import type { PrismaClient, Prisma } from "@prisma/client";
import {
  decodeAccountDays,
  decodeSummary,
  PositionDaysBlob,
  type AccountSeries,
  type EncodedSnapshot,
  type LiveFxUse,
  type LiveQuoteUse,
  type SnapshotTransfer,
  type SnapshotTransferSummary
} from "@/lib/valuation/snapshot";
import { log, safeError } from "@/lib/log";
import type { VaultContext } from "@/lib/vault/context";
import { openBlob, readPositionBlob, readSealedBlobs, readSummaryBlob, type BlobColumn, type SealedBlobs } from "@/lib/vault/repos/valuation-snapshots";

export {
  claimBuildLease,
  readSnapshotState,
  releaseFailedBuild,
  STALE_BUILD_AFTER_MS,
  storeBuild,
  type SnapshotMeta,
  type SnapshotState,
  type SnapshotWrite
} from "@/lib/vault/repos/valuation-snapshots";

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * The opened blobs of one build (exactly what `encodeValuationSnapshot` produced), or null when
 * that build is no longer the stored one. A blob that was changed, or moved from another build,
 * column, or user, fails to open.
 */
export async function readSnapshotBlobs(db: Db, vault: VaultContext, buildId: string): Promise<EncodedSnapshot | null> {
  const sealed = await readSealedBlobs(db, vault, buildId);
  if (!sealed) return null;
  return {
    summary: openBlob(vault, buildId, "summary", sealed.summary),
    accountDays: openBlob(vault, buildId, "accountDays", sealed.accountDays),
    positionDays: openBlob(vault, buildId, "positionDays", sealed.positionDays)
  };
}

/**
 * Lazily opened and decoded snapshot content for one request. It holds the request's vault
 * context to open each blob on first use; it lives no longer than the request (it is created
 * per request and memoised only by React's request-scoped `cache`).
 */
export class ValuationSnapshotView {
  private summaryValue: ReturnType<typeof decodeSummary> | null = null;
  private accountsValue: Map<string, AccountSeries> | null = null;
  private positionsValue: PositionDaysBlob | null = null;

  constructor(
    readonly buildId: string,
    private readonly vault: VaultContext,
    private readonly sealed: SealedBlobs
  ) {}

  private open(name: BlobColumn): Buffer {
    return openBlob(this.vault, this.buildId, name, this.sealed[name]);
  }

  summary(): ReturnType<typeof decodeSummary> {
    if (!this.summaryValue) this.summaryValue = decodeSummary(this.open("summary"));
    return this.summaryValue;
  }

  /** The live quotes the build used on its valuation date (summary format 4); empty when none. */
  liveQuotes(): LiveQuoteUse[] {
    return this.summary().liveQuotes;
  }

  /** The live rates the build used on its valuation date (summary format 4); empty when none. */
  liveFx(): LiveFxUse[] {
    return this.summary().liveFx;
  }

  accounts(): Map<string, AccountSeries> {
    if (!this.accountsValue) this.accountsValue = decodeAccountDays(this.open("accountDays"));
    return this.accountsValue;
  }

  positions(): PositionDaysBlob {
    if (!this.positionsValue) this.positionsValue = new PositionDaysBlob(this.open("positionDays"));
    return this.positionsValue;
  }
}

/** Opens one stored build; throws when a newer build replaced it meanwhile. */
export async function openSnapshot(db: Db, vault: VaultContext, buildId: string): Promise<ValuationSnapshotView> {
  const sealed = await readSealedBlobs(db, vault, buildId);
  if (!sealed) throw Object.assign(new Error("The valuation was rebuilt during this request; reload the page."), { status: 409 });
  return new ValuationSnapshotView(buildId, vault, sealed);
}

/** Whether the user's stored build values the instrument anywhere (opens and reads the position index only). */
export async function snapshotHasInstrument(db: Db, vault: VaultContext, instrumentId: string): Promise<boolean> {
  const stored = await readPositionBlob(db, vault);
  if (!stored) return false;
  return new PositionDaysBlob(openBlob(vault, stored.buildId, "positionDays", stored.sealed)).index.some((entry) => entry.instrumentId === instrumentId);
}

/**
 * One link as the stored build applied it: its two accounts, the days the legs were applied on,
 * the money's settled currency and amount (positive, rounded as the snapshot stores money;
 * absent in builds older than engine version 7), and the exact digest of both legs as the ledger
 * held them (`legs`, `transferLegsDigest`; absent in builds older than engine version 10). Only
 * the digest says which rows the figures apply the link to.
 */
export type AppliedTransfer = Pick<SnapshotTransfer, "outAccountId" | "inAccountId" | "outDate" | "inDate" | "currency" | "amount" | "legs">;

/** What the stored build says about transfers: its id, the links it applied (by id, as applied), and its transfer summary. */
export type StoredTransfers = { buildId: string; applied: ReadonlyMap<string, AppliedTransfer>; summary: SnapshotTransferSummary | null };

/**
 * The stored build's transfers, or null when there is no build. Opens the summary blob only;
 * throws when it does not authenticate or decode (the caller says the valuation is unavailable).
 */
export async function readStoredTransfers(db: Db, vault: VaultContext): Promise<StoredTransfers | null> {
  const stored = await readSummaryBlob(db, vault);
  if (!stored) return null;
  const summary = decodeSummary(openBlob(vault, stored.buildId, "summary", stored.sealed));
  const applied = new Map<string, AppliedTransfer>();
  for (const t of summary.transfers) {
    applied.set(t.linkId, { outAccountId: t.outAccountId, inAccountId: t.inAccountId, outDate: t.outDate, inDate: t.inDate, currency: t.currency, amount: t.amount, legs: t.legs });
  }
  return { buildId: stored.buildId, applied, summary: summary.transferSummary };
}

/**
 * The stored build's transfer summary (links not applied, suggestions, and their count), or null
 * when there is no build or it was made without a transfer review. Opens the summary blob only.
 */
export async function readStoredTransferSummary(db: Db, vault: VaultContext): Promise<SnapshotTransferSummary | null> {
  return (await readStoredTransfers(db, vault))?.summary ?? null;
}

/**
 * How many possible transfers between the user's accounts there are to review, for the answer
 * of a route that has just changed the ledger or the decisions, with the build that counted
 * them. Null unless the rebuild that followed the change produced (or kept) the stored build:
 * after a busy or failed rebuild the stored build predates the change, and its count is not
 * the answer. Never throws: the change already stands, so a failure is logged and answered as
 * null.
 */
export async function transfersToReviewAfter(
  db: Db,
  vault: VaultContext,
  valuation: { status: string; runId?: string }
): Promise<{ count: number; runId: string } | null> {
  if ((valuation.status !== "BUILT" && valuation.status !== "SKIPPED_UNCHANGED") || !valuation.runId) return null;
  try {
    const stored = await readStoredTransfers(db, vault);
    if (!stored || stored.buildId !== valuation.runId) return null;
    return { count: stored.summary?.toReview ?? 0, runId: stored.buildId };
  } catch (error) {
    log.error("transfers.review_count_failed", { userId: vault.userId, error: safeError(error) });
    return null;
  }
}
