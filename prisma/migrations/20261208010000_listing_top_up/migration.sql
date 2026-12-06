-- The shared minimum gap between page-open price top-ups (WP30; docs/PLAN.md "WP30").
-- Additive and nullable: the code it replaces never reads the column, so it can run before that
-- code goes live, and after a rollback of the code the column is ignored.

-- AlterTable
ALTER TABLE "MarketSymbol" ADD COLUMN "lastTopUpAt" TIMESTAMP(3);
