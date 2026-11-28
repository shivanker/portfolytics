import { Prisma, type PrismaClient, type ValuationRun } from "@prisma/client";
import type { LocalDate } from "@/lib/analytics/types";
import { todayIn, toDbDate } from "@/lib/analytics/dates";
import { computeValuation, type ValuationResult } from "@/lib/valuation/engine";
import { PRICE_DECIMALS } from "@/lib/valuation/fallback";
import { computeValuationInputsHash } from "@/lib/valuation/fingerprint";
import { loadValuationInputs, loadValuationSettings } from "@/lib/valuation/inputs";
import { encodeValuationSnapshot } from "@/lib/valuation/snapshot";
import { bytes } from "@/lib/valuation/snapshot-store";
import { VALUATION_ENGINE_VERSION } from "@/lib/valuation/version";

/** A RUNNING run older than this is treated as abandoned by a crashed or restarted worker. */
export const STALE_RUN_AFTER_MS = 15 * 60 * 1_000;
/** Rows per `createMany` call. */
export const INSERT_CHUNK_SIZE = 5_000;

export type RebuildStatus = "SKIPPED_UNCHANGED" | "BUILT" | "BUSY";
export type RebuildResult = { status: RebuildStatus; runId?: string };

/** Test seam: lets an integration test fail a build after rows were inserted. */
export type RebuildHooks = { afterRowsInserted?: (runId: string) => Promise<void> | void };

const RUNNING_INDEX = "ValuationRun_one_running_per_user";

function isOneRunningViolation(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return true;
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(RUNNING_INDEX);
}

function dbDate(date: LocalDate | null) {
  return date ? toDbDate(date) : null;
}

/** Marks this user's abandoned RUNNING runs FAILED and removes their partial rows. */
async function recoverStaleRuns(prisma: PrismaClient, userId: string) {
  const cutoff = new Date(Date.now() - STALE_RUN_AFTER_MS);
  const stale = await prisma.valuationRun.findMany({
    where: { userId, status: "RUNNING", startedAt: { lt: cutoff } },
    select: { id: true }
  });
  if (!stale.length) return 0;
  const ids = stale.map((run) => run.id);
  await deleteRunRows(prisma, ids);
  await prisma.valuationRun.updateMany({
    where: { id: { in: ids }, status: "RUNNING" },
    data: {
      status: "FAILED",
      finishedAt: new Date(),
      errorMessage: "Abandoned: still RUNNING after 15 minutes (worker crash or restart)."
    }
  });
  return ids.length;
}

async function deleteRunRows(prisma: PrismaClient, runIds: string[]) {
  await prisma.portfolioDay.deleteMany({ where: { runId: { in: runIds } } });
  await prisma.positionDay.deleteMany({ where: { runId: { in: runIds } } });
  await prisma.valuationIssue.deleteMany({ where: { runId: { in: runIds } } });
}

async function insertInChunks<T>(rows: T[], insert: (chunk: T[]) => Promise<unknown>) {
  for (let start = 0; start < rows.length; start += INSERT_CHUNK_SIZE) {
    await insert(rows.slice(start, start + INSERT_CHUNK_SIZE));
  }
}

const text = (value: { toFixed(): string } | null) => (value === null ? null : value.toFixed());

/**
 * Writes a run's rows. They are invisible to readers until `ValuationState` points at the run.
 * The two large tables are written with one `INSERT … SELECT FROM unnest(arrays)` per chunk,
 * which is several times faster than `createMany` at this volume; values are exact decimal
 * strings cast to numeric.
 */
export async function insertValuationRows(prisma: PrismaClient, runId: string, userId: string, result: ValuationResult) {
  await insertInChunks(result.portfolioDays, async (chunk) => {
    const column = <K extends keyof (typeof chunk)[number]>(key: K) => chunk.map((row) => text(row[key] as { toFixed(): string }));
    await prisma.$executeRaw`
      INSERT INTO "PortfolioDay" (
        "runId", "accountId", "date", "userId", "holdingsValue", "cashValue", "totalValue", "deposits", "withdrawals",
        "externalFlow", "dividends", "interest", "fees", "fxEffect", "realisedGain", "costBasis", "marketPricedValue",
        "unpricedPositions"
      )
      SELECT ${runId}, a."accountId", a."date"::date, ${userId}, a."holdingsValue"::numeric, a."cashValue"::numeric,
        a."totalValue"::numeric, a."deposits"::numeric, a."withdrawals"::numeric, a."externalFlow"::numeric,
        a."dividends"::numeric, a."interest"::numeric, a."fees"::numeric, a."fxEffect"::numeric, a."realisedGain"::numeric,
        a."costBasis"::numeric, a."marketPricedValue"::numeric, a."unpricedPositions"
      FROM unnest(
        ${chunk.map((row) => row.accountId)}::text[], ${chunk.map((row) => row.date)}::text[],
        ${column("holdingsValue")}::text[], ${column("cashValue")}::text[], ${column("totalValue")}::text[],
        ${column("deposits")}::text[], ${column("withdrawals")}::text[], ${column("externalFlow")}::text[],
        ${column("dividends")}::text[], ${column("interest")}::text[], ${column("fees")}::text[],
        ${column("fxEffect")}::text[], ${column("realisedGain")}::text[], ${column("costBasis")}::text[],
        ${column("marketPricedValue")}::text[], ${chunk.map((row) => row.unpricedPositions)}::int[]
      ) AS a("accountId", "date", "holdingsValue", "cashValue", "totalValue", "deposits", "withdrawals", "externalFlow",
             "dividends", "interest", "fees", "fxEffect", "realisedGain", "costBasis", "marketPricedValue", "unpricedPositions")
    `;
  });
  await insertInChunks(result.positionDays, async (chunk) => {
    const column = <K extends keyof (typeof chunk)[number]>(key: K) => chunk.map((row) => text(row[key] as { toFixed(): string } | null));
    await prisma.$executeRaw`
      INSERT INTO "PositionDay" (
        "runId", "accountId", "instrumentId", "date", "userId", "quantity", "price", "priceCurrency", "priceDate",
        "priceSource", "fxRate", "value", "tradeCash", "income", "fees", "fxEffect", "realisedGain", "costBasis", "inKindFlow"
      )
      SELECT ${runId}, a."accountId", a."instrumentId", a."date"::date, ${userId}, a."quantity"::numeric, a."price"::numeric,
        a."priceCurrency", a."priceDate"::date, a."priceSource"::"PriceSource", a."fxRate"::numeric, a."value"::numeric,
        a."tradeCash"::numeric, a."income"::numeric, a."fees"::numeric, a."fxEffect"::numeric, a."realisedGain"::numeric,
        a."costBasis"::numeric, a."inKindFlow"::numeric
      FROM unnest(
        ${chunk.map((row) => row.accountId)}::text[], ${chunk.map((row) => row.instrumentId)}::text[],
        ${chunk.map((row) => row.date)}::text[], ${column("quantity")}::text[],
        ${chunk.map((row) => (row.price ? row.price.toDecimalPlaces(PRICE_DECIMALS).toFixed() : null))}::text[],
        ${chunk.map((row) => row.priceCurrency)}::text[], ${chunk.map((row) => row.priceDate)}::text[],
        ${chunk.map((row) => row.priceSource)}::text[],
        ${chunk.map((row) => (row.fxRate ? row.fxRate.toDecimalPlaces(PRICE_DECIMALS).toFixed() : null))}::text[],
        ${column("value")}::text[], ${column("tradeCash")}::text[], ${column("income")}::text[], ${column("fees")}::text[],
        ${column("fxEffect")}::text[], ${column("realisedGain")}::text[], ${column("costBasis")}::text[],
        ${column("inKindFlow")}::text[]
      ) AS a("accountId", "instrumentId", "date", "quantity", "price", "priceCurrency", "priceDate", "priceSource", "fxRate",
             "value", "tradeCash", "income", "fees", "fxEffect", "realisedGain", "costBasis", "inKindFlow")
    `;
  });
  await insertInChunks(result.issues, (chunk) =>
    prisma.valuationIssue.createMany({
      data: chunk.map((issue) => ({
        runId,
        userId,
        kind: issue.kind,
        severity: issue.severity,
        accountId: issue.accountId,
        instrumentId: issue.instrumentId,
        date: dbDate(issue.date),
        detail: issue.detail as Prisma.InputJsonValue
      }))
    })
  );
}

/**
 * Rebuilds one user's valuation into a new run and swaps it in atomically (TECH_PLAN 4.3).
 *
 * 1. Hash the inputs; return SKIPPED_UNCHANGED when the active run has the same hash (unless
 *    `force`).
 * 2. Recover abandoned RUNNING runs (older than 15 minutes), then insert a RUNNING run. The
 *    partial unique index allows one RUNNING run per user, so a concurrent build returns BUSY.
 * 3. Load inputs and compute outside any transaction, then insert rows in chunks. Readers follow
 *    `ValuationState.activeRunId`, so the rows stay invisible until the swap.
 * 4. In one short transaction, mark the run SUCCEEDED and point `ValuationState` at it.
 * 5. Delete every other finished run of the user (rows cascade).
 *
 * On failure the run is marked FAILED, its partial rows are deleted, the previous active run
 * stays live, and the error is rethrown. `now` only sets the valuation date (today in the
 * user's zone); staleness of RUNNING runs is judged by the real clock.
 */
export async function rebuildValuation(
  prisma: PrismaClient,
  userId: string,
  opts?: { force?: boolean; now?: Date; hooks?: RebuildHooks }
): Promise<RebuildResult> {
  const { baseCurrency, timeZone } = await loadValuationSettings(prisma, userId);
  const valuationDate = todayIn(timeZone, opts?.now ?? new Date());
  const inputsHash = await computeValuationInputsHash(prisma, userId, valuationDate);

  if (!opts?.force) {
    const state = await prisma.valuationState.findUnique({
      where: { userId },
      select: { activeRun: { select: { id: true, inputsHash: true } } }
    });
    if (state?.activeRun && state.activeRun.inputsHash === inputsHash) {
      return { status: "SKIPPED_UNCHANGED", runId: state.activeRun.id };
    }
  }

  await recoverStaleRuns(prisma, userId);
  let run: { id: string };
  try {
    run = await prisma.valuationRun.create({
      data: {
        userId,
        status: "RUNNING",
        inputsHash,
        engineVersion: VALUATION_ENGINE_VERSION,
        baseCurrency,
        timeZone,
        toDate: toDbDate(valuationDate)
      },
      select: { id: true }
    });
  } catch (error) {
    if (isOneRunningViolation(error)) return { status: "BUSY" };
    throw error;
  }

  const started = Date.now();
  try {
    const inputs = await loadValuationInputs(prisma, userId, { valuationDate });
    const computeStarted = Date.now();
    const result = computeValuation(inputs);
    const computeMs = Date.now() - computeStarted;
    await insertValuationRows(prisma, run.id, userId, result);
    await opts?.hooks?.afterRowsInserted?.(run.id);

    const durationMs = Date.now() - started;
    await prisma.$transaction([
      prisma.valuationRun.update({
        where: { id: run.id },
        data: {
          status: "SUCCEEDED",
          fromDate: dbDate(result.fromDate),
          toDate: toDbDate(result.toDate),
          latestPriceDate: dbDate(result.latestPriceDate),
          finishedAt: new Date(),
          durationMs,
          stats: { ...result.stats, timings: { computeMs, totalMs: durationMs } } as unknown as Prisma.InputJsonValue
        }
      }),
      prisma.valuationState.upsert({
        where: { userId },
        create: { userId, activeRunId: run.id },
        update: { activeRunId: run.id }
      })
    ]);
    await prisma.valuationRun.deleteMany({ where: { userId, id: { not: run.id }, status: { not: "RUNNING" } } });
    // Transitional: the snapshot written alongside the tables it replaces.
    const blobs = encodeValuationSnapshot(result);
    const content = {
      buildId: run.id,
      engineVersion: VALUATION_ENGINE_VERSION,
      inputsHash,
      baseCurrency,
      timeZone,
      fromDate: dbDate(result.fromDate),
      toDate: toDbDate(result.toDate),
      latestPriceDate: dbDate(result.latestPriceDate),
      buildStartedAt: new Date(started),
      builtAt: new Date(),
      durationMs,
      computeMs,
      summary: bytes(blobs.summary),
      accountDays: bytes(blobs.accountDays),
      positionDays: bytes(blobs.positionDays)
    };
    await prisma.valuationSnapshot.upsert({ where: { userId }, create: { userId, ...content }, update: content });
    return { status: "BUILT", runId: run.id };
  } catch (error) {
    try {
      await deleteRunRows(prisma, [run.id]);
      await prisma.valuationRun.update({
        where: { id: run.id },
        data: {
          status: "FAILED",
          finishedAt: new Date(),
          durationMs: Date.now() - started,
          errorMessage: (error instanceof Error ? error.message : String(error)).slice(0, 2_000)
        }
      });
    } catch (cleanupError) {
      console.error(`Could not mark valuation run ${run.id} FAILED`, cleanupError);
    }
    throw error;
  }
}

/** What readers and the trust strip need to know about a user's valuation. */
export async function getValuationState(
  prisma: PrismaClient,
  userId: string,
  opts?: { now?: Date }
): Promise<{ activeRun: ValuationRun | null; currentHash: string; isCurrent: boolean; running: boolean }> {
  const { timeZone } = await loadValuationSettings(prisma, userId);
  const valuationDate = todayIn(timeZone, opts?.now ?? new Date());
  const [state, currentHash, running] = await Promise.all([
    prisma.valuationState.findUnique({ where: { userId }, include: { activeRun: true } }),
    computeValuationInputsHash(prisma, userId, valuationDate),
    prisma.valuationRun.count({
      where: { userId, status: "RUNNING", startedAt: { gte: new Date(Date.now() - STALE_RUN_AFTER_MS) } }
    })
  ]);
  const activeRun = state?.activeRun ?? null;
  return { activeRun, currentHash, isCurrent: Boolean(activeRun && activeRun.inputsHash === currentHash), running: running > 0 };
}
