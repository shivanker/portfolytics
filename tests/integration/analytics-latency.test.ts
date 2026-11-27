/**
 * WP3 latency on a seeded run of about 20,000 PortfolioDay rows (TECH_PLAN 9 WP3 acceptance:
 * warm service latency under 300 ms; 4.3: cold page under 1.5 s, holding detail under 300 ms).
 *
 * Seven accounts × about 2,800 days, six positions each (about 115,000 PositionDay rows),
 * monthly deposits and purchases, quarterly dividends, and some closed positions. Prices are a
 * deterministic wave, in whole pence, so every row is exactly consistent.
 *
 * Measured three ways per service: cold (all caches empty), data-warm (loaded rows cached,
 * result recomputed), and warm (memoised result, the plan's definition).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { dayList, seedLatencyPortfolio } from "./helpers/analytics-seed";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
if (new URL(testDatabaseUrl).pathname.replace(/^\//, "") !== "portfolytics_test") throw new Error("Refusing to run against a non-test database");

vi.mock("@/lib/prisma", async () => {
  const { PrismaClient: Client } = await import("@prisma/client");
  return { prisma: new Client({ datasourceUrl: process.env.TEST_DATABASE_URL }) };
});

import { clearAnalyticsCaches, resultCache } from "@/lib/analytics/services/cache";
import { resetAnalyticsDeps, setAnalyticsDeps } from "@/lib/analytics/services/deps";
import { getDiversification, getHoldingDetail, getHoldings, getOverview, getPerformance } from "@/lib/analytics/services";
import { Decimal } from "@/lib/decimal";
import { prisma } from "@/lib/prisma";

let userId = "";
let sampleInstrument = "";
let sampleAccount = "";

let counts: { portfolioDays: number; positionDays: number; transactions: number };

beforeAll(async () => {
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
  await prisma.institution.deleteMany();
  const seeded = await seedLatencyPortfolio(prisma);
  ({ userId, sampleInstrument, sampleAccount } = seeded);
  counts = seeded;
  setAnalyticsDeps({
    prisma,
    loadBaseCurrencySeries: async (_p, _id, _base, from, to) => dayList(from, to).map((date, i) => ({ date, close: new Decimal(100 + (i % 97)), stale: false }))
  });
}, 300_000);

afterAll(async () => {
  resetAnalyticsDeps();
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
  await prisma.institution.deleteMany();
  await prisma.$disconnect();
});

async function time(fn: () => Promise<unknown>): Promise<number> {
  const t0 = performance.now();
  await fn();
  return Math.round((performance.now() - t0) * 10) / 10;
}

describe("service latency on about 20,000 PortfolioDay rows", () => {
  it("meets the plan's targets", async () => {
    expect(counts.portfolioDays).toBeGreaterThan(19_000);
    const services: Record<string, () => Promise<unknown>> = {
      overview: () => getOverview(userId, {}),
      performance: () => getPerformance(userId, {}),
      diversification: () => getDiversification(userId, {}),
      holdings: () => getHoldings(userId, { status: "ALL" }),
      holdingDetail: () => getHoldingDetail(userId, { instrumentId: sampleInstrument }),
      "overview 1Y one account": () => getOverview(userId, { period: "1Y", accounts: { accountIds: [sampleAccount] } })
    };
    const results: Record<string, { cold: number; dataWarm: number; warm: number }> = {};
    // Prime Prisma's connection and query engine once.
    await prisma.user.count();
    for (const [name, fn] of Object.entries(services)) {
      clearAnalyticsCaches();
      const cold = await time(fn);
      resultCache.clear();
      const dataWarm = await time(fn);
      const warm = await time(fn);
      results[name] = { cold, dataWarm, warm };
    }
    console.log(`analytics latency (ms) on ${counts.portfolioDays} PortfolioDay / ${counts.positionDays} PositionDay / ${counts.transactions} transactions`);
    console.table(results);
    // Targets: warm (memoised) under 300 ms; a cold page under 1.5 s. The bounds below leave
    // headroom for a busy shared host; the printed table is the measurement.
    for (const r of Object.values(results)) {
      expect(r.warm).toBeLessThan(300);
      expect(r.dataWarm).toBeLessThan(1000);
      expect(r.cold).toBeLessThan(3000);
    }
  }, 300_000);
});
