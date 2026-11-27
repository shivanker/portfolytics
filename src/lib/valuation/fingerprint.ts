import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { LocalDate } from "@/lib/analytics/types";
import { VALUATION_ENGINE_VERSION } from "@/lib/valuation/version";

type FingerprintRow = {
  baseCurrency: string | null;
  timeZone: string | null;
  txCount: string;
  txDigest: string;
  accountsDigest: string;
  linksDigest: string;
  listingsDigest: string;
  fxDigest: string;
  snapshotsDigest: string;
};

/**
 * SHA-256 over everything a user's valuation is derived from (TECH_PLAN 4.3), in one round
 * trip of aggregate subqueries:
 *
 * - the engine version, the valuation date, the base currency, and the time zone;
 * - the ledger: count and an md5 of every transaction id with its `updatedAt` (catches commits,
 *   rollbacks, and correction batches);
 * - accounts: id, currency, wrapper, institution slug;
 * - market links of the user's instruments: listing, status, `updatedAt`;
 * - linked listings: quote currency, `lastChangedAt`, newest stored close date, split count
 *   (the last two are cheap index probes that also catch rows written without a
 *   `lastChangedAt` bump);
 * - FX: newest `fetchedAt` and row count;
 * - broker evidence: newest `BrokerSnapshotSet.createdAt` and count for the user.
 */
export async function computeValuationInputsHash(prisma: PrismaClient, userId: string, valuationDate: LocalDate): Promise<string> {
  const rows = await prisma.$queryRaw<FingerprintRow[]>`
    WITH user_instruments AS (
      SELECT DISTINCT "instrumentId" AS id
      FROM "Transaction"
      WHERE "userId" = ${userId} AND "instrumentId" IS NOT NULL
    ),
    user_links AS (
      SELECT l."instrumentId", l."marketSymbolId", l.status, l."updatedAt"
      FROM "InstrumentMarketLink" l
      JOIN user_instruments ui ON ui.id = l."instrumentId"
    ),
    user_listings AS (
      SELECT DISTINCT m.id, m."quoteCurrency", m."lastChangedAt"
      FROM "MarketSymbol" m
      JOIN user_links l ON l."marketSymbolId" = m.id
    )
    SELECT
      (SELECT "baseCurrency" FROM "User" WHERE id = ${userId}) AS "baseCurrency",
      (SELECT "timeZone" FROM "UserAnalyticsSettings" WHERE "userId" = ${userId}) AS "timeZone",
      (SELECT count(*)::text FROM "Transaction" WHERE "userId" = ${userId}) AS "txCount",
      (SELECT md5(coalesce(string_agg(id || ':' || extract(epoch FROM "updatedAt")::text, ',' ORDER BY id), ''))
         FROM "Transaction" WHERE "userId" = ${userId}) AS "txDigest",
      (SELECT md5(coalesce(string_agg(
                a.id || ':' || coalesce(a.currency, '') || ':' || a."accountType"::text || ':' || i.slug,
                ',' ORDER BY a.id), ''))
         FROM "Account" a JOIN "Institution" i ON i.id = a."institutionId"
         WHERE a."userId" = ${userId}) AS "accountsDigest",
      (SELECT md5(coalesce(string_agg(
                l."instrumentId" || ':' || coalesce(l."marketSymbolId", '') || ':' || l.status::text || ':' ||
                extract(epoch FROM l."updatedAt")::text,
                ',' ORDER BY l."instrumentId"), ''))
         FROM user_links l) AS "linksDigest",
      (SELECT md5(coalesce(string_agg(
                s.id || ':' || coalesce(s."quoteCurrency", '') || ':' || extract(epoch FROM s."lastChangedAt")::text || ':' ||
                coalesce((SELECT max(p.date)::text FROM "MarketPrice" p WHERE p."marketSymbolId" = s.id), '') || ':' ||
                (SELECT count(*) FROM "MarketSplit" ms WHERE ms."marketSymbolId" = s.id)::text,
                ',' ORDER BY s.id), ''))
         FROM user_listings s) AS "listingsDigest",
      (SELECT coalesce(extract(epoch FROM max("fetchedAt"))::text, '') || ':' || count(*)::text
         FROM "FxRate") AS "fxDigest",
      (SELECT coalesce(extract(epoch FROM max("createdAt"))::text, '') || ':' || count(*)::text
         FROM "BrokerSnapshotSet" WHERE "userId" = ${userId}) AS "snapshotsDigest"
  `;
  const row = rows[0];
  const payload = JSON.stringify({
    engineVersion: VALUATION_ENGINE_VERSION,
    valuationDate,
    baseCurrency: row.baseCurrency,
    timeZone: row.timeZone,
    txCount: row.txCount,
    txDigest: row.txDigest,
    accountsDigest: row.accountsDigest,
    linksDigest: row.linksDigest,
    listingsDigest: row.listingsDigest,
    fxDigest: row.fxDigest,
    snapshotsDigest: row.snapshotsDigest
  });
  return createHash("sha256").update(payload).digest("hex");
}
