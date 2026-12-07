-- Live prices (WP31; docs/PLAN.md "WP31"): the newest intraday quote per listing and the newest
-- intraday rate per currency against the euro. Shared reference data, apart from the closes and
-- the daily rates. Only creates two tables and their foreign keys: the code it replaces never
-- reads them, so it can run before that code goes live, and after a rollback of the code the rows
-- are ignored.

-- CreateTable
CREATE TABLE "MarketQuote" (
    "marketSymbolId" TEXT NOT NULL,
    "price" DECIMAL(24,10) NOT NULL,
    "currencyRaw" TEXT,
    "quotedAt" TIMESTAMP(3) NOT NULL,
    "sessionDate" DATE NOT NULL,
    "sessionEnd" TIMESTAMP(3),
    "delayed" BOOLEAN NOT NULL,
    "fetchedAt" TIMESTAMP(3) NOT NULL,
    "fetchId" TEXT,

    CONSTRAINT "MarketQuote_pkey" PRIMARY KEY ("marketSymbolId")
);

-- CreateTable
CREATE TABLE "LiveFxRate" (
    "quote" TEXT NOT NULL,
    "rate" DECIMAL(24,10) NOT NULL,
    "quotedAt" TIMESTAMP(3) NOT NULL,
    "sessionEnd" TIMESTAMP(3) NOT NULL,
    "fetchedAt" TIMESTAMP(3) NOT NULL,
    "fetchId" TEXT,

    CONSTRAINT "LiveFxRate_pkey" PRIMARY KEY ("quote")
);

-- AddForeignKey
ALTER TABLE "MarketQuote" ADD CONSTRAINT "MarketQuote_marketSymbolId_fkey" FOREIGN KEY ("marketSymbolId") REFERENCES "MarketSymbol"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MarketQuote" ADD CONSTRAINT "MarketQuote_fetchId_fkey" FOREIGN KEY ("fetchId") REFERENCES "MarketDataFetch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LiveFxRate" ADD CONSTRAINT "LiveFxRate_fetchId_fkey" FOREIGN KEY ("fetchId") REFERENCES "MarketDataFetch"("id") ON DELETE SET NULL ON UPDATE CASCADE;
