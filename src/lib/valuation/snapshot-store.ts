/**
 * The `ValuationSnapshot` row: reading and writing one user's valuation cache, and the build
 * lease that allows one build per user at a time. This module and the ledger loader
 * (`src/lib/ledger/loader.ts`) are the only valuation and analytics code that touch a private
 * table; WP5 seals the blobs here.
 *
 * Readers get a `ValuationSnapshotView`, which decodes each blob (and each position series)
 * on first use and keeps it for the life of the view, which is one request.
 */
import { Prisma, type PrismaClient } from "@prisma/client";
import { fromDbDate } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import {
  decodeAccountDays,
  decodeSummary,
  PositionDaysBlob,
  type AccountSeries,
  type EncodedSnapshot
} from "@/lib/valuation/snapshot";

/** A build lease older than this is treated as abandoned by a crashed or timed-out request. */
export const STALE_BUILD_AFTER_MS = 15 * 60 * 1_000;

type Db = PrismaClient | Prisma.TransactionClient;

/** A copy Prisma accepts for a `Bytes` column. */
export function bytes(buffer: Buffer): Uint8Array<ArrayBuffer> {
  return new Uint8Array(buffer);
}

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

const META_SELECT = {
  userId: true,
  buildId: true,
  engineVersion: true,
  inputsHash: true,
  baseCurrency: true,
  timeZone: true,
  fromDate: true,
  toDate: true,
  latestPriceDate: true,
  buildStartedAt: true,
  builtAt: true,
  durationMs: true,
  computeMs: true,
  buildingSince: true,
  lastFailedAt: true
} as const;

type MetaRow = Prisma.ValuationSnapshotGetPayload<{ select: typeof META_SELECT }>;

function metaOf(row: MetaRow): SnapshotMeta | null {
  if (!row.buildId || !row.builtAt || !row.toDate || row.inputsHash === null || row.engineVersion === null || !row.baseCurrency || !row.timeZone) return null;
  return {
    id: row.buildId,
    userId: row.userId,
    engineVersion: row.engineVersion,
    inputsHash: row.inputsHash,
    baseCurrency: row.baseCurrency,
    timeZone: row.timeZone,
    fromDate: row.fromDate ? fromDbDate(row.fromDate) : null,
    toDate: fromDbDate(row.toDate),
    latestPriceDate: row.latestPriceDate ? fromDbDate(row.latestPriceDate) : null,
    buildStartedAt: row.buildStartedAt ?? row.builtAt,
    builtAt: row.builtAt,
    durationMs: row.durationMs,
    computeMs: row.computeMs
  };
}

/** The stored build's metadata, whether a build is running, and the last failure. */
export async function readSnapshotState(db: Db, userId: string, now: Date = new Date()): Promise<SnapshotState> {
  const row = await db.valuationSnapshot.findUnique({ where: { userId }, select: META_SELECT });
  if (!row) return { snapshot: null, building: false, lastFailedAt: null };
  return {
    snapshot: metaOf(row),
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
  const staleBefore = new Date(now.getTime() - STALE_BUILD_AFTER_MS);
  const rows = await db.$queryRaw<Array<{ userId: string }>>(Prisma.sql`
    INSERT INTO "ValuationSnapshot" ("userId", "pendingBuildId", "buildingSince")
    VALUES (${userId}, ${buildId}, ${now})
    ON CONFLICT ("userId") DO UPDATE
      SET "pendingBuildId" = EXCLUDED."pendingBuildId", "buildingSince" = EXCLUDED."buildingSince"
      WHERE "ValuationSnapshot"."buildingSince" IS NULL OR "ValuationSnapshot"."buildingSince" < ${staleBefore}
    RETURNING "userId"`);
  return rows.length === 1;
}

export type SnapshotWrite = {
  buildId: string;
  engineVersion: number;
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
export async function storeBuild(db: Db, userId: string, write: SnapshotWrite): Promise<boolean> {
  const { count } = await db.valuationSnapshot.updateMany({
    where: { userId, pendingBuildId: write.buildId },
    data: {
      buildId: write.buildId,
      engineVersion: write.engineVersion,
      inputsHash: write.inputsHash,
      baseCurrency: write.baseCurrency,
      timeZone: write.timeZone,
      fromDate: write.fromDate,
      toDate: write.toDate,
      latestPriceDate: write.latestPriceDate,
      buildStartedAt: write.buildStartedAt,
      builtAt: write.builtAt,
      durationMs: write.durationMs,
      computeMs: write.computeMs,
      summary: bytes(write.blobs.summary),
      accountDays: bytes(write.blobs.accountDays),
      positionDays: bytes(write.blobs.positionDays),
      pendingBuildId: null,
      buildingSince: null,
      lastFailedAt: null
    }
  });
  return count === 1;
}

/** Releases this build's lease after a failure and records when it failed. Content is kept. */
export async function releaseFailedBuild(db: Db, userId: string, buildId: string, now: Date = new Date()): Promise<void> {
  await db.valuationSnapshot.updateMany({
    where: { userId, pendingBuildId: buildId },
    data: { pendingBuildId: null, buildingSince: null, lastFailedAt: now }
  });
}

/** The stored blobs of one build, or null when that build is no longer the stored one. */
export async function readSnapshotBlobs(db: Db, userId: string, buildId: string): Promise<EncodedSnapshot | null> {
  const row = await db.valuationSnapshot.findFirst({
    where: { userId, buildId },
    select: { summary: true, accountDays: true, positionDays: true }
  });
  if (!row || !row.summary || !row.accountDays || !row.positionDays) return null;
  return { summary: Buffer.from(row.summary), accountDays: Buffer.from(row.accountDays), positionDays: Buffer.from(row.positionDays) };
}

/** Lazily decoded snapshot content for one request. */
export class ValuationSnapshotView {
  private summaryValue: ReturnType<typeof decodeSummary> | null = null;
  private accountsValue: Map<string, AccountSeries> | null = null;
  private positionsValue: PositionDaysBlob | null = null;

  constructor(
    readonly buildId: string,
    private readonly blobs: EncodedSnapshot
  ) {}

  summary(): ReturnType<typeof decodeSummary> {
    if (!this.summaryValue) this.summaryValue = decodeSummary(this.blobs.summary);
    return this.summaryValue;
  }

  accounts(): Map<string, AccountSeries> {
    if (!this.accountsValue) this.accountsValue = decodeAccountDays(this.blobs.accountDays);
    return this.accountsValue;
  }

  positions(): PositionDaysBlob {
    if (!this.positionsValue) this.positionsValue = new PositionDaysBlob(this.blobs.positionDays);
    return this.positionsValue;
  }
}

/** Opens one stored build; throws when a newer build replaced it meanwhile. */
export async function openSnapshot(db: Db, userId: string, buildId: string): Promise<ValuationSnapshotView> {
  const blobs = await readSnapshotBlobs(db, userId, buildId);
  if (!blobs) throw Object.assign(new Error("The valuation was rebuilt during this request; reload the page."), { status: 409 });
  return new ValuationSnapshotView(buildId, blobs);
}

/** Whether the user's stored build values the instrument anywhere (reads the position index only). */
export async function snapshotHasInstrument(db: Db, userId: string, instrumentId: string): Promise<boolean> {
  const row = await db.valuationSnapshot.findUnique({ where: { userId }, select: { positionDays: true } });
  if (!row?.positionDays) return false;
  return new PositionDaysBlob(Buffer.from(row.positionDays)).index.some((entry) => entry.instrumentId === instrumentId);
}
