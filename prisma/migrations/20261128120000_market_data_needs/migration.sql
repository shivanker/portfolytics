-- AlterTable
ALTER TABLE "InstrumentMarketLink" ADD COLUMN     "neededFrom" DATE;

-- CreateTable
CREATE TABLE "FxCurrencyNeed" (
    "currency" TEXT NOT NULL,
    "neededFrom" DATE NOT NULL,

    CONSTRAINT "FxCurrencyNeed_pkey" PRIMARY KEY ("currency")
);

