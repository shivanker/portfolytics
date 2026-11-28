-- WP5b: a reconciliation run's tolerance and items fold into one sealed payload on the run,
-- with authenticated copies of its status and as-of time; each item still names the snapshot
-- set it used. The ReconciliationItem table goes, and with it the foreign keys from a result
-- to Account, BrokerSnapshotSet, and Instrument (src/lib/vault/repos/reconciliation-runs.ts).
--
-- Existing rows cannot be encrypted without their owners' keys, so the migration refuses to
-- run over them; reset a local database instead.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "ReconciliationRun") OR EXISTS (SELECT 1 FROM "ReconciliationItem") THEN
    RAISE EXCEPTION 'Reconciliation rows exist in plaintext: reset the database before encrypting them';
  END IF;
END
$$;

-- DropForeignKey
ALTER TABLE "ReconciliationItem" DROP CONSTRAINT "ReconciliationItem_accountId_fkey";

-- DropForeignKey
ALTER TABLE "ReconciliationItem" DROP CONSTRAINT "ReconciliationItem_brokerSnapshotSetId_fkey";

-- DropForeignKey
ALTER TABLE "ReconciliationItem" DROP CONSTRAINT "ReconciliationItem_instrumentId_fkey";

-- DropForeignKey
ALTER TABLE "ReconciliationItem" DROP CONSTRAINT "ReconciliationItem_reconciliationRunId_fkey";

-- AlterTable
ALTER TABLE "ReconciliationRun" DROP COLUMN "tolerance",
ADD COLUMN     "payload" BYTEA NOT NULL;

-- DropTable
DROP TABLE "ReconciliationItem";
