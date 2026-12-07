/**
 * Valuation snapshots: the only module that reads or writes `ValuationSnapshot`, one user's
 * valuation cache (docs/ARCHITECTURE.md "Valuation Snapshot"), and the build lease that allows
 * one build per user at a time. `src/lib/valuation/snapshot-store.ts` builds the request's
 * lazily decoded view on top of it.
 *
 * Stored layout. Plaintext: `userId`, `buildId` (new on every build), `engineVersion`, the build
 * and compute times, the build lease (`pendingBuildId`, `buildingSince`), `lastFailedAt`, and
 * `inputsHash`: the inputs fingerprint as a keyed hash (the `valuation-fingerprint` blind index
 * of the SHA-256 in `src/lib/valuation/fingerprint.ts`), so the stored fingerprint is not a
 * stable, unkeyed digest of the user's metadata. Sealed, each in its own column and bound to
 * the build id (so no column of one build can be paired with another build's): `meta` (base
 * currency, time zone, date range, and a copy of the engine version, checked on read) and the
 * three blobs `summary`, `accountDays`, and `positionDays`. The blobs are sealed without the
 * envelope's compression: the snapshot encoder already compresses them (the position blob
 * segment by segment, for lazy decoding), so opening returns exactly the bytes
 * `encodeValuationSnapshot` produced.
 */
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { zInteger } from "@/lib/zod-compat";
import { fromDbDate } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import type { EncodedSnapshot } from "@/lib/valuation/snapshot";
import { definePayloadCodec } from "@/lib/vault/codec";
import type { VaultContext } from "@/lib/vault/context";
import { checkCopies, openBytes, openColumn, sealBytes, sealColumn, type Db } from "@/lib/vault/rows";
import { withUserWriteLock } from "@/lib/security/move-lock";

/** A build lease older than this is treated as abandoned by a crashed or timed-out request. */
export const STALE_BUILD_AFTER_MS = 15 * 60 * 1_000;

/** What readers need to know about the stored build, without its blobs. */
export type SnapshotMeta = {
  /** The build id (the "run id" in DTOs). */
  id: string;
  userId: string;
  engineVersion: number;
  inputsHash: string;
  baseCurrency: string;
  timeZone: string;
  fromDate: LocalDate | null;
  toDate: LocalDate;
  latestPriceDate: LocalDate | null;
  buildStartedAt: Date;
  builtAt: Date;
  durationMs: number | null;
  computeMs: number | null;
};

export type SnapshotState = {
  snapshot: SnapshotMeta | null;
  /** A build holds an unexpired lease. */
  building: boolean;
  lastFailedAt: Date | null;
};

/**
 * The sealed `meta` column: what the build was computed for, and over which dates, with
 * authenticated copies of the engine version and the keyed inputs fingerprint (review finding
 * 10: restoring an older build's sealed columns under the current plaintext fingerprint would
 * otherwise show old figures as current). A build stored before the copy existed has none and
 * reads as stale, so it is rebuilt, never shown as current.
 */
const snapshotMetaPayload = z
  .object({
    engineVersion: zInteger(),
    inputsHash: z.string().optional(),
    baseCurrency: z.string(),
    timeZone: z.string(),
    fromDate: z.date().nullable(),
    toDate: z.date(),
    latestPriceDate: z.date().nullable()
  })
  .strict();
type SnapshotMetaPayload = z.infer<typeof snapshotMetaPayload>;

export const SNAPSHOT_META_PAYLOAD = definePayloadCodec<SnapshotMetaPayload>("vault.valuationSnapshot.meta", snapshotMetaPayload);

export type BlobColumn = "summary" | "accountDays" | "positionDays";

/** Every sealed column of a build is bound to its build id, which is never reused. */
const column = (buildId: string, name: "meta" | BlobColumn) => ({ table: "ValuationSnapshot", column: name, rowId: buildId }) as const;

const META_SELECT = {
  userId: true,
  buildId: true,
  engineVersion: true,
  inputsHash: true,
  meta: true,
  buildStartedAt: true,
  builtAt: true,
  durationMs: true,
  computeMs: true,
  buildingSince: true,
  lastFailedAt: true
} as const;

type MetaRow = Prisma.ValuationSnapshotGetPayload<{ select: typeof META_SELECT }>;

function metaOf(vault: VaultContext, row: MetaRow): SnapshotMeta | null {
  if (!row.buildId || !row.builtAt || !row.meta || row.inputsHash === null || row.engineVersion === null) return null;
  const meta = openColumn(vault, SNAPSHOT_META_PAYLOAD, column(row.buildId, "meta"), row.meta);
  checkCopies("ValuationSnapshot", row.buildId, {
    engineVersion: [row.engineVersion, meta.engineVersion],
    ...(meta.inputsHash === undefined ? {} : { inputsHash: [row.inputsHash, meta.inputsHash] })
  });
  return {
    id: row.buildId,
    userId: row.userId,
    engineVersion: row.engineVersion,
    // No authenticated copy (a build from before it existed): never current.
    inputsHash: meta.inputsHash === undefined ? "" : row.inputsHash,
    baseCurrency: meta.baseCurrency,
    timeZone: meta.timeZone,
    fromDate: meta.fromDate ? fromDbDate(meta.fromDate) : null,
    toDate: fromDbDate(meta.toDate),
    latestPriceDate: meta.latestPriceDate ? fromDbDate(meta.latestPriceDate) : null,
    buildStartedAt: row.buildStartedAt ?? row.builtAt,
    builtAt: row.builtAt,
    durationMs: row.durationMs,
    computeMs: row.computeMs
  };
}

/**
 * The stored build's metadata (its sealed date range opened with the user's key), whether a
 * build is running, and the last failure.
 */
export async function readSnapshotState(db: Db, vault: VaultContext, now: Date = new Date()): Promise<SnapshotState> {
  const row = await db.valuationSnapshot.findUnique({ where: { userId: vault.userId }, select: META_SELECT });
  if (!row) return { snapshot: null, building: false, lastFailedAt: null };
  return {
    snapshot: metaOf(vault, row),
    building: row.buildingSince !== null && row.buildingSince.getTime() >= now.getTime() - STALE_BUILD_AFTER_MS,
    lastFailedAt: row.lastFailedAt
  };
}

/**
 * Takes the user's build lease for `buildId`, creating the row when the user has none. Returns
 * false while another build holds an unexpired lease. One statement, so two requests cannot
 * both win.
 */
export async function claimBuildLease(db: Db, userId: string, buildId: string, now: Date = new Date()): Promise<boolean> {
  return withUserWriteLock(db, userId, async (tx) => {
    const staleBefore = new Date(now.getTime() - STALE_BUILD_AFTER_MS);
    const rows = await tx.$queryRaw<Array<{ userId: string }>>(Prisma.sql`
      INSERT INTO "ValuationSnapshot" ("userId", "pendingBuildId", "buildingSince")
      VALUES (${userId}, ${buildId}, ${now})
      ON CONFLICT ("userId") DO UPDATE
        SET "pendingBuildId" = EXCLUDED."pendingBuildId", "buildingSince" = EXCLUDED."buildingSince"
        WHERE "ValuationSnapshot"."buildingSince" IS NULL OR "ValuationSnapshot"."buildingSince" < ${staleBefore}
      RETURNING "userId"`);
    return rows.length === 1;
  });
}

export type SnapshotWrite = {
  buildId: string;
  engineVersion: number;
  /** The keyed fingerprint (`fingerprintIndex`), never the plain SHA-256. */
  inputsHash: string;
  baseCurrency: string;
  timeZone: string;
  fromDate: Date | null;
  toDate: Date;
  latestPriceDate: Date | null;
  buildStartedAt: Date;
  builtAt: Date;
  durationMs: number;
  computeMs: number;
  blobs: EncodedSnapshot;
};

/**
 * Replaces the stored build with a new one and releases the lease, in one statement, only if
 * this build still holds the lease. Returns false when it lost the lease (it ran past the
 * stale limit and another build took over); the stored build is then left alone.
 */
export async function storeBuild(db: Db, vault: VaultContext, write: SnapshotWrite): Promise<boolean> {
  return withUserWriteLock(db, vault.userId, async (tx) => {
    const meta: SnapshotMetaPayload = {
      engineVersion: write.engineVersion,
      inputsHash: write.inputsHash,
      baseCurrency: write.baseCurrency,
      timeZone: write.timeZone,
      fromDate: write.fromDate,
      toDate: write.toDate,
      latestPriceDate: write.latestPriceDate
    };
    const { count } = await tx.valuationSnapshot.updateMany({
      where: { userId: vault.userId, pendingBuildId: write.buildId },
      data: {
        buildId: write.buildId,
        engineVersion: write.engineVersion,
        inputsHash: write.inputsHash,
        meta: sealColumn(vault, SNAPSHOT_META_PAYLOAD, column(write.buildId, "meta"), meta),
        buildStartedAt: write.buildStartedAt,
        builtAt: write.builtAt,
        durationMs: write.durationMs,
        computeMs: write.computeMs,
        summary: sealBytes(vault, column(write.buildId, "summary"), write.blobs.summary),
        accountDays: sealBytes(vault, column(write.buildId, "accountDays"), write.blobs.accountDays),
        positionDays: sealBytes(vault, column(write.buildId, "positionDays"), write.blobs.positionDays),
        pendingBuildId: null,
        buildingSince: null,
        lastFailedAt: null
      }
    });
    return count === 1;
  });
}

/** Releases this build's lease after a failure and records when it failed. Content is kept. */
export async function releaseFailedBuild(db: Db, userId: string, buildId: string, now: Date = new Date()): Promise<void> {
  return withUserWriteLock(db, userId, async (tx) => {
    await tx.valuationSnapshot.updateMany({
      where: { userId, pendingBuildId: buildId },
      data: { pendingBuildId: null, buildingSince: null, lastFailedAt: now }
    });
  });
}

/** The sealed blobs of one build, as stored. */
export type SealedBlobs = Record<BlobColumn, Uint8Array>;

/** The sealed blobs of one build, or null when that build is no longer the stored one. */
export async function readSealedBlobs(db: Db, vault: VaultContext, buildId: string): Promise<SealedBlobs | null> {
  const row = await db.valuationSnapshot.findFirst({
    where: { userId: vault.userId, buildId },
    select: { summary: true, accountDays: true, positionDays: true }
  });
  if (!row || !row.summary || !row.accountDays || !row.positionDays) return null;
  return { summary: row.summary, accountDays: row.accountDays, positionDays: row.positionDays };
}

/** Opens one sealed blob of one build (exactly the bytes the encoder produced). */
export function openBlob(vault: VaultContext, buildId: string, name: BlobColumn, sealed: Uint8Array): Buffer {
  return openBytes(vault, column(buildId, name), sealed);
}

/** The stored build's id and its sealed position blob, or null when there is none. */
export async function readPositionBlob(db: Db, vault: VaultContext): Promise<{ buildId: string; sealed: Uint8Array } | null> {
  const row = await db.valuationSnapshot.findUnique({ where: { userId: vault.userId }, select: { buildId: true, positionDays: true } });
  return row?.positionDays && row.buildId ? { buildId: row.buildId, sealed: row.positionDays } : null;
}

/** The stored build's id and its sealed summary blob, or null when there is none. */
export async function readSummaryBlob(db: Db, vault: VaultContext): Promise<{ buildId: string; sealed: Uint8Array } | null> {
  const row = await db.valuationSnapshot.findUnique({ where: { userId: vault.userId }, select: { buildId: true, summary: true } });
  return row?.summary && row.buildId ? { buildId: row.buildId, sealed: row.summary } : null;
}
