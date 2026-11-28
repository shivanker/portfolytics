-- DropForeignKey
ALTER TABLE "PortfolioDay" DROP CONSTRAINT "PortfolioDay_accountId_fkey";

-- DropForeignKey
ALTER TABLE "PortfolioDay" DROP CONSTRAINT "PortfolioDay_runId_fkey";

-- DropForeignKey
ALTER TABLE "PositionDay" DROP CONSTRAINT "PositionDay_accountId_fkey";

-- DropForeignKey
ALTER TABLE "PositionDay" DROP CONSTRAINT "PositionDay_instrumentId_fkey";

-- DropForeignKey
ALTER TABLE "PositionDay" DROP CONSTRAINT "PositionDay_runId_fkey";

-- DropForeignKey
ALTER TABLE "ValuationIssue" DROP CONSTRAINT "ValuationIssue_instrumentId_fkey";

-- DropForeignKey
ALTER TABLE "ValuationIssue" DROP CONSTRAINT "ValuationIssue_runId_fkey";

-- DropForeignKey
ALTER TABLE "ValuationRun" DROP CONSTRAINT "ValuationRun_userId_fkey";

-- DropForeignKey
ALTER TABLE "ValuationState" DROP CONSTRAINT "ValuationState_activeRunId_fkey";

-- DropForeignKey
ALTER TABLE "ValuationState" DROP CONSTRAINT "ValuationState_userId_fkey";

-- DropTable
DROP TABLE "PortfolioDay";

-- DropTable
DROP TABLE "PositionDay";

-- DropTable
DROP TABLE "ValuationIssue";

-- DropTable
DROP TABLE "ValuationRun";

-- DropTable
DROP TABLE "ValuationState";

-- DropEnum
DROP TYPE "PriceSource";

-- DropEnum
DROP TYPE "ValuationRunStatus";

