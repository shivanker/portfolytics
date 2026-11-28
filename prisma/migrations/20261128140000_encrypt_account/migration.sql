-- WP5a: Account moves to an encrypted payload plus an account-identity blind index
-- (docs/PRIVACY_MODEL.md "Three classes of data"; src/lib/vault/repos/accounts.ts). The
-- foreign key to Institution goes: the institution slug lives in the payload.
--
-- Existing rows cannot be encrypted without their owners' keys, so the migration refuses to
-- run over them. No deployed database exists; reset a local one (`npx prisma migrate reset`).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "Account") THEN
    RAISE EXCEPTION 'Account rows exist in plaintext: reset the database before encrypting accounts';
  END IF;
END
$$;

-- DropForeignKey
ALTER TABLE "Account" DROP CONSTRAINT "Account_institutionId_fkey";

-- DropIndex
DROP INDEX "Account_userId_durableKey_key";

-- DropIndex
DROP INDEX "Account_userId_institutionId_idx";

-- AlterTable
ALTER TABLE "Account" DROP COLUMN "accountType",
DROP COLUMN "brokerAccountRef",
DROP COLUMN "currency",
DROP COLUMN "durableKey",
DROP COLUMN "externalId",
DROP COLUMN "institutionId",
DROP COLUMN "name",
ADD COLUMN     "identityIndex" TEXT NOT NULL,
ADD COLUMN     "payload" BYTEA NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "Account_userId_identityIndex_key" ON "Account"("userId", "identityIndex");
