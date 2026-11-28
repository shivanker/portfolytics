/**
 * Institution names from the shared broker catalogue. An account stores only its
 * institution's slug (sealed in the account's payload); names are looked up here.
 */
import type { Prisma, PrismaClient } from "@prisma/client";

type Db = PrismaClient | Prisma.TransactionClient;

/** Display names by slug for the given slugs (a slug missing from the catalogue is absent). */
export async function institutionNames(db: Db, slugs: readonly string[]): Promise<Map<string, string>> {
  const unique = [...new Set(slugs)];
  if (unique.length === 0) return new Map();
  const rows = await db.institution.findMany({ where: { slug: { in: unique } }, select: { slug: true, name: true } });
  return new Map(rows.map((row) => [row.slug, row.name]));
}

/** Adds the institution to the shared catalogue if it is new; its name is the slug made readable. */
export async function ensureInstitution(db: Db, slug: string): Promise<{ slug: string; name: string }> {
  return db.institution.upsert({ where: { slug }, update: {}, create: { slug, name: slug.replaceAll("_", " ") }, select: { slug: true, name: true } });
}
