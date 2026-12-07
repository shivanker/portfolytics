/**
 * The analytics mutations behind the routes: per-user classification overrides and analytics
 * settings. Neither touches the ledger. Every write is scoped to the authenticated user, and a
 * classification write first checks the instrument is visible to that user (404 otherwise), as
 * the manual-evidence route does for accounts.
 */
import { lockUserForWrite, withUserWriteLock } from "@/lib/security/move-lock";
import type { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { defaultSeedIndex, resolveClassification, sanitizeClassification, type PartialClassification } from "@/lib/analytics/classification/resolve";
import type { ClassificationOverrideInput } from "@/lib/analytics/classification/taxonomy";
import { loadBenchmarks, loadSettings, type AnalyticsSettingsResolved } from "@/lib/analytics/services/query";
import { assertVisibleInstrument } from "@/lib/analytics/services/scope";
import type { VaultContext } from "@/lib/vault/context";
import type { ClassificationField, ProviderHints, ResolvedClassification } from "@/lib/analytics/types";
import { D } from "@/lib/decimal";
import { loadClassificationOverrides } from "@/lib/ledger/loader";
import { deleteClassification, saveClassification } from "@/lib/vault/repos/classifications";

const FIELDS: ClassificationField[] = ["assetClass", "vehicle", "sector", "region", "country"];

function statusError(message: string, status: number): Error {
  return Object.assign(new Error(message), { status });
}

export type ClassificationResult = {
  instrumentId: string;
  override: PartialClassification | null;
  overrideUpdatedAt: string | null;
  resolved: ResolvedClassification;
  supplied: ResolvedClassification;
};

async function resultFor(prisma: PrismaClient, vault: VaultContext, instrumentId: string): Promise<ClassificationResult> {
  const [instrument, row] = await Promise.all([
    prisma.instrument.findUniqueOrThrow({ where: { id: instrumentId }, include: { marketLink: { include: { marketSymbol: { select: { quoteCurrency: true } } } } } }),
    loadClassificationOverrides(prisma, vault, [instrumentId]).then((rows) => rows[0] ?? null)
  ]);
  const override = row ? sanitizeClassification(Object.fromEntries(FIELDS.filter((f) => row[f] !== null).map((f) => [f, row[f] as string]))) : null;
  const hints = instrument.marketLink?.providerHints && typeof instrument.marketLink.providerHints === "object" ? (instrument.marketLink.providerHints as ProviderHints) : null;
  const identity = {
    id: instrument.id,
    name: instrument.name,
    symbol: instrument.symbol,
    isin: instrument.isin,
    figi: instrument.figi,
    exchange: instrument.exchange,
    currency: instrument.marketLink?.marketSymbol?.quoteCurrency ?? instrument.currency
  };
  return {
    instrumentId,
    override: override && Object.keys(override).length > 0 ? override : null,
    overrideUpdatedAt: row?.updatedAt.toISOString() ?? null,
    resolved: resolveClassification({ instrument: identity, hints, seed: defaultSeedIndex, override }),
    supplied: resolveClassification({ instrument: identity, hints, seed: defaultSeedIndex, override: null })
  };
}

/**
 * Upserts the user's override. Omitted fields are unchanged; null clears a field. When
 * `expectedUpdatedAt` is given it must match the stored version (null: no override yet), else
 * 409, so a stale editor never overwrites a newer save.
 */
export async function setClassificationOverride(prisma: PrismaClient, vault: VaultContext, instrumentId: string, input: ClassificationOverrideInput): Promise<ClassificationResult> {
  await assertVisibleInstrument(prisma, vault, instrumentId);
  await prisma.$transaction(async (tx) => {
    await lockUserForWrite(tx, vault.userId);
    const existing = (await loadClassificationOverrides(tx, vault, [instrumentId]))[0] ?? null;
    if (input.expectedUpdatedAt !== undefined) {
      const current = existing?.updatedAt.toISOString() ?? null;
      const expected = input.expectedUpdatedAt === null ? null : new Date(input.expectedUpdatedAt).toISOString();
      if (current !== expected) throw statusError("The classification changed since it was loaded", 409);
    }
    const merged = Object.fromEntries(
      FIELDS.map((f) => [f, input[f] === undefined ? existing?.[f] ?? null : input[f]])
    ) as Record<ClassificationField, string | null>;
    if (FIELDS.every((f) => merged[f] === null)) {
      if (existing) await deleteClassification(tx, vault, instrumentId);
      return;
    }
    await saveClassification(tx, vault, instrumentId, merged);
  });
  return resultFor(prisma, vault, instrumentId);
}

export async function clearClassificationOverride(prisma: PrismaClient, vault: VaultContext, instrumentId: string): Promise<ClassificationResult> {
  await assertVisibleInstrument(prisma, vault, instrumentId);
  await deleteClassification(prisma, vault, instrumentId);
  return resultFor(prisma, vault, instrumentId);
}

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const analyticsSettingsSchema = z
  .object({
    defaultBenchmark: z.string().trim().regex(/^[A-Za-z0-9_]{1,40}$/, "Unknown benchmark").nullable().optional(),
    concentrationThreshold: z.number().finite().gt(0, "Must be above 0").lt(1, "Must be below 1").optional(),
    timeZone: z.string().trim().min(1).max(64).refine(isTimeZone, "Unknown time zone").optional()
  })
  .strict()
  .refine((v) => v.defaultBenchmark !== undefined || v.concentrationThreshold !== undefined || v.timeZone !== undefined, {
    message: "Provide at least one setting"
  });

export type AnalyticsSettingsInput = z.infer<typeof analyticsSettingsSchema>;

export async function getAnalyticsSettings(prisma: PrismaClient, userId: string): Promise<AnalyticsSettingsResolved> {
  return loadSettings(prisma, userId, await loadBenchmarks(prisma));
}

/** A time-zone change alters the valuation inputs hash, so the next scheduler tick rebuilds. */
export async function updateAnalyticsSettings(prisma: PrismaClient, userId: string, input: AnalyticsSettingsInput): Promise<AnalyticsSettingsResolved> {
  const benchmarks = await loadBenchmarks(prisma);
  const data: { defaultBenchmarkId?: string | null; concentrationThreshold?: string; timeZone?: string } = {};
  if (input.defaultBenchmark !== undefined) {
    if (input.defaultBenchmark === null) data.defaultBenchmarkId = null;
    else {
      const found = benchmarks.find((b) => b.code === input.defaultBenchmark!.toUpperCase());
      if (!found) throw statusError("Unknown benchmark", 400);
      data.defaultBenchmarkId = found.id;
    }
  }
  if (input.concentrationThreshold !== undefined) {
    const value = D(String(input.concentrationThreshold)).toDecimalPlaces(6);
    if (value.lte(0) || value.gte(1)) throw statusError("Invalid concentration threshold", 400);
    data.concentrationThreshold = value.toFixed(6);
  }
  if (input.timeZone !== undefined) data.timeZone = input.timeZone;
  await withUserWriteLock(prisma, userId, (tx) => tx.userAnalyticsSettings.upsert({ where: { userId }, create: { userId, ...data }, update: data }));
  return loadSettings(prisma, userId, benchmarks);
}
