-- Rows of an uploaded file that the parser could not support are counted on the batch; the
-- rows themselves, with their reasons, are sealed in the batch's payload.
ALTER TABLE "ImportBatch" ADD COLUMN "heldOutCount" INTEGER NOT NULL DEFAULT 0;
