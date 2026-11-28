-- WP5b: a classification override's instrument id and fields move into one sealed payload;
-- the instrument becomes a per-user blind index (one override per user and instrument), the
-- row gets its own id (bound into the payload's authenticated data), and the foreign key to
-- Instrument goes (src/lib/vault/repos/classifications.ts).
--
-- Existing rows cannot be encrypted without their owners' keys, so the migration refuses to
-- run over them; reset a local database instead.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "UserInstrumentClassification") THEN
    RAISE EXCEPTION 'Classification overrides exist in plaintext: reset the database before encrypting them';
  END IF;
END
$$;

-- DropForeignKey
ALTER TABLE "UserInstrumentClassification" DROP CONSTRAINT "UserInstrumentClassification_instrumentId_fkey";

-- AlterTable
ALTER TABLE "UserInstrumentClassification" DROP CONSTRAINT "UserInstrumentClassification_pkey",
DROP COLUMN "assetClass",
DROP COLUMN "country",
DROP COLUMN "instrumentId",
DROP COLUMN "region",
DROP COLUMN "sector",
DROP COLUMN "vehicle",
ADD COLUMN     "id" TEXT NOT NULL,
ADD COLUMN     "instrumentIndex" TEXT NOT NULL,
ADD COLUMN     "payload" BYTEA NOT NULL,
ADD CONSTRAINT "UserInstrumentClassification_pkey" PRIMARY KEY ("id");

-- CreateIndex
CREATE UNIQUE INDEX "UserInstrumentClassification_userId_instrumentIndex_key" ON "UserInstrumentClassification"("userId", "instrumentIndex");

