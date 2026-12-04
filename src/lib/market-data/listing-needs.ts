/**
 * Listings some user's own choice needs prices for (WP28, `ListingNeed`): a listing and 1 January
 * of a year, with no instrument and no user. The cron reads it to keep a chosen listing fresh
 * (`planListings` in `refresh.ts` treats a listing with a need like one with a usable link). Like
 * `InstrumentMarketNeed`, a need is only ever lowered and never deleted; the privacy model records
 * the leak (some user chose or confirmed the listing, and the year).
 */
import { Prisma } from "@prisma/client";
import { neededFromDate } from "@/lib/market-data/needs";

/**
 * Lowers (or inserts) the listing's need; call after locking the listing row. One statement,
 * compared on the row as it is when the statement takes its lock, so a need recorded meanwhile is
 * never raised. The date is rounded down to 1 January (UTC), the granularity of every need.
 */
export async function lowerListingNeed(tx: Prisma.TransactionClient, marketSymbolId: string, neededFrom: Date): Promise<void> {
  const day = neededFromDate(neededFrom).toISOString().slice(0, 10);
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "ListingNeed" ("marketSymbolId", "neededFrom") VALUES (${marketSymbolId}, ${day}::date)
    ON CONFLICT ("marketSymbolId") DO UPDATE SET "neededFrom" = EXCLUDED."neededFrom"
    WHERE "ListingNeed"."neededFrom" > EXCLUDED."neededFrom"`);
}
