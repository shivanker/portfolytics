-- WP4: the key ceremony replaces the bcrypt password hash (docs/PRIVACY_MODEL.md "Keys").
--
-- A user made before this migration has no data key and cannot be given one without their
-- password, so the migration refuses to run over existing users instead of inventing keys.
-- No deployed database exists; reset a local one (`npx prisma migrate reset`) and create
-- the first user with `npx tsx scripts/bootstrap-user.ts`.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "User") THEN
    RAISE EXCEPTION 'User rows exist without keys: reset the database, then run scripts/bootstrap-user.ts';
  END IF;
END
$$;

-- AlterTable
ALTER TABLE "User" DROP COLUMN "passwordHash",
ADD COLUMN     "authVerifierHash" BYTEA NOT NULL,
ADD COLUMN     "debugUntil" TIMESTAMP(3),
ADD COLUMN     "kdfParams" JSONB NOT NULL,
ADD COLUMN     "kdfSalt" BYTEA NOT NULL,
ADD COLUMN     "knownDeviceBlockedUntil" TIMESTAMP(3),
ADD COLUMN     "knownDeviceSignInFailures" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "passwordWrappedDataKey" BYTEA NOT NULL,
ADD COLUMN     "publicKey" BYTEA NOT NULL,
ADD COLUMN     "recoverySalt" BYTEA NOT NULL,
ADD COLUMN     "recoveryWrappedDataKey" BYTEA NOT NULL,
ADD COLUMN     "sessionEpoch" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "signInBlockedUntil" TIMESTAMP(3),
ADD COLUMN     "signInFailures" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "wrappedPrivateKey" BYTEA NOT NULL;

