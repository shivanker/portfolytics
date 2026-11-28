-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "UserRole" AS ENUM ('ADMIN', 'USER');

-- CreateEnum
CREATE TYPE "AccountType" AS ENUM ('ISA', 'GIA', 'PENSION', 'EQUITY_COMP', 'OTHER');

-- CreateEnum
CREATE TYPE "RawPayloadKind" AS ENUM ('API_JSON', 'CSV_TEXT', 'MANUAL_JSON');

-- CreateEnum
CREATE TYPE "ReplayStatus" AS ENUM ('PENDING', 'PARSED', 'FAILED', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "ImportBatchStatus" AS ENUM ('STAGED', 'COMMITTED', 'ROLLED_BACK', 'FAILED');

-- CreateEnum
CREATE TYPE "TransactionType" AS ENUM ('BUY', 'SELL', 'DEPOSIT', 'WITHDRAWAL', 'TRANSFER_IN', 'TRANSFER_OUT', 'DIVIDEND', 'INTEREST', 'FEE', 'TAX', 'FX', 'SPLIT', 'VEST', 'ADJUSTMENT', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "TransactionSource" AS ENUM ('CSV', 'MANUAL');

-- CreateEnum
CREATE TYPE "ImportRowDisposition" AS ENUM ('NEW', 'DUPLICATE', 'CONFLICT', 'INVALID');

-- CreateEnum
CREATE TYPE "ReconciliationStatus" AS ENUM ('MATCHED', 'MISMATCHED', 'STALE');

-- CreateEnum
CREATE TYPE "ReconciliationItemKind" AS ENUM ('POSITION', 'CASH');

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
CREATE TABLE "User" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "role" "UserRole" NOT NULL DEFAULT 'USER',
    "baseCurrency" TEXT NOT NULL DEFAULT 'GBP',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Institution" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "country" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Institution_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Account" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "accountType" "AccountType" NOT NULL DEFAULT 'OTHER',
    "currency" TEXT,
    "durableKey" TEXT NOT NULL,
    "externalId" TEXT,
    "brokerAccountRef" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Account_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Instrument" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "symbol" TEXT,
    "isin" TEXT,
    "cusip" TEXT,
    "figi" TEXT,
    "exchange" TEXT,
    "currency" TEXT,
    "assetType" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Instrument_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InstrumentAlias" (
    "id" TEXT NOT NULL,
    "instrumentId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "aliasType" TEXT NOT NULL,
    "aliasValue" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InstrumentAlias_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RawPayload" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" "RawPayloadKind" NOT NULL,
    "provider" TEXT NOT NULL,
    "sourceRef" TEXT,
    "sha256" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "metadata" JSONB,
    "replayStatus" "ReplayStatus" NOT NULL DEFAULT 'PENDING',
    "errorMessage" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RawPayload_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ImportBatch" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "rawPayloadId" TEXT NOT NULL,
    "status" "ImportBatchStatus" NOT NULL DEFAULT 'STAGED',
    "source" "TransactionSource" NOT NULL,
    "filename" TEXT,
    "rowCount" INTEGER NOT NULL DEFAULT 0,
    "insertedCount" INTEGER NOT NULL DEFAULT 0,
    "skippedCount" INTEGER NOT NULL DEFAULT 0,
    "duplicateCount" INTEGER NOT NULL DEFAULT 0,
    "conflictCount" INTEGER NOT NULL DEFAULT 0,
    "errorCount" INTEGER NOT NULL DEFAULT 0,
    "committedAt" TIMESTAMP(3),
    "rolledBackAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ImportBatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ImportRow" (
    "id" TEXT NOT NULL,
    "importBatchId" TEXT NOT NULL,
    "rowNumber" INTEGER NOT NULL,
    "disposition" "ImportRowDisposition" NOT NULL,
    "canonical" JSONB NOT NULL,
    "errors" JSONB,
    "dedupKey" TEXT,
    "transactionId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ImportRow_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Transaction" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "instrumentId" TEXT,
    "importBatchId" TEXT,
    "rawPayloadId" TEXT,
    "source" "TransactionSource" NOT NULL,
    "type" "TransactionType" NOT NULL,
    "tradeDate" TIMESTAMP(3) NOT NULL,
    "settleDate" TIMESTAMP(3),
    "currency" TEXT NOT NULL,
    "quantity" DECIMAL(36,12),
    "price" DECIMAL(36,12),
    "amount" DECIMAL(36,12) NOT NULL,
    "fees" DECIMAL(36,12) NOT NULL DEFAULT 0,
    "taxes" DECIMAL(36,12) NOT NULL DEFAULT 0,
    "fxRate" DECIMAL(36,12),
    "externalId" TEXT,
    "dedupKey" TEXT NOT NULL,
    "description" TEXT,
    "metadata" JSONB,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Transaction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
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

-- CreateTable
CREATE TABLE "PositionSnapshot" (
    "id" TEXT NOT NULL,
    "snapshotSetId" TEXT NOT NULL,
    "instrumentId" TEXT NOT NULL,
    "quantity" DECIMAL(36,12) NOT NULL,
    "marketValue" DECIMAL(36,12),
    "currency" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PositionSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CashBalanceSnapshot" (
    "id" TEXT NOT NULL,
    "snapshotSetId" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "balance" DECIMAL(36,12) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CashBalanceSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReconciliationRun" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" "ReconciliationStatus" NOT NULL DEFAULT 'MATCHED',
    "asOf" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "tolerance" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReconciliationRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReconciliationItem" (
    "id" TEXT NOT NULL,
    "reconciliationRunId" TEXT NOT NULL,
    "brokerSnapshotSetId" TEXT,
    "accountId" TEXT NOT NULL,
    "instrumentId" TEXT,
    "kind" "ReconciliationItemKind" NOT NULL,
    "currency" TEXT,
    "ledgerQuantity" DECIMAL(36,12),
    "brokerQuantity" DECIMAL(36,12),
    "ledgerAmount" DECIMAL(36,12),
    "brokerAmount" DECIMAL(36,12),
    "deltaQuantity" DECIMAL(36,12),
    "deltaAmount" DECIMAL(36,12),
    "status" "ReconciliationStatus" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReconciliationItem_pkey" PRIMARY KEY ("id")
);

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
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

-- CreateIndex
CREATE UNIQUE INDEX "Institution_slug_key" ON "Institution"("slug");

-- CreateIndex
CREATE INDEX "Account_userId_institutionId_idx" ON "Account"("userId", "institutionId");

-- CreateIndex
CREATE UNIQUE INDEX "Account_userId_durableKey_key" ON "Account"("userId", "durableKey");

-- CreateIndex
CREATE UNIQUE INDEX "Account_id_userId_key" ON "Account"("id", "userId");

-- CreateIndex
CREATE INDEX "Instrument_symbol_exchange_idx" ON "Instrument"("symbol", "exchange");

-- CreateIndex
CREATE INDEX "Instrument_isin_idx" ON "Instrument"("isin");

-- CreateIndex
CREATE INDEX "Instrument_figi_idx" ON "Instrument"("figi");

-- CreateIndex
CREATE INDEX "InstrumentAlias_instrumentId_idx" ON "InstrumentAlias"("instrumentId");

-- CreateIndex
CREATE UNIQUE INDEX "InstrumentAlias_source_aliasType_aliasValue_key" ON "InstrumentAlias"("source", "aliasType", "aliasValue");

-- CreateIndex
CREATE INDEX "RawPayload_userId_provider_createdAt_idx" ON "RawPayload"("userId", "provider", "createdAt");

-- CreateIndex
CREATE INDEX "RawPayload_userId_sha256_idx" ON "RawPayload"("userId", "sha256");

-- CreateIndex
CREATE UNIQUE INDEX "ImportBatch_rawPayloadId_key" ON "ImportBatch"("rawPayloadId");

-- CreateIndex
CREATE INDEX "ImportBatch_userId_status_createdAt_idx" ON "ImportBatch"("userId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "ImportRow_importBatchId_disposition_idx" ON "ImportRow"("importBatchId", "disposition");

-- CreateIndex
CREATE UNIQUE INDEX "ImportRow_importBatchId_rowNumber_key" ON "ImportRow"("importBatchId", "rowNumber");

-- CreateIndex
CREATE INDEX "Transaction_userId_tradeDate_idx" ON "Transaction"("userId", "tradeDate");

-- CreateIndex
CREATE INDEX "Transaction_accountId_tradeDate_idx" ON "Transaction"("accountId", "tradeDate");

-- CreateIndex
CREATE UNIQUE INDEX "Transaction_userId_accountId_dedupKey_key" ON "Transaction"("userId", "accountId", "dedupKey");

-- CreateIndex
CREATE INDEX "BrokerSnapshotSet_userId_positionsComplete_accountId_asOf_idx" ON "BrokerSnapshotSet"("userId", "positionsComplete", "accountId", "asOf");

-- CreateIndex
CREATE INDEX "BrokerSnapshotSet_userId_cashComplete_accountId_asOf_idx" ON "BrokerSnapshotSet"("userId", "cashComplete", "accountId", "asOf");

-- CreateIndex
CREATE UNIQUE INDEX "BrokerSnapshotSet_rawPayloadId_accountId_source_asOf_key" ON "BrokerSnapshotSet"("rawPayloadId", "accountId", "source", "asOf");

-- CreateIndex
CREATE UNIQUE INDEX "PositionSnapshot_snapshotSetId_instrumentId_key" ON "PositionSnapshot"("snapshotSetId", "instrumentId");

-- CreateIndex
CREATE UNIQUE INDEX "CashBalanceSnapshot_snapshotSetId_currency_key" ON "CashBalanceSnapshot"("snapshotSetId", "currency");

-- CreateIndex
CREATE INDEX "ReconciliationRun_userId_asOf_idx" ON "ReconciliationRun"("userId", "asOf");

-- CreateIndex
CREATE INDEX "ReconciliationItem_reconciliationRunId_status_idx" ON "ReconciliationItem"("reconciliationRunId", "status");

-- CreateIndex
CREATE INDEX "ReconciliationItem_brokerSnapshotSetId_idx" ON "ReconciliationItem"("brokerSnapshotSetId");

-- CreateIndex
CREATE INDEX "ReconciliationItem_accountId_idx" ON "ReconciliationItem"("accountId");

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
ALTER TABLE "Account" ADD CONSTRAINT "Account_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Account" ADD CONSTRAINT "Account_institutionId_fkey" FOREIGN KEY ("institutionId") REFERENCES "Institution"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstrumentAlias" ADD CONSTRAINT "InstrumentAlias_instrumentId_fkey" FOREIGN KEY ("instrumentId") REFERENCES "Instrument"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RawPayload" ADD CONSTRAINT "RawPayload_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImportBatch" ADD CONSTRAINT "ImportBatch_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImportBatch" ADD CONSTRAINT "ImportBatch_rawPayloadId_fkey" FOREIGN KEY ("rawPayloadId") REFERENCES "RawPayload"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImportRow" ADD CONSTRAINT "ImportRow_importBatchId_fkey" FOREIGN KEY ("importBatchId") REFERENCES "ImportBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImportRow" ADD CONSTRAINT "ImportRow_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "Transaction"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_instrumentId_fkey" FOREIGN KEY ("instrumentId") REFERENCES "Instrument"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_importBatchId_fkey" FOREIGN KEY ("importBatchId") REFERENCES "ImportBatch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_rawPayloadId_fkey" FOREIGN KEY ("rawPayloadId") REFERENCES "RawPayload"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BrokerSnapshotSet" ADD CONSTRAINT "BrokerSnapshotSet_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BrokerSnapshotSet" ADD CONSTRAINT "BrokerSnapshotSet_accountId_userId_fkey" FOREIGN KEY ("accountId", "userId") REFERENCES "Account"("id", "userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BrokerSnapshotSet" ADD CONSTRAINT "BrokerSnapshotSet_rawPayloadId_fkey" FOREIGN KEY ("rawPayloadId") REFERENCES "RawPayload"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PositionSnapshot" ADD CONSTRAINT "PositionSnapshot_snapshotSetId_fkey" FOREIGN KEY ("snapshotSetId") REFERENCES "BrokerSnapshotSet"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PositionSnapshot" ADD CONSTRAINT "PositionSnapshot_instrumentId_fkey" FOREIGN KEY ("instrumentId") REFERENCES "Instrument"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CashBalanceSnapshot" ADD CONSTRAINT "CashBalanceSnapshot_snapshotSetId_fkey" FOREIGN KEY ("snapshotSetId") REFERENCES "BrokerSnapshotSet"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReconciliationRun" ADD CONSTRAINT "ReconciliationRun_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReconciliationItem" ADD CONSTRAINT "ReconciliationItem_reconciliationRunId_fkey" FOREIGN KEY ("reconciliationRunId") REFERENCES "ReconciliationRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReconciliationItem" ADD CONSTRAINT "ReconciliationItem_brokerSnapshotSetId_fkey" FOREIGN KEY ("brokerSnapshotSetId") REFERENCES "BrokerSnapshotSet"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReconciliationItem" ADD CONSTRAINT "ReconciliationItem_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReconciliationItem" ADD CONSTRAINT "ReconciliationItem_instrumentId_fkey" FOREIGN KEY ("instrumentId") REFERENCES "Instrument"("id") ON DELETE SET NULL ON UPDATE CASCADE;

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


-- ---------------------------------------------------------------------------
-- Hand-written parts (Prisma cannot express them in schema.prisma).
-- ---------------------------------------------------------------------------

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
