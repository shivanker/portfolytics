-- WP5a: RawPayload moves to sealed content, a sealed payload, and a content-identity blind
-- index (src/lib/vault/repos/raw-payloads.ts). Existing rows cannot be encrypted without their
-- owners' keys, so the migration refuses to run over them; reset a local database instead.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "RawPayload") THEN
    RAISE EXCEPTION 'RawPayload rows exist in plaintext: reset the database before encrypting raw payloads';
  END IF;
END
$$;

-- DropIndex
DROP INDEX "RawPayload_userId_provider_createdAt_idx";

-- DropIndex
DROP INDEX "RawPayload_userId_sha256_idx";

-- AlterTable
ALTER TABLE "RawPayload" DROP COLUMN "metadata",
DROP COLUMN "provider",
DROP COLUMN "sha256",
DROP COLUMN "sourceRef",
ADD COLUMN     "contentIndex" TEXT NOT NULL,
ADD COLUMN     "payload" BYTEA NOT NULL,
ADD COLUMN     "sizeBytes" INTEGER NOT NULL,
DROP COLUMN "content",
ADD COLUMN     "content" BYTEA NOT NULL,
DROP COLUMN "errorMessage",
ADD COLUMN     "errorMessage" BYTEA;

-- CreateIndex
CREATE INDEX "RawPayload_userId_createdAt_idx" ON "RawPayload"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "RawPayload_userId_contentIndex_idx" ON "RawPayload"("userId", "contentIndex");

