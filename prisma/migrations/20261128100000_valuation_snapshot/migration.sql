-- CreateTable
CREATE TABLE "ValuationSnapshot" (
    "userId" TEXT NOT NULL,
    "buildId" TEXT,
    "engineVersion" INTEGER,
    "inputsHash" TEXT,
    "baseCurrency" TEXT,
    "timeZone" TEXT,
    "fromDate" DATE,
    "toDate" DATE,
    "latestPriceDate" DATE,
    "buildStartedAt" TIMESTAMP(3),
    "builtAt" TIMESTAMP(3),
    "durationMs" INTEGER,
    "computeMs" INTEGER,
    "summary" BYTEA,
    "accountDays" BYTEA,
    "positionDays" BYTEA,
    "pendingBuildId" TEXT,
    "buildingSince" TIMESTAMP(3),
    "lastFailedAt" TIMESTAMP(3),

    CONSTRAINT "ValuationSnapshot_pkey" PRIMARY KEY ("userId")
);

-- AddForeignKey
ALTER TABLE "ValuationSnapshot" ADD CONSTRAINT "ValuationSnapshot_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

