-- The debug window carries a keyed tag over the user id and its end (docs/PRIVACY_MODEL.md
-- "Debug mode"). A window stored before the tag existed cannot be verified, so it is closed.
ALTER TABLE "User" ADD COLUMN "debugTag" TEXT;
UPDATE "User" SET "debugUntil" = NULL WHERE "debugUntil" IS NOT NULL;
