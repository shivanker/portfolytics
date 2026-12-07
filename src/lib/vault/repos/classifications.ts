/**
 * Classification overrides: the only module that reads or writes
 * `UserInstrumentClassification`. An override is one user's correction of how an instrument is
 * classified (asset class, vehicle, sector, region, country); a null field inherits the curated
 * or supplied classification.
 *
 * Stored layout. Plaintext: `id`, `userId`, `instrumentIndex` (the instrument blind index,
 * unique per user: one override per instrument), and `updatedAt` (the version an editor sends
 * back so a stale save is refused). Sealed in `payload`: the instrument id and the five
 * override fields. On every read the instrument index is recomputed from the decrypted id and
 * compared with the stored one, so an override moved to another instrument is detected.
 *
 * The foreign key to `Instrument` is gone with the plaintext id: an override of an instrument
 * the catalogue no longer has stays stored, and readers that join to the catalogue skip it.
 */
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { definePayloadCodec } from "@/lib/vault/codec";
import type { VaultContext } from "@/lib/vault/context";
import { instrumentIndex } from "@/lib/vault/indexes";
import { checkIndex, newRowId, openColumn, sealColumn, type Db } from "@/lib/vault/rows";
import { withUserWriteLock } from "@/lib/security/move-lock";

export const CLASSIFICATION_FIELDS = ["assetClass", "vehicle", "sector", "region", "country"] as const;
export type ClassificationOverrideField = (typeof CLASSIFICATION_FIELDS)[number];
export type ClassificationOverrideFields = Record<ClassificationOverrideField, string | null>;

const classificationPayload = z
  .object({
    instrumentId: z.string(),
    assetClass: z.string().nullable(),
    vehicle: z.string().nullable(),
    sector: z.string().nullable(),
    region: z.string().nullable(),
    country: z.string().nullable()
  })
  .strict();
type ClassificationPayload = z.infer<typeof classificationPayload>;

export const CLASSIFICATION_PAYLOAD = definePayloadCodec<ClassificationPayload>("vault.instrumentClassification", classificationPayload);

export type VaultClassification = ClassificationOverrideFields & { id: string; instrumentId: string; updatedAt: Date };

const SELECT = { id: true, userId: true, instrumentIndex: true, payload: true, updatedAt: true } as const;
type StoredClassification = Prisma.UserInstrumentClassificationGetPayload<{ select: typeof SELECT }>;

const column = (rowId: string) => ({ table: "UserInstrumentClassification", column: "payload", rowId }) as const;

function decode(vault: VaultContext, row: StoredClassification): VaultClassification {
  const payload = openColumn(vault, CLASSIFICATION_PAYLOAD, column(row.id), row.payload);
  checkIndex("UserInstrumentClassification", row.id, "instrumentIndex", row.instrumentIndex, instrumentIndex(vault, payload.instrumentId));
  return { id: row.id, ...payload, updatedAt: row.updatedAt };
}

/** The user's overrides: all of them, or those for the given instruments (looked up by blind index). */
export async function listClassifications(db: Db, vault: VaultContext, instrumentIds?: readonly string[]): Promise<VaultClassification[]> {
  if (instrumentIds && instrumentIds.length === 0) return [];
  const rows = await db.userInstrumentClassification.findMany({
    where: { userId: vault.userId, ...(instrumentIds ? { instrumentIndex: { in: [...new Set(instrumentIds)].map((id) => instrumentIndex(vault, id)) } } : {}) },
    select: SELECT,
    orderBy: [{ id: "asc" }]
  });
  return rows.map((row) => decode(vault, row));
}

/** The instrument of the user's override with this instrument token (blind index), or null. */
export async function instrumentIdForClassificationIndex(db: Db, vault: VaultContext, index: string): Promise<string | null> {
  const row = await db.userInstrumentClassification.findUnique({ where: { userId_instrumentIndex: { userId: vault.userId, instrumentIndex: index } }, select: SELECT });
  return row ? decode(vault, row).instrumentId : null;
}

/** The user's override for one instrument, or null. */
export async function getClassification(db: Db, vault: VaultContext, instrumentId: string): Promise<VaultClassification | null> {
  const row = await db.userInstrumentClassification.findUnique({
    where: { userId_instrumentIndex: { userId: vault.userId, instrumentIndex: instrumentIndex(vault, instrumentId) } },
    select: SELECT
  });
  return row ? decode(vault, row) : null;
}

/** Creates or replaces the user's override for one instrument (all five fields as given). */
export async function saveClassification(db: Db, vault: VaultContext, instrumentId: string, fields: ClassificationOverrideFields): Promise<VaultClassification> {
  return withUserWriteLock(db, vault.userId, async (tx) => {
    const index = instrumentIndex(vault, instrumentId);
    const existing = await tx.userInstrumentClassification.findUnique({ where: { userId_instrumentIndex: { userId: vault.userId, instrumentIndex: index } }, select: { id: true } });
    const id = existing?.id ?? newRowId();
    const payload: ClassificationPayload = { instrumentId, ...pickFields(fields) };
    const sealed = sealColumn(vault, CLASSIFICATION_PAYLOAD, column(id), payload);
    const row = existing
      ? await tx.userInstrumentClassification.update({ where: { id }, data: { payload: sealed }, select: SELECT })
      : await tx.userInstrumentClassification.create({ data: { id, userId: vault.userId, instrumentIndex: index, payload: sealed }, select: SELECT });
    return decode(vault, row);
  });
}

/** Deletes the user's override for one instrument; returns whether there was one. */
export async function deleteClassification(db: Db, vault: VaultContext, instrumentId: string): Promise<boolean> {
  const deleted = await withUserWriteLock(db, vault.userId, (tx) => tx.userInstrumentClassification.deleteMany({ where: { userId: vault.userId, instrumentIndex: instrumentIndex(vault, instrumentId) } }));
  return deleted.count > 0;
}

function pickFields(fields: ClassificationOverrideFields): ClassificationOverrideFields {
  return { assetClass: fields.assetClass, vehicle: fields.vehicle, sector: fields.sector, region: fields.region, country: fields.country };
}
