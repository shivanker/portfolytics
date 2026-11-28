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
  type EncodedSnapshot
} from "@/lib/valuation/snapshot";
import type { VaultContext } from "@/lib/vault/context";
import { openBlob, readPositionBlob, readSealedBlobs, type BlobColumn, type SealedBlobs } from "@/lib/vault/repos/valuation-snapshots";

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
