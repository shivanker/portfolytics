-- WP5a: ImportBatch, ImportRow, and Transaction move to sealed payloads; a transaction's
-- dedupe key becomes the import-identity blind index (still unique per user and account) and
-- its instrument becomes an instrument blind index, so the foreign key to Instrument goes
-- (src/lib/vault/repos/import-batches.ts, transactions.ts). The unused `lastSeenAt` goes.
--
-- Existing rows cannot be encrypted without their owners' keys, so the migration refuses to
-- run over them; reset a local database instead.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "ImportBatch") OR EXISTS (SELECT 1 FROM "ImportRow") OR EXISTS (SELECT 1 FROM "Transaction") THEN
    RAISE EXCEPTION 'Import or transaction rows exist in plaintext: reset the database before encrypting them';
  END IF;
END
$$;

-- DropForeignKey
ALTER TABLE "Transaction" DROP CONSTRAINT "Transaction_instrumentId_fkey";

-- DropIndex
DROP INDEX "Transaction_userId_accountId_dedupKey_key";

-- AlterTable
ALTER TABLE "ImportBatch" DROP COLUMN "filename",
ADD COLUMN     "payload" BYTEA NOT NULL;

-- AlterTable
ALTER TABLE "ImportRow" DROP COLUMN "canonical",
DROP COLUMN "dedupKey",
DROP COLUMN "errors",
ADD COLUMN     "payload" BYTEA NOT NULL;

-- AlterTable
ALTER TABLE "Transaction" DROP COLUMN "amount",
DROP COLUMN "currency",
DROP COLUMN "dedupKey",
DROP COLUMN "description",
DROP COLUMN "externalId",
DROP COLUMN "fees",
DROP COLUMN "fxRate",
DROP COLUMN "instrumentId",
DROP COLUMN "lastSeenAt",
DROP COLUMN "metadata",
DROP COLUMN "price",
DROP COLUMN "quantity",
DROP COLUMN "settleDate",
DROP COLUMN "taxes",
ADD COLUMN     "importIdentity" TEXT NOT NULL,
ADD COLUMN     "instrumentIndex" TEXT,
ADD COLUMN     "payload" BYTEA NOT NULL;

-- CreateIndex
CREATE INDEX "ImportRow_transactionId_idx" ON "ImportRow"("transactionId");

-- CreateIndex
CREATE INDEX "Transaction_userId_instrumentIndex_idx" ON "Transaction"("userId", "instrumentIndex");

-- CreateIndex
CREATE INDEX "Transaction_importBatchId_idx" ON "Transaction"("importBatchId");

-- CreateIndex
CREATE UNIQUE INDEX "Transaction_userId_accountId_importIdentity_key" ON "Transaction"("userId", "accountId", "importIdentity");

