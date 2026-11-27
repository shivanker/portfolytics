BEGIN;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM "PositionSnapshot" s
        LEFT JOIN "RawPayload" r ON r."id" = s."rawPayloadId"
        WHERE s."rawPayloadId" IS NOT NULL
          AND r."id" IS NULL
    ) OR EXISTS (
        SELECT 1
        FROM "CashBalanceSnapshot" s
        LEFT JOIN "RawPayload" r ON r."id" = s."rawPayloadId"
        WHERE s."rawPayloadId" IS NOT NULL
          AND r."id" IS NULL
    ) THEN
        RAISE EXCEPTION
            'Cannot enforce snapshot provenance: at least one raw payload does not exist';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM "PositionSnapshot" s
        JOIN "RawPayload" r ON r."id" = s."rawPayloadId"
        WHERE s."userId" <> r."userId"
    ) OR EXISTS (
        SELECT 1
        FROM "CashBalanceSnapshot" s
        JOIN "RawPayload" r ON r."id" = s."rawPayloadId"
        WHERE s."userId" <> r."userId"
    ) THEN
        RAISE EXCEPTION
            'Cannot enforce snapshot provenance: snapshot and raw payload ownership disagree';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM "PositionSnapshot" s
        JOIN "Account" a ON a."id" = s."accountId"
        WHERE s."userId" <> a."userId"
    ) OR EXISTS (
        SELECT 1
        FROM "CashBalanceSnapshot" s
        JOIN "Account" a ON a."id" = s."accountId"
        WHERE s."userId" <> a."userId"
    ) THEN
        RAISE EXCEPTION
            'Cannot enforce snapshot provenance: snapshot and account ownership disagree';
    END IF;
END $$;

CREATE INDEX "PositionSnapshot_rawPayloadId_idx"
    ON "PositionSnapshot"("rawPayloadId");
CREATE INDEX "CashBalanceSnapshot_rawPayloadId_idx"
    ON "CashBalanceSnapshot"("rawPayloadId");

ALTER TABLE "PositionSnapshot"
    ADD CONSTRAINT "PositionSnapshot_rawPayloadId_fkey"
    FOREIGN KEY ("rawPayloadId") REFERENCES "RawPayload"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "CashBalanceSnapshot"
    ADD CONSTRAINT "CashBalanceSnapshot_rawPayloadId_fkey"
    FOREIGN KEY ("rawPayloadId") REFERENCES "RawPayload"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

COMMIT;
