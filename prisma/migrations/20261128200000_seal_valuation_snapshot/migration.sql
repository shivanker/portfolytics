-- WP5b: the valuation snapshot's date range, base currency, and time zone move into a sealed
-- `meta` column, its three blobs are sealed (bound to the build id), and the inputs fingerprint
-- is stored as a keyed hash (src/lib/valuation/snapshot-store.ts).
--
-- Snapshots are a derived cache, so existing ones are simply dropped; the next request
-- rebuilds them.
DELETE FROM "ValuationSnapshot";

-- AlterTable
ALTER TABLE "ValuationSnapshot" DROP COLUMN "baseCurrency",
DROP COLUMN "fromDate",
DROP COLUMN "latestPriceDate",
DROP COLUMN "timeZone",
DROP COLUMN "toDate",
ADD COLUMN     "meta" BYTEA;

