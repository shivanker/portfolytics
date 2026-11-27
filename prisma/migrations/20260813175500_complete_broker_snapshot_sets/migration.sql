BEGIN;

CREATE TABLE "BrokerSnapshotSet" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "rawPayloadId" TEXT,
    "source" "TransactionSource" NOT NULL,
    "asOf" TIMESTAMP(3) NOT NULL,
    "positionsComplete" BOOLEAN NOT NULL,
    "cashComplete" BOOLEAN NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BrokerSnapshotSet_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "PositionSnapshot" ADD COLUMN "snapshotSetId" TEXT;
ALTER TABLE "CashBalanceSnapshot" ADD COLUMN "snapshotSetId" TEXT;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM "PositionSnapshot" snapshot
        JOIN "Account" account ON account."id" = snapshot."accountId"
        LEFT JOIN "RawPayload" raw ON raw."id" = snapshot."rawPayloadId"
        WHERE snapshot."userId" <> account."userId"
           OR (
               snapshot."rawPayloadId" IS NOT NULL
               AND snapshot."userId" <> raw."userId"
           )
    ) OR EXISTS (
        SELECT 1
        FROM "CashBalanceSnapshot" snapshot
        JOIN "Account" account ON account."id" = snapshot."accountId"
        LEFT JOIN "RawPayload" raw ON raw."id" = snapshot."rawPayloadId"
        WHERE snapshot."userId" <> account."userId"
           OR (
               snapshot."rawPayloadId" IS NOT NULL
               AND snapshot."userId" <> raw."userId"
           )
    ) THEN
        RAISE EXCEPTION
            'Cannot group legacy snapshots: account, payload, and snapshot ownership disagree';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM "PositionSnapshot" snapshot
        JOIN "RawPayload" raw ON raw."id" = snapshot."rawPayloadId"
        WHERE snapshot."rawPayloadId" IS NOT NULL
          AND raw."kind" <> CASE snapshot."source"
              WHEN 'CSV'::"TransactionSource" THEN 'CSV_TEXT'::"RawPayloadKind"
              WHEN 'MANUAL'::"TransactionSource" THEN 'MANUAL_JSON'::"RawPayloadKind"
              WHEN 'SNAPTRADE'::"TransactionSource" THEN 'API_JSON'::"RawPayloadKind"
          END
    ) OR EXISTS (
        SELECT 1
        FROM "CashBalanceSnapshot" snapshot
        JOIN "RawPayload" raw ON raw."id" = snapshot."rawPayloadId"
        WHERE snapshot."rawPayloadId" IS NOT NULL
          AND raw."kind" <> CASE snapshot."source"
              WHEN 'CSV'::"TransactionSource" THEN 'CSV_TEXT'::"RawPayloadKind"
              WHEN 'MANUAL'::"TransactionSource" THEN 'MANUAL_JSON'::"RawPayloadKind"
              WHEN 'SNAPTRADE'::"TransactionSource" THEN 'API_JSON'::"RawPayloadKind"
          END
    ) THEN
        RAISE EXCEPTION
            'Cannot group legacy snapshots: source and raw payload kind disagree';
    END IF;
END $$;

CREATE TEMP TABLE "_LegacySnapshotSetMap" (
    "id" TEXT PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "rawPayloadId" TEXT,
    "source" "TransactionSource" NOT NULL,
    "asOf" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL
) ON COMMIT DROP;

INSERT INTO "_LegacySnapshotSetMap" (
    "id",
    "userId",
    "accountId",
    "rawPayloadId",
    "source",
    "asOf",
    "createdAt"
)
SELECT
    'legacy-' || md5(jsonb_build_array(
        legacy."userId",
        legacy."accountId",
        legacy."rawPayloadId",
        legacy."source"::text,
        legacy."asOf"
    )::text),
    legacy."userId",
    legacy."accountId",
    legacy."rawPayloadId",
    legacy."source",
    legacy."asOf",
    MIN(legacy."createdAt")
FROM (
    SELECT "userId", "accountId", "rawPayloadId", "source", "asOf", "createdAt"
    FROM "PositionSnapshot"
    UNION ALL
    SELECT "userId", "accountId", "rawPayloadId", "source", "asOf", "createdAt"
    FROM "CashBalanceSnapshot"
) legacy
GROUP BY
    legacy."userId",
    legacy."accountId",
    legacy."rawPayloadId",
    legacy."source",
    legacy."asOf";

-- Legacy rows have no trustworthy completeness marker, so these sets remain partial and
-- are intentionally ignored by complete-set reconciliation.
INSERT INTO "BrokerSnapshotSet" (
    "id",
    "userId",
    "accountId",
    "rawPayloadId",
    "source",
    "asOf",
    "positionsComplete",
    "cashComplete",
    "createdAt"
)
SELECT
    "id",
    "userId",
    "accountId",
    "rawPayloadId",
    "source",
    "asOf",
    false,
    false,
    "createdAt"
FROM "_LegacySnapshotSetMap";

UPDATE "PositionSnapshot" snapshot
SET "snapshotSetId" = mapping."id"
FROM "_LegacySnapshotSetMap" mapping
WHERE snapshot."userId" = mapping."userId"
  AND snapshot."accountId" = mapping."accountId"
  AND snapshot."rawPayloadId" IS NOT DISTINCT FROM mapping."rawPayloadId"
  AND snapshot."source" = mapping."source"
  AND snapshot."asOf" = mapping."asOf";

UPDATE "CashBalanceSnapshot" snapshot
SET "snapshotSetId" = mapping."id"
FROM "_LegacySnapshotSetMap" mapping
WHERE snapshot."userId" = mapping."userId"
  AND snapshot."accountId" = mapping."accountId"
  AND snapshot."rawPayloadId" IS NOT DISTINCT FROM mapping."rawPayloadId"
  AND snapshot."source" = mapping."source"
  AND snapshot."asOf" = mapping."asOf";

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM "PositionSnapshot" WHERE "snapshotSetId" IS NULL
    ) OR EXISTS (
        SELECT 1 FROM "CashBalanceSnapshot" WHERE "snapshotSetId" IS NULL
    ) THEN
        RAISE EXCEPTION 'Could not assign every legacy snapshot to a snapshot set';
    END IF;
END $$;

ALTER TABLE "PositionSnapshot" ALTER COLUMN "snapshotSetId" SET NOT NULL;
ALTER TABLE "CashBalanceSnapshot" ALTER COLUMN "snapshotSetId" SET NOT NULL;

DROP INDEX "PositionSnapshot_accountId_instrumentId_asOf_source_key";
DROP INDEX "PositionSnapshot_userId_asOf_idx";
DROP INDEX "PositionSnapshot_rawPayloadId_idx";
DROP INDEX "CashBalanceSnapshot_accountId_currency_asOf_source_key";
DROP INDEX "CashBalanceSnapshot_userId_asOf_idx";
DROP INDEX "CashBalanceSnapshot_rawPayloadId_idx";

ALTER TABLE "PositionSnapshot" DROP CONSTRAINT "PositionSnapshot_userId_fkey";
ALTER TABLE "PositionSnapshot" DROP CONSTRAINT "PositionSnapshot_accountId_fkey";
ALTER TABLE "PositionSnapshot" DROP CONSTRAINT "PositionSnapshot_rawPayloadId_fkey";
ALTER TABLE "PositionSnapshot" DROP CONSTRAINT "PositionSnapshot_instrumentId_fkey";
ALTER TABLE "CashBalanceSnapshot" DROP CONSTRAINT "CashBalanceSnapshot_userId_fkey";
ALTER TABLE "CashBalanceSnapshot" DROP CONSTRAINT "CashBalanceSnapshot_accountId_fkey";
ALTER TABLE "CashBalanceSnapshot" DROP CONSTRAINT "CashBalanceSnapshot_rawPayloadId_fkey";

ALTER TABLE "PositionSnapshot"
    DROP COLUMN "userId",
    DROP COLUMN "accountId",
    DROP COLUMN "asOf",
    DROP COLUMN "source",
    DROP COLUMN "rawPayloadId";
ALTER TABLE "CashBalanceSnapshot"
    DROP COLUMN "userId",
    DROP COLUMN "accountId",
    DROP COLUMN "asOf",
    DROP COLUMN "source",
    DROP COLUMN "rawPayloadId";

ALTER TABLE "PositionSnapshot"
    ADD CONSTRAINT "PositionSnapshot_instrumentId_fkey"
    FOREIGN KEY ("instrumentId") REFERENCES "Instrument"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE UNIQUE INDEX "Account_id_userId_key"
    ON "Account"("id", "userId");
CREATE UNIQUE INDEX "BrokerSnapshotSet_rawPayloadId_accountId_source_asOf_key"
    ON "BrokerSnapshotSet"("rawPayloadId", "accountId", "source", "asOf");
CREATE INDEX "BrokerSnapshotSet_userId_positionsComplete_accountId_asOf_idx"
    ON "BrokerSnapshotSet"("userId", "positionsComplete", "accountId", "asOf");
CREATE INDEX "BrokerSnapshotSet_userId_cashComplete_accountId_asOf_idx"
    ON "BrokerSnapshotSet"("userId", "cashComplete", "accountId", "asOf");
CREATE UNIQUE INDEX "PositionSnapshot_snapshotSetId_instrumentId_key"
    ON "PositionSnapshot"("snapshotSetId", "instrumentId");
CREATE UNIQUE INDEX "CashBalanceSnapshot_snapshotSetId_currency_key"
    ON "CashBalanceSnapshot"("snapshotSetId", "currency");

ALTER TABLE "BrokerSnapshotSet"
    ADD CONSTRAINT "BrokerSnapshotSet_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BrokerSnapshotSet"
    ADD CONSTRAINT "BrokerSnapshotSet_accountId_userId_fkey"
    FOREIGN KEY ("accountId", "userId") REFERENCES "Account"("id", "userId")
    ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BrokerSnapshotSet"
    ADD CONSTRAINT "BrokerSnapshotSet_rawPayloadId_fkey"
    FOREIGN KEY ("rawPayloadId") REFERENCES "RawPayload"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PositionSnapshot"
    ADD CONSTRAINT "PositionSnapshot_snapshotSetId_fkey"
    FOREIGN KEY ("snapshotSetId") REFERENCES "BrokerSnapshotSet"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CashBalanceSnapshot"
    ADD CONSTRAINT "CashBalanceSnapshot_snapshotSetId_fkey"
    FOREIGN KEY ("snapshotSetId") REFERENCES "BrokerSnapshotSet"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
