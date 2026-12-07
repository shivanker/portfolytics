/**
 * Shared reset for the global market-data tables (TECH_PLAN 8.3). `Benchmark.marketSymbolId`
 * restricts deletes, so benchmark rows go first; the four seeded benchmark listings are then
 * re-inserted with the migration's deterministic ids, so tests see the deployed starting state.
 */
import type { PrismaClient } from "@prisma/client";

export const SEEDED_BENCHMARKS = [
  { id: "bm_ftse_all_world", code: "FTSE_ALL_WORLD", name: "FTSE All-World (VWRP)", marketSymbolId: "mkt_yahoo_VWRP_L", symbol: "VWRP.L", isDefault: true, sortOrder: 0 },
  { id: "bm_sp500", code: "SP500", name: "S&P 500 (VUAG)", marketSymbolId: "mkt_yahoo_VUAG_L", symbol: "VUAG.L", isDefault: false, sortOrder: 1 },
  { id: "bm_ftse100", code: "FTSE100", name: "FTSE 100 (VUKG)", marketSymbolId: "mkt_yahoo_VUKG_L", symbol: "VUKG.L", isDefault: false, sortOrder: 2 },
  { id: "bm_nasdaq100", code: "NASDAQ100", name: "Nasdaq 100 (CNX1)", marketSymbolId: "mkt_yahoo_CNX1_L", symbol: "CNX1.L", isDefault: false, sortOrder: 3 }
] as const;

/** Clears every market-data table, benchmarks first. */
export async function clearMarketData(prisma: PrismaClient) {
  await prisma.benchmark.deleteMany();
  await prisma.instrumentMarketLink.deleteMany();
  await prisma.marketDataFetch.deleteMany();
  await prisma.marketSymbol.deleteMany();
  await prisma.fxRate.deleteMany();
  await prisma.fxCurrencyNeed.deleteMany();
  // Quotes go with their listings (cascade); live rates have no listing.
  await prisma.liveFxRate.deleteMany();
}

/** Re-inserts the seeded benchmark listings and benchmarks (idempotent). */
export async function seedReferenceData(prisma: PrismaClient) {
  for (const benchmark of SEEDED_BENCHMARKS) {
    await prisma.marketSymbol.upsert({
      where: { id: benchmark.marketSymbolId },
      update: {},
      create: { id: benchmark.marketSymbolId, provider: "yahoo", symbol: benchmark.symbol }
    });
    await prisma.benchmark.upsert({
      where: { id: benchmark.id },
      update: {},
      create: {
        id: benchmark.id,
        code: benchmark.code,
        name: benchmark.name,
        marketSymbolId: benchmark.marketSymbolId,
        isDefault: benchmark.isDefault,
        sortOrder: benchmark.sortOrder
      }
    });
  }
}

export async function resetReferenceData(prisma: PrismaClient) {
  await clearMarketData(prisma);
  await seedReferenceData(prisma);
}
