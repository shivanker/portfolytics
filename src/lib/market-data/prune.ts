/**
 * Retention prune (TECH_PLAN 1.4): response bodies older than 90 days are cleared, except the
 * newest successful full-history fetch per listing, which is kept indefinitely so prices can
 * be re-derived after the provider drops a symbol. The same rule keeps the newest full FX
 * fetch (provider "frankfurter", no listing). Fetch rows themselves stay as the audit trail.
 */
import { Prisma, type PrismaClient } from "@prisma/client";

export const RAW_RETENTION_DAYS = 90;

export async function pruneMarketDataFetches(prisma: PrismaClient, now: Date): Promise<{ cleared: number }> {
  const cutoff = new Date(now.getTime() - RAW_RETENTION_DAYS * 86_400_000);
  const cleared = await prisma.$executeRaw(Prisma.sql`
    UPDATE "MarketDataFetch"
    SET "responseGzip" = NULL
    WHERE "startedAt" < ${cutoff}
      AND "responseGzip" IS NOT NULL
      AND "id" NOT IN (
        SELECT DISTINCT ON ("provider", "marketSymbolId") "id"
        FROM "MarketDataFetch"
        WHERE "isFullHistory" = true AND "outcome" = 'OK' AND "responseGzip" IS NOT NULL
        ORDER BY "provider", "marketSymbolId", "startedAt" DESC
      )
  `);
  return { cleared };
}
