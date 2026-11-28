/**
 * The shared broker catalogue. Its rows come only from `INSTITUTION_CATALOGUE` (seeded by a
 * migration and by `prisma/seed.ts`); an import never creates one (review finding 2). An
 * account stores its institution's slug sealed in its payload: a catalogue slug when the
 * format or the form names a known broker, or whatever the user gave for any other broker, which
 * then exists only in that sealed payload. Names are looked up here.
 */
import type { Prisma, PrismaClient } from "@prisma/client";

type Db = PrismaClient | Prisma.TransactionClient;

/** The seeded catalogue: slug, display name, country. Keep the seeding migration in step. */
export const INSTITUTION_CATALOGUE: ReadonlyArray<readonly [slug: string, name: string, country: string | null]> = [
  ["trading212", "Trading 212", "GB"],
  ["ibkr", "Interactive Brokers", "US"],
  ["schwab", "Charles Schwab", "US"],
  ["fidelity_netbenefits", "Fidelity NetBenefits", "US"],
  ["hargreaves_lansdown", "Hargreaves Lansdown", "GB"],
  ["aviva_mymoney", "Aviva MyMoney", "GB"],
  ["legal_and_general", "Legal & General", "GB"],
  ["manual", "Manual", null]
];

const CATALOGUE_SLUGS: ReadonlySet<string> = new Set(INSTITUTION_CATALOGUE.map(([slug]) => slug));

/** Whether a slug names a catalogue institution (and so may appear in a shared row). */
export function isCatalogueInstitution(slug: string): boolean {
  return CATALOGUE_SLUGS.has(slug);
}

/** A slug made readable: the name shown for a broker outside the catalogue. */
export function readableSlug(slug: string): string {
  return slug.replaceAll("_", " ");
}

/** Display names by slug for the given slugs (a slug missing from the catalogue is absent). */
export async function institutionNames(db: Db, slugs: readonly string[]): Promise<Map<string, string>> {
  const unique = [...new Set(slugs)];
  if (unique.length === 0) return new Map();
  const rows = await db.institution.findMany({ where: { slug: { in: unique } }, select: { slug: true, name: true } });
  return new Map(rows.map((row) => [row.slug, row.name]));
}

/** The name shown for an account's institution: the catalogue's, or the slug made readable. */
export function institutionName(names: ReadonlyMap<string, string>, slug: string): string {
  return names.get(slug) ?? readableSlug(slug);
}
