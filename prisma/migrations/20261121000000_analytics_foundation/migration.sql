-- Analytics v1 foundation (docs/analytics/TECH_PLAN.md section 1). Additive only: new enums,
-- new tables, and seeded benchmark reference rows. No existing table or column changes.

-- CreateEnum
CREATE TYPE "MarketSymbolStatus" AS ENUM ('ACTIVE', 'NOT_FOUND', 'FAILING', 'DISABLED');

-- CreateEnum
CREATE TYPE "MarketLinkStatus" AS ENUM ('RESOLVED', 'RESOLVED_UNVERIFIED', 'MANUAL', 'NO_MARKET_DATA', 'UNRESOLVED', 'PRICE_CHECK_FAILED');

-- CreateEnum
CREATE TYPE "MarketDataFetchOutcome" AS ENUM ('OK', 'NOT_FOUND', 'RATE_LIMITED', 'HTTP_ERROR', 'NETWORK_ERROR', 'PARSE_ERROR');

-- CreateEnum
CREATE TYPE "ValuationRunStatus" AS ENUM ('RUNNING', 'SUCCEEDED', 'FAILED');

-- CreateEnum
CREATE TYPE "PriceSource" AS ENUM ('MARKET', 'MARKET_STALE', 'BROKER_SNAPSHOT', 'TRADE_INTERPOLATED', 'TRADE_CARRIED', 'UNPRICED');

-- CreateTable
CREATE TABLE "MarketSymbol" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "quoteCurrency" TEXT,
    "providerCurrencyRaw" TEXT,
    "currencyInferred" BOOLEAN NOT NULL DEFAULT false,
    "exchangeName" TEXT,
    "exchangeTimezone" TEXT,
    "instrumentType" TEXT,
    "status" "MarketSymbolStatus" NOT NULL DEFAULT 'ACTIVE',
    "historyFrom" DATE,
    "historyTo" DATE,
    "lastFetchedAt" TIMESTAMP(3),
    "lastSuccessAt" TIMESTAMP(3),
    "lastFullFetchAt" TIMESTAMP(3),
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "lastError" TEXT,
    "lastChangedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MarketSymbol_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MarketPrice" (
    "marketSymbolId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "close" DECIMAL(24,10) NOT NULL,
    "fetchId" TEXT,
    "fetchedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MarketPrice_pkey" PRIMARY KEY ("marketSymbolId","date")
);

-- CreateTable
CREATE TABLE "MarketSplit" (
    "marketSymbolId" TEXT NOT NULL,
    "exDate" DATE NOT NULL,
    "numerator" DECIMAL(24,10) NOT NULL,
    "denominator" DECIMAL(24,10) NOT NULL,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "fetchId" TEXT,

    CONSTRAINT "MarketSplit_pkey" PRIMARY KEY ("marketSymbolId","exDate")
);

-- CreateTable
CREATE TABLE "FxRate" (
    "source" TEXT NOT NULL,
    "base" TEXT NOT NULL,
    "quote" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "rate" DECIMAL(24,10) NOT NULL,
    "fetchId" TEXT,
    "fetchedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FxRate_pkey" PRIMARY KEY ("source","base","quote","date")
);

-- CreateTable
CREATE TABLE "InstrumentMarketLink" (
    "instrumentId" TEXT NOT NULL,
    "marketSymbolId" TEXT,
    "status" "MarketLinkStatus" NOT NULL,
    "method" TEXT,
    "candidates" JSONB NOT NULL,
    "priceCheck" JSONB,
    "providerHints" JSONB,
    "manualByUserId" TEXT,
    "note" TEXT,
    "checkedAt" TIMESTAMP(3) NOT NULL,
    "nextAttemptAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InstrumentMarketLink_pkey" PRIMARY KEY ("instrumentId")
);

-- CreateTable
CREATE TABLE "Benchmark" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "marketSymbolId" TEXT NOT NULL,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Benchmark_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MarketDataFetch" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "marketSymbolId" TEXT,
    "requestKey" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "isFullHistory" BOOLEAN NOT NULL DEFAULT false,
    "httpStatus" INTEGER,
    "outcome" "MarketDataFetchOutcome" NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "durationMs" INTEGER NOT NULL,
    "responseSha256" TEXT,
    "responseGzip" BYTEA,
    "responseBytes" INTEGER,
    "rowsWritten" INTEGER NOT NULL DEFAULT 0,
    "report" JSONB,
    "errorMessage" TEXT,

    CONSTRAINT "MarketDataFetch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UserInstrumentClassification" (
    "userId" TEXT NOT NULL,
    "instrumentId" TEXT NOT NULL,
    "assetClass" TEXT,
    "vehicle" TEXT,
    "sector" TEXT,
    "region" TEXT,
    "country" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UserInstrumentClassification_pkey" PRIMARY KEY ("userId","instrumentId")
);

-- CreateTable
CREATE TABLE "UserAnalyticsSettings" (
    "userId" TEXT NOT NULL,
    "timeZone" TEXT NOT NULL DEFAULT 'Europe/London',
    "defaultBenchmarkId" TEXT,
    "concentrationThreshold" DECIMAL(9,6) NOT NULL DEFAULT 0.10,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UserAnalyticsSettings_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "ValuationRun" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" "ValuationRunStatus" NOT NULL DEFAULT 'RUNNING',
    "inputsHash" TEXT NOT NULL,
    "engineVersion" INTEGER NOT NULL,
    "baseCurrency" TEXT NOT NULL,
    "timeZone" TEXT NOT NULL,
    "fromDate" DATE,
    "toDate" DATE,
    "latestPriceDate" DATE,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "durationMs" INTEGER,
    "stats" JSONB,
    "errorMessage" TEXT,

    CONSTRAINT "ValuationRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ValuationState" (
    "userId" TEXT NOT NULL,
    "activeRunId" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ValuationState_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "PortfolioDay" (
    "runId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "userId" TEXT NOT NULL,
    "holdingsValue" DECIMAL(36,12) NOT NULL,
    "cashValue" DECIMAL(36,12) NOT NULL,
    "totalValue" DECIMAL(36,12) NOT NULL,
    "deposits" DECIMAL(36,12) NOT NULL,
    "withdrawals" DECIMAL(36,12) NOT NULL,
    "externalFlow" DECIMAL(36,12) NOT NULL,
    "dividends" DECIMAL(36,12) NOT NULL,
    "interest" DECIMAL(36,12) NOT NULL,
    "fees" DECIMAL(36,12) NOT NULL,
    "fxEffect" DECIMAL(36,12) NOT NULL,
    "realisedGain" DECIMAL(36,12) NOT NULL,
    "costBasis" DECIMAL(36,12) NOT NULL,
    "marketPricedValue" DECIMAL(36,12) NOT NULL,
    "unpricedPositions" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "PortfolioDay_pkey" PRIMARY KEY ("runId","accountId","date")
);

-- CreateTable
CREATE TABLE "PositionDay" (
    "runId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "instrumentId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "userId" TEXT NOT NULL,
    "quantity" DECIMAL(36,12) NOT NULL,
    "price" DECIMAL(24,10),
    "priceCurrency" TEXT,
    "priceDate" DATE,
    "priceSource" "PriceSource" NOT NULL,
    "fxRate" DECIMAL(24,10),
    "value" DECIMAL(36,12) NOT NULL,
    "tradeCash" DECIMAL(36,12) NOT NULL,
    "income" DECIMAL(36,12) NOT NULL,
    "fees" DECIMAL(36,12) NOT NULL,
    "fxEffect" DECIMAL(36,12) NOT NULL,
    "realisedGain" DECIMAL(36,12) NOT NULL,
    "costBasis" DECIMAL(36,12) NOT NULL,
    "inKindFlow" DECIMAL(36,12) NOT NULL,

    CONSTRAINT "PositionDay_pkey" PRIMARY KEY ("runId","accountId","instrumentId","date")
);

-- CreateTable
CREATE TABLE "ValuationIssue" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "accountId" TEXT,
    "instrumentId" TEXT,
    "date" DATE,
    "detail" JSONB NOT NULL,

    CONSTRAINT "ValuationIssue_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MarketSymbol_status_nextAttemptAt_idx" ON "MarketSymbol"("status", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "MarketSymbol_provider_symbol_key" ON "MarketSymbol"("provider", "symbol");

-- CreateIndex
CREATE INDEX "FxRate_quote_date_idx" ON "FxRate"("quote", "date");

-- CreateIndex
CREATE INDEX "InstrumentMarketLink_status_nextAttemptAt_idx" ON "InstrumentMarketLink"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "InstrumentMarketLink_marketSymbolId_idx" ON "InstrumentMarketLink"("marketSymbolId");

-- CreateIndex
CREATE UNIQUE INDEX "Benchmark_code_key" ON "Benchmark"("code");

-- CreateIndex
CREATE INDEX "MarketDataFetch_provider_startedAt_idx" ON "MarketDataFetch"("provider", "startedAt");

-- CreateIndex
CREATE INDEX "MarketDataFetch_marketSymbolId_startedAt_idx" ON "MarketDataFetch"("marketSymbolId", "startedAt");

-- CreateIndex
CREATE INDEX "ValuationRun_userId_status_startedAt_idx" ON "ValuationRun"("userId", "status", "startedAt");

-- CreateIndex
CREATE UNIQUE INDEX "ValuationState_activeRunId_key" ON "ValuationState"("activeRunId");

-- CreateIndex
CREATE INDEX "PortfolioDay_userId_runId_date_idx" ON "PortfolioDay"("userId", "runId", "date");

-- CreateIndex
CREATE INDEX "PositionDay_runId_date_idx" ON "PositionDay"("runId", "date");

-- CreateIndex
CREATE INDEX "PositionDay_runId_instrumentId_date_idx" ON "PositionDay"("runId", "instrumentId", "date");

-- CreateIndex
CREATE INDEX "ValuationIssue_runId_kind_idx" ON "ValuationIssue"("runId", "kind");

-- AddForeignKey
ALTER TABLE "MarketPrice" ADD CONSTRAINT "MarketPrice_marketSymbolId_fkey" FOREIGN KEY ("marketSymbolId") REFERENCES "MarketSymbol"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MarketPrice" ADD CONSTRAINT "MarketPrice_fetchId_fkey" FOREIGN KEY ("fetchId") REFERENCES "MarketDataFetch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MarketSplit" ADD CONSTRAINT "MarketSplit_marketSymbolId_fkey" FOREIGN KEY ("marketSymbolId") REFERENCES "MarketSymbol"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MarketSplit" ADD CONSTRAINT "MarketSplit_fetchId_fkey" FOREIGN KEY ("fetchId") REFERENCES "MarketDataFetch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FxRate" ADD CONSTRAINT "FxRate_fetchId_fkey" FOREIGN KEY ("fetchId") REFERENCES "MarketDataFetch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstrumentMarketLink" ADD CONSTRAINT "InstrumentMarketLink_instrumentId_fkey" FOREIGN KEY ("instrumentId") REFERENCES "Instrument"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstrumentMarketLink" ADD CONSTRAINT "InstrumentMarketLink_marketSymbolId_fkey" FOREIGN KEY ("marketSymbolId") REFERENCES "MarketSymbol"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Benchmark" ADD CONSTRAINT "Benchmark_marketSymbolId_fkey" FOREIGN KEY ("marketSymbolId") REFERENCES "MarketSymbol"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MarketDataFetch" ADD CONSTRAINT "MarketDataFetch_marketSymbolId_fkey" FOREIGN KEY ("marketSymbolId") REFERENCES "MarketSymbol"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserInstrumentClassification" ADD CONSTRAINT "UserInstrumentClassification_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserInstrumentClassification" ADD CONSTRAINT "UserInstrumentClassification_instrumentId_fkey" FOREIGN KEY ("instrumentId") REFERENCES "Instrument"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserAnalyticsSettings" ADD CONSTRAINT "UserAnalyticsSettings_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ValuationRun" ADD CONSTRAINT "ValuationRun_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ValuationState" ADD CONSTRAINT "ValuationState_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ValuationState" ADD CONSTRAINT "ValuationState_activeRunId_fkey" FOREIGN KEY ("activeRunId") REFERENCES "ValuationRun"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PortfolioDay" ADD CONSTRAINT "PortfolioDay_runId_fkey" FOREIGN KEY ("runId") REFERENCES "ValuationRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PortfolioDay" ADD CONSTRAINT "PortfolioDay_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PositionDay" ADD CONSTRAINT "PositionDay_runId_fkey" FOREIGN KEY ("runId") REFERENCES "ValuationRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PositionDay" ADD CONSTRAINT "PositionDay_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PositionDay" ADD CONSTRAINT "PositionDay_instrumentId_fkey" FOREIGN KEY ("instrumentId") REFERENCES "Instrument"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ValuationIssue" ADD CONSTRAINT "ValuationIssue_runId_fkey" FOREIGN KEY ("runId") REFERENCES "ValuationRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ValuationIssue" ADD CONSTRAINT "ValuationIssue_instrumentId_fkey" FOREIGN KEY ("instrumentId") REFERENCES "Instrument"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- At most one RUNNING valuation build per user. Prisma cannot model partial indexes, so
-- this index is maintained here by hand; a unique violation on insert means "BUSY".
CREATE UNIQUE INDEX "ValuationRun_one_running_per_user" ON "ValuationRun"("userId") WHERE "status" = 'RUNNING';

-- Seeded benchmark listings (shared reference data, deterministic ids). They start ACTIVE
-- with null currency; the first market-data refresh fills currency and history. An
-- instrument that links to the same Yahoo symbol shares the listing row.
INSERT INTO "MarketSymbol" ("id", "provider", "symbol", "status", "lastChangedAt", "createdAt", "updatedAt")
VALUES
    ('mkt_yahoo_VWRP_L', 'yahoo', 'VWRP.L', 'ACTIVE', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
    ('mkt_yahoo_VUAG_L', 'yahoo', 'VUAG.L', 'ACTIVE', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
    ('mkt_yahoo_VUKG_L', 'yahoo', 'VUKG.L', 'ACTIVE', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
    ('mkt_yahoo_CNX1_L', 'yahoo', 'CNX1.L', 'ACTIVE', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("provider", "symbol") DO NOTHING;

INSERT INTO "Benchmark" ("id", "code", "name", "marketSymbolId", "isDefault", "sortOrder", "createdAt")
VALUES
    ('bm_ftse_all_world', 'FTSE_ALL_WORLD', 'FTSE All-World (VWRP)', 'mkt_yahoo_VWRP_L', true, 0, CURRENT_TIMESTAMP),
    ('bm_sp500', 'SP500', 'S&P 500 (VUAG)', 'mkt_yahoo_VUAG_L', false, 1, CURRENT_TIMESTAMP),
    ('bm_ftse100', 'FTSE100', 'FTSE 100 (VUKG)', 'mkt_yahoo_VUKG_L', false, 2, CURRENT_TIMESTAMP),
    ('bm_nasdaq100', 'NASDAQ100', 'Nasdaq 100 (CNX1)', 'mkt_yahoo_CNX1_L', false, 3, CURRENT_TIMESTAMP)
ON CONFLICT ("code") DO NOTHING;
