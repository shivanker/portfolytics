import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { todayIn } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import { loadLedgerAggregates, type LedgerAggregates } from "@/lib/ledger/loader";
import { valuationSettingsOf, type ValuationSettings } from "@/lib/valuation/inputs";
import { VALUATION_ENGINE_VERSION } from "@/lib/valuation/version";

type MarketDataVersionRow = { links: string; listings: string; fx: string };

/**
 * A version of all shared market data, from cheap aggregates in one round trip. It changes
 * whenever anything a valuation reads from shared data changes, for any instrument:
 *
 * - market links: a digest of every link's instrument, status, and listing (what a valuation
 *   reads from a link; the links carry no update time, which an import could have set);
 * - listings: for each listing, its quote currency, `lastChangedAt`, newest stored close date,
 *   and split count (the last two are index probes that also catch rows written without a
 *   `lastChangedAt` bump);
 * - FX: newest `fetchedAt` and row count.
 *
 * It reads no private table, so it needs no user key.
 */
export async function marketDataVersion(prisma: PrismaClient | Prisma.TransactionClient): Promise<string> {
  const rows = await prisma.$queryRaw<MarketDataVersionRow[]>(Prisma.sql`
    SELECT
      (SELECT count(*)::text || ':' || md5(coalesce(string_agg(
                "instrumentId" || ':' || "status"::text || ':' || coalesce("marketSymbolId", ''),
                ',' ORDER BY "instrumentId"), ''))
         FROM "InstrumentMarketLink") AS links,
      (SELECT md5(coalesce(string_agg(
                s.id || ':' || coalesce(s."quoteCurrency", '') || ':' || extract(epoch FROM s."lastChangedAt")::text || ':' ||
                coalesce((SELECT max(p.date)::text FROM "MarketPrice" p WHERE p."marketSymbolId" = s.id), '') || ':' ||
                (SELECT count(*) FROM "MarketSplit" ms WHERE ms."marketSymbolId" = s.id)::text,
                ',' ORDER BY s.id), ''))
         FROM "MarketSymbol" s) AS listings,
      (SELECT coalesce(extract(epoch FROM max("fetchedAt"))::text, '') || ':' || count(*)::text
         FROM "FxRate") AS fx`);
  const row = rows[0];
  return `${row.links}|${row.listings}|${row.fx}`;
}

/**
 * SHA-256 over everything a user's valuation is derived from, as cheap aggregates that stay
 * plaintext under encryption:
 *
 * - the engine version and the valuation date;
 * - the user's preferences (base currency, valuation time zone);
 * - the user's rows: count and newest `updatedAt` of transactions and accounts, count and
 *   newest `createdAt` of broker snapshot sets, count and a digest of the ids of transfer
 *   decisions (the ledger loader's `loadLedgerAggregates`); an insert, update, or delete of any
 *   of them changes one of these. Transfer decisions change which links the valuation applies
 *   and which pairs it suggests;
 * - the global market-data version above.
 *
 * Wherever the previous per-row fingerprint changed, this one changes too. It also changes
 * when market data the user does not hold changes, so a valuation can be reported stale (and
 * rebuilt) without a figure moving.
 */
export async function computeValuationInputsHash(prisma: PrismaClient, userId: string, valuationDate: LocalDate): Promise<string> {
  return (await readValuationFingerprint(prisma, userId, { valuationDate })).hash;
}

export type ValuationFingerprint = {
  /** The settings this fingerprint was made from, in the form the valuation uses. */
  settings: ValuationSettings;
  /** The valuation date asked for, or today in `settings.timeZone`. */
  valuationDate: LocalDate;
  hash: string;
  /**
   * The same fingerprint with the transfer decisions' part replaced. A build reads the
   * fingerprint before its inputs; it then stores the fingerprint with the digest of the
   * decisions it actually applied (`transferDecisionDigest`), so a decision recorded and deleted
   * again while it ran cannot leave a build that applied it looking current.
   */
  withTransferDecisions: (digest: string) => string;
};

/**
 * The fingerprint together with the settings it hashed (base currency and time zone) and the
 * valuation date they give. A build computes under exactly these settings and stores them as its
 * metadata, so a settings change while it runs (even one changed back before it ends) can never
 * leave figures of one currency under another's metadata and a matching fingerprint: either the
 * build used the settings its fingerprint names, or the next check sees the change.
 */
export async function readValuationFingerprint(
  prisma: PrismaClient,
  userId: string,
  at: { valuationDate?: LocalDate; now?: Date }
): Promise<ValuationFingerprint> {
  const [ledger, marketData] = await Promise.all([loadLedgerAggregates(prisma, { userId }), marketDataVersion(prisma)]);
  if (ledger.baseCurrency === null) throw new Error(`User ${userId} not found`);
  const settings = valuationSettingsOf({ baseCurrency: ledger.baseCurrency, timeZone: ledger.timeZone });
  const valuationDate = at.valuationDate ?? todayIn(settings.timeZone, at.now ?? new Date());
  const hashOf = (transferDecisions: string) => fingerprintOf(valuationDate, ledger, transferDecisions, marketData);
  return { settings, valuationDate, hash: hashOf(ledger.transferDecisions), withTransferDecisions: hashOf };
}

function fingerprintOf(valuationDate: LocalDate, ledger: LedgerAggregates, transferDecisions: string, marketData: string): string {
  const payload = JSON.stringify({
    engineVersion: VALUATION_ENGINE_VERSION,
    valuationDate,
    baseCurrency: ledger.baseCurrency,
    timeZone: ledger.timeZone,
    transactions: ledger.transactions,
    accounts: ledger.accounts,
    evidence: ledger.evidence,
    transferDecisions,
    marketData
  });
  return createHash("sha256").update(payload).digest("hex");
}
