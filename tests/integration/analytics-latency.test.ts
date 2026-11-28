/**
 * WP3 latency (docs/PLAN.md WP3): the server time of each analytics page is at most 500 ms at
 * about 50,000 position-days. The seeded build has seven accounts × about 2,800 days (about
 * 19,500 account-days), three positions each (about 50,000 position-days), monthly deposits
 * and purchases, quarterly dividends, and some closed positions.
 *
 * A page is timed as its server component runs: the filters, the page's service, and the
 * trust strip, sharing one request scope. React's `cache` provides that scope in a server
 * render; here it is emulated and reset before every page, so nothing carries over between
 * pages and every page is a cold request (there is no cross-request cache). Each page is
 * timed five times and the median is held to the target. The host is shared with other work,
 * so a page whose median misses is measured once more and the better median counts; a page
 * that is slow on its own fails both. The table is the measurement.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { dayList, seedLatencyPortfolio } from "./helpers/analytics-seed";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
if (new URL(testDatabaseUrl).pathname.replace(/^\//, "") !== "portfolytics_test") throw new Error("Refusing to run against a non-test database");

/** The emulated request scope: React's `cache` keeps a value per request. */
const request = vi.hoisted(() => ({ scope: new Map<unknown, Map<string, unknown>>() }));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const ids = new WeakMap<object, number>();
  let next = 0;
  const keyOf = (args: unknown[]) =>
    args
      .map((arg) => {
        if (arg && typeof arg === "object") {
          if (!ids.has(arg)) ids.set(arg, ++next);
          return `o${ids.get(arg)}`;
        }
        return `${typeof arg}:${String(arg)}`;
      })
      .join("|");
  return {
    ...actual,
    cache:
      <A extends unknown[], R>(fn: (...args: A) => R) =>
      (...args: A): R => {
        let values = request.scope.get(fn) as Map<string, R> | undefined;
        if (!values) {
          values = new Map();
          request.scope.set(fn, values);
        }
        const key = keyOf(args);
        if (!values.has(key)) values.set(key, fn(...args));
        return values.get(key)!;
      }
  };
});

vi.mock("@/lib/prisma", async () => {
  const { PrismaClient: Client } = await import("@prisma/client");
  return { prisma: new Client({ datasourceUrl: process.env.TEST_DATABASE_URL }) };
});

import { resetAnalyticsDeps, setAnalyticsDeps } from "@/lib/analytics/services/deps";
import { getAnalyticsFilters, getDiversification, getHoldingDetail, getHoldings, getOverview, getPerformance, getTrustSummary } from "@/lib/analytics/services";
import { Decimal } from "@/lib/decimal";
import { prisma } from "@/lib/prisma";

/** The plan's target for one service call. */
const TARGET_MS = 500;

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

/** One page request: a fresh request scope, then the page's calls as its server component makes them. */
async function time(page: () => Promise<unknown>): Promise<number> {
  request.scope = new Map();
  const t0 = performance.now();
  await page();
  return Math.round((performance.now() - t0) * 10) / 10;
}

describe("page latency at about 50,000 position-days", () => {
  it("meets the plan's target", async () => {
    expect(counts.positionDays).toBeGreaterThan(45_000);
    expect(counts.positionDays).toBeLessThan(60_000);
    const services: Record<string, () => Promise<unknown>> = {
      overview: () => Promise.all([getAnalyticsFilters(userId), getOverview(userId, {})]),
      performance: async () => {
        const [, data] = await Promise.all([getAnalyticsFilters(userId), getPerformance(userId, {})]);
        return getTrustSummary(userId, data.query.accountIds, { asOf: data.query.period.end });
      },
      diversification: async () => {
        const [, data] = await Promise.all([getAnalyticsFilters(userId), getDiversification(userId, {})]);
        return getTrustSummary(userId, data.query.accountIds, { asOf: data.asOf });
      },
      holdings: async () => {
        const [, data] = await Promise.all([getAnalyticsFilters(userId), getHoldings(userId, { status: "ALL" })]);
        return getTrustSummary(userId, data.query.accountIds, { asOf: data.query.period.end });
      },
      holdingDetail: async () => {
        const [, detail] = await Promise.all([getAnalyticsFilters(userId), getHoldingDetail(userId, { instrumentId: sampleInstrument })]);
        return getTrustSummary(userId, detail!.query.accountIds, { asOf: detail!.query.period.end });
      },
      "overview 1Y one account": () => Promise.all([getAnalyticsFilters(userId), getOverview(userId, { period: "1Y", accounts: { accountIds: [sampleAccount] } })])
    };
    const results: Record<string, { first: number; median: number; max: number; remeasured: number | null }> = {};
    const measure = async (fn: () => Promise<unknown>) => {
      const runs: number[] = [];
      for (let i = 0; i < 5; i++) runs.push(await time(fn));
      const sorted = [...runs].sort((a, b) => a - b);
      return { first: runs[0], median: sorted[2], max: sorted[4] };
    };
    // Prime Prisma's connection and query engine once.
    await prisma.user.count();
    for (const [name, fn] of Object.entries(services)) {
      const first = await measure(fn);
      const again = first.median < TARGET_MS ? null : await measure(fn);
      results[name] = { ...first, remeasured: again?.median ?? null };
    }
    console.log(`analytics page latency (ms) on ${counts.portfolioDays} account-days / ${counts.positionDays} position-days / ${counts.transactions} transactions`);
    console.table(results);
    for (const [name, r] of Object.entries(results)) expect([name, Math.min(r.median, r.remeasured ?? Infinity) < TARGET_MS]).toEqual([name, true]);
  }, 300_000);
});
