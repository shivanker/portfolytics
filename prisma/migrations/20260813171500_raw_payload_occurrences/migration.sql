BEGIN;

-- RawPayload now represents one immutable ingestion occurrence. Identical bytes may occur
-- more than once, so the content hash is an index rather than an occurrence identity.
DROP INDEX "RawPayload_userId_sha256_key";

ALTER TABLE "ImportBatch" ADD COLUMN "rawPayloadId" TEXT;

-- Work out the one recoverable raw occurrence for each legacy batch. A batch may still own
-- the old inverse relation, or its committed transactions may retain the relation after a
-- later identical upload reparented the raw row.
CREATE TEMP TABLE "_ImportBatchPayloadBackfill" ON COMMIT DROP AS
SELECT
    b."id" AS "batchId",
    direct."rawPayloadId" AS "directRawPayloadId",
    direct."candidateCount" AS "directCandidateCount",
    transaction_raw."rawPayloadId" AS "transactionRawPayloadId",
    transaction_raw."candidateCount" AS "transactionCandidateCount",
    (transaction_raw."rawPayloadId" IS NOT NULL) AS "hasTransactionCandidate",
    COALESCE(transaction_raw."rawPayloadId", direct."rawPayloadId") AS "candidateRawPayloadId",
    NULL::TEXT AS "assignedRawPayloadId"
FROM "ImportBatch" b
LEFT JOIN LATERAL (
    SELECT
        MIN(r."id") AS "rawPayloadId",
        COUNT(*) AS "candidateCount"
    FROM "RawPayload" r
    WHERE r."importBatchId" = b."id"
) direct ON TRUE
LEFT JOIN LATERAL (
    SELECT
        MIN(t."rawPayloadId") AS "rawPayloadId",
        COUNT(DISTINCT t."rawPayloadId") AS "candidateCount"
    FROM "Transaction" t
    WHERE t."importBatchId" = b."id"
      AND t."rawPayloadId" IS NOT NULL
) transaction_raw ON TRUE;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM "_ImportBatchPayloadBackfill"
        WHERE "candidateRawPayloadId" IS NULL
    ) THEN
        RAISE EXCEPTION
            'Cannot migrate import provenance: at least one batch has no recoverable raw payload';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM "_ImportBatchPayloadBackfill"
        WHERE "directCandidateCount" > 1
    ) THEN
        RAISE EXCEPTION
            'Cannot migrate import provenance: a batch owns multiple direct raw payloads';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM "_ImportBatchPayloadBackfill"
        WHERE "transactionCandidateCount" > 1
    ) THEN
        RAISE EXCEPTION
            'Cannot migrate import provenance: a batch references multiple transaction payloads';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM "_ImportBatchPayloadBackfill"
        WHERE "directRawPayloadId" IS NOT NULL
          AND "transactionRawPayloadId" IS NOT NULL
          AND "directRawPayloadId" <> "transactionRawPayloadId"
    ) THEN
        RAISE EXCEPTION
            'Cannot migrate import provenance: direct and transaction payload evidence disagree';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM "_ImportBatchPayloadBackfill" m
        JOIN "ImportBatch" b ON b."id" = m."batchId"
        JOIN "RawPayload" r ON r."id" = m."candidateRawPayloadId"
        WHERE r."userId" <> b."userId"
           OR r."connectionId" IS DISTINCT FROM b."connectionId"
           OR r."syncRunId" IS NOT NULL
           OR (b."source" = 'CSV' AND r."kind" <> 'CSV_TEXT')
           OR (b."source" = 'MANUAL' AND r."kind" <> 'MANUAL_JSON')
           OR (b."source" = 'SNAPTRADE' AND r."kind" <> 'API_JSON')
    ) THEN
        RAISE EXCEPTION
            'Cannot migrate import provenance: payload ownership or source context is inconsistent';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM "Transaction" t
        JOIN "ImportBatch" b ON b."id" = t."importBatchId"
        WHERE t."userId" <> b."userId"
    ) THEN
        RAISE EXCEPTION
            'Cannot migrate import provenance: transaction and batch ownership disagree';
    END IF;
END $$;

-- Prefer keeping the original occurrence with the batch whose transactions reference it.
-- Any other batch that historically reused the row receives a cloned occurrence.
WITH ranked AS (
    SELECT
        m."batchId",
        m."candidateRawPayloadId",
        ROW_NUMBER() OVER (
            PARTITION BY m."candidateRawPayloadId"
            ORDER BY m."hasTransactionCandidate" DESC, b."createdAt", b."id"
        ) AS occurrence_rank
    FROM "_ImportBatchPayloadBackfill" m
    JOIN "ImportBatch" b ON b."id" = m."batchId"
)
UPDATE "_ImportBatchPayloadBackfill" m
SET "assignedRawPayloadId" = CASE
    WHEN ranked.occurrence_rank = 1 THEN ranked."candidateRawPayloadId"
    ELSE ranked."candidateRawPayloadId" || '_import_' || SUBSTRING(MD5(ranked."batchId") FROM 1 FOR 12)
END
FROM ranked
WHERE ranked."batchId" = m."batchId";

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM "_ImportBatchPayloadBackfill" m
        JOIN "RawPayload" r ON r."id" = m."assignedRawPayloadId"
        WHERE m."assignedRawPayloadId" <> m."candidateRawPayloadId"
    ) THEN
        RAISE EXCEPTION
            'Cannot migrate import provenance: generated occurrence identifier already exists';
    END IF;
END $$;

INSERT INTO "RawPayload" (
    "id",
    "userId",
    "connectionId",
    "importBatchId",
    "syncRunId",
    "kind",
    "provider",
    "sourceRef",
    "sha256",
    "content",
    "metadata",
    "replayStatus",
    "errorMessage",
    "createdAt"
)
SELECT
    m."assignedRawPayloadId",
    r."userId",
    r."connectionId",
    NULL,
    NULL,
    r."kind",
    r."provider",
    COALESCE(b."filename", r."sourceRef"),
    r."sha256",
    r."content",
    CASE
        WHEN b."filename" IS NULL THEN r."metadata"
        WHEN JSONB_TYPEOF(r."metadata") = 'object'
            THEN r."metadata" || JSONB_BUILD_OBJECT('filename', b."filename")
        ELSE JSONB_BUILD_OBJECT('filename', b."filename")
    END,
    r."replayStatus",
    r."errorMessage",
    b."createdAt"
FROM "_ImportBatchPayloadBackfill" m
JOIN "ImportBatch" b ON b."id" = m."batchId"
JOIN "RawPayload" r ON r."id" = m."candidateRawPayloadId"
WHERE m."assignedRawPayloadId" <> m."candidateRawPayloadId";

-- Repair occurrence-specific filename metadata on the original row as well.
UPDATE "RawPayload" r
SET
    "sourceRef" = COALESCE(b."filename", r."sourceRef"),
    "metadata" = CASE
        WHEN b."filename" IS NULL THEN r."metadata"
        WHEN JSONB_TYPEOF(r."metadata") = 'object'
            THEN r."metadata" || JSONB_BUILD_OBJECT('filename', b."filename")
        ELSE JSONB_BUILD_OBJECT('filename', b."filename")
    END
FROM "_ImportBatchPayloadBackfill" m
JOIN "ImportBatch" b ON b."id" = m."batchId"
WHERE r."id" = m."candidateRawPayloadId"
  AND m."assignedRawPayloadId" = m."candidateRawPayloadId";

UPDATE "ImportBatch" b
SET "rawPayloadId" = m."assignedRawPayloadId"
FROM "_ImportBatchPayloadBackfill" m
WHERE b."id" = m."batchId";

-- A normalized transaction from an import must point to that import's occurrence.
UPDATE "Transaction" t
SET "rawPayloadId" = b."rawPayloadId"
FROM "ImportBatch" b
WHERE t."importBatchId" = b."id"
  AND t."rawPayloadId" IS DISTINCT FROM b."rawPayloadId";

ALTER TABLE "ImportBatch" ALTER COLUMN "rawPayloadId" SET NOT NULL;

CREATE UNIQUE INDEX "ImportBatch_rawPayloadId_key" ON "ImportBatch"("rawPayloadId");
CREATE INDEX "RawPayload_userId_sha256_idx" ON "RawPayload"("userId", "sha256");

ALTER TABLE "ImportBatch"
    ADD CONSTRAINT "ImportBatch_rawPayloadId_fkey"
    FOREIGN KEY ("rawPayloadId") REFERENCES "RawPayload"("id")
    ON DELETE NO ACTION ON UPDATE CASCADE;

ALTER TABLE "RawPayload" DROP CONSTRAINT "RawPayload_importBatchId_fkey";
ALTER TABLE "RawPayload" DROP COLUMN "importBatchId";

COMMIT;
