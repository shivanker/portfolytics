ALTER TABLE "ReconciliationItem"
    ADD COLUMN "brokerSnapshotSetId" TEXT;

CREATE INDEX "ReconciliationItem_brokerSnapshotSetId_idx"
    ON "ReconciliationItem"("brokerSnapshotSetId");

ALTER TABLE "ReconciliationItem"
    ADD CONSTRAINT "ReconciliationItem_brokerSnapshotSetId_fkey"
    FOREIGN KEY ("brokerSnapshotSetId") REFERENCES "BrokerSnapshotSet"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
