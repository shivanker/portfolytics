-- WP5b: a broker snapshot set's positions and cash balances fold into one sealed payload on
-- the set, with authenticated copies of its account, source, as-of time, and completeness
-- flags; the PositionSnapshot and CashBalanceSnapshot tables go, and with them the foreign key
-- from a position to Instrument (src/lib/vault/repos/broker-evidence.ts).
--
-- Existing rows cannot be encrypted without their owners' keys, so the migration refuses to
-- run over them; reset a local database instead.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "BrokerSnapshotSet") OR EXISTS (SELECT 1 FROM "PositionSnapshot") OR EXISTS (SELECT 1 FROM "CashBalanceSnapshot") THEN
    RAISE EXCEPTION 'Broker snapshot rows exist in plaintext: reset the database before encrypting them';
  END IF;
END
$$;

-- DropForeignKey
ALTER TABLE "CashBalanceSnapshot" DROP CONSTRAINT "CashBalanceSnapshot_snapshotSetId_fkey";

-- DropForeignKey
ALTER TABLE "PositionSnapshot" DROP CONSTRAINT "PositionSnapshot_instrumentId_fkey";

-- DropForeignKey
ALTER TABLE "PositionSnapshot" DROP CONSTRAINT "PositionSnapshot_snapshotSetId_fkey";

-- AlterTable
ALTER TABLE "BrokerSnapshotSet" ADD COLUMN     "payload" BYTEA NOT NULL;

-- DropTable
DROP TABLE "CashBalanceSnapshot";

-- DropTable
DROP TABLE "PositionSnapshot";
