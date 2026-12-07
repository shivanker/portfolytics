-- The last release of today's application (v1-final; docs/simplification/IMPLEMENTATION.md R1
-- and R2). Adds two nullable columns and nothing else, so it can run before the code that uses
-- them goes live, and after a rollback of that code the columns are ignored: a release from
-- before it selects neither, so it reads, exports, and writes every row as it did.

-- R1: the UTC offset a set of broker evidence stated its as-of time in, sealed by the
-- broker-evidence repository (`{ offsetMinutes }`). Null for every set stored before.
ALTER TABLE "BrokerSnapshotSet" ADD COLUMN "statedOffset" BYTEA;

-- R2: when the user's records moved to the new application. While it is set, this release
-- refuses every write of the user's private rows (src/lib/security/move-lock.ts).
ALTER TABLE "User" ADD COLUMN "docMigratedAt" TIMESTAMPTZ(3);
