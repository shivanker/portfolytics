/**
 * Defects found on the first real ledger, reproduced on a compact synthetic run:
 *
 * User D, one GBP ISA, valuation date 2025-03-31.
 *   2024-12-01 DEPOSIT 2000; BUY 100 ETFX at 10 (1000); BUY 50 STAL at 2 (100).
 *   ETFX is priced from a carried close (MARKET_STALE) from 2024-12-25 to 2025-01-02, the close
 *   of 2024-12-24 (1 to 9 days old: inside the 10-day tolerance).
 *   STAL is MARKET to 2025-03-14, then carried from that close: 11 or more days old from
 *   2025-03-26 (outside the tolerance), 100 of about 1,995 total value (5%).
 *   2025-02-10 BUY 10 RTRP at 20 (200) and SELL 10 RTRP at 19.50 (195): a same-day round trip.
 */
import { AccountType } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import { createRun, dayList, insertPortfolioDays, insertPositionDays, insertTransactions, type PositionValues } from "./helpers/analytics-seed";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
const databaseName = new URL(testDatabaseUrl).pathname.replace(/^\//, "");
if (!isTestDatabase(databaseName)) throw new Error(`Refusing to run integration tests against database '${databaseName}'`);

vi.mock("@/lib/prisma", async () => {
  const { PrismaClient: Client } = await import("@prisma/client");
  return { prisma: new Client({ datasourceUrl: process.env.TEST_DATABASE_URL }) };
});

import { resetAnalyticsDeps, setAnalyticsDeps } from "@/lib/analytics/services/deps";
import { readSnapshotState } from "@/lib/valuation/snapshot-store";
import { getHoldingDetail, getHoldings, getOverview, getPerformance } from "@/lib/analytics/services";
import { prisma } from "@/lib/prisma";
import type { VaultContext } from "@/lib/vault/context";
import { seedAccount } from "./helpers/ledger-seed";
import { createVaultUser } from "./helpers/vault-user";

const START = "2024-12-01";
const END = "2025-03-31";
let ids: { user: VaultContext; userId: string; account: string; etfx: string; stal: string; rtrp: string };

async function resetDatabase() {
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
  await prisma.institution.deleteMany();
}

const etfxStale = (d: string) => d >= "2024-12-25" && d <= "2025-01-02";
const stalStale = (d: string) => d >= "2025-03-15";

async function seed() {
  const { user, vault } = await createVaultUser(prisma, { email: "ledger-defects@example.test" });
  const broker = await prisma.institution.create({ data: { slug: "delta-broker", name: "Delta Broker" } });
  const account = await seedAccount(prisma, vault, { institutionSlug: broker.slug, name: "Delta ISA", accountType: AccountType.ISA, currency: "GBP", durableKey: `${user.id}:delta` });
  const instrument = (name: string, symbol: string) => prisma.instrument.create({ data: { name, symbol, currency: "GBP" } });
  const etfx = await instrument("Example World Equity UCITS ETF", "ETFX.L");
  const stal = await instrument("Stale Listing plc", "STAL.L");
  const rtrp = await instrument("Round Trip Inc.", "RTRP");
  await insertTransactions(prisma, vault, [
    { accountId: account.id, type: "DEPOSIT", date: START, amount: "2000" },
    { accountId: account.id, type: "BUY", date: START, amount: "-1000", instrumentId: etfx.id, quantity: "100", price: "10" },
    { accountId: account.id, type: "BUY", date: START, amount: "-100", instrumentId: stal.id, quantity: "50", price: "2" },
    { accountId: account.id, type: "BUY", date: "2025-02-10", amount: "-200", instrumentId: rtrp.id, quantity: "10", price: "20" },
    { accountId: account.id, type: "SELL", date: "2025-02-10", amount: "195", instrumentId: rtrp.id, quantity: "-10", price: "19.5" }
  ]);
  const run = await createRun(prisma, vault, { fromDate: START, toDate: END, latestPriceDate: END });
  const days = dayList(START, END);
  await insertPositionDays(
    prisma,
    run.id,
    user.id,
    account.id,
    etfx.id,
    days.map((d) => {
      const row: { date: string } & PositionValues = { date: d, quantity: "100", price: "10", value: "1000", costBasis: "1000" };
      if (d === START) row.tradeCash = "-1000";
      if (etfxStale(d)) Object.assign(row, { priceSource: "MARKET_STALE", priceDate: "2024-12-24" });
      return row;
    })
  );
  await insertPositionDays(
    prisma,
    run.id,
    user.id,
    account.id,
    stal.id,
    days.map((d) => {
      const row: { date: string } & PositionValues = { date: d, quantity: "50", price: "2", value: "100", costBasis: "100" };
      if (d === START) row.tradeCash = "-100";
      if (stalStale(d)) Object.assign(row, { priceSource: "MARKET_STALE", priceDate: "2025-03-14" });
      return row;
    })
  );
  // The engine writes one row for the round-trip day: zero quantity, the net trade cash.
  await insertPositionDays(prisma, run.id, user.id, account.id, rtrp.id, [
    { date: "2025-02-10", quantity: "0", price: "19.5", value: "0", costBasis: "0", tradeCash: "-5", realisedGain: "-5" }
  ]);
  await insertPortfolioDays(
    prisma,
    run.id,
    user.id,
    account.id,
    days.map((d) => {
      const cash = d < "2025-02-10" ? 900 : 895;
      const stale = (etfxStale(d) ? 1000 : 0) + (stalStale(d) ? 100 : 0);
      return {
        date: d,
        holdingsValue: "1100",
        cashValue: String(cash),
        totalValue: String(1100 + cash),
        costBasis: "1100",
        marketPricedValue: String(1100 - stale),
        ...(d === START ? { deposits: "2000", externalFlow: "2000" } : {}),
        ...(d === "2025-02-10" ? { realisedGain: "-5" } : {})
      };
    })
  );
  return { user: vault, userId: user.id, account: account.id, etfx: etfx.id, stal: stal.id, rtrp: rtrp.id };
}

beforeAll(async () => {
  await resetDatabase();
  ids = await seed();
  setAnalyticsDeps({
    prisma,
    // A seeded snapshot has no real inputs fingerprint, so treat any stored build as current.
    getValuationState: async (db, vault) => {
      const { snapshot } = await readSnapshotState(db, vault);
      return { snapshot, currentHash: snapshot?.inputsHash ?? "", isCurrent: snapshot !== null, running: false, lastFailedAt: null };
    },
    loadBaseCurrencySeries: async () => []
  });
});


afterAll(async () => {
  resetAnalyticsDeps();
  await resetDatabase();
  await prisma.$disconnect();
});

describe("same-day round trip", () => {
  it("holding detail shows the actual outlay, proceeds and dates, and the same-day reason for the rate", async () => {
    const detail = await getHoldingDetail(ids.user, { instrumentId: ids.rtrp, accountId: ids.account });
    expect(detail?.summary).toMatchObject({
      status: "CLOSED",
      firstDate: "2025-02-10",
      lastDate: "2025-02-10",
      capitalDeployed: "200.00",
      proceeds: "195.00",
      periodContribution: "-5.00"
    });
    expect(detail?.summary.irr).toMatchObject({ value: null, status: "SAME_DAY" });
    expect(detail?.irrFlows.map((f) => [f.kind, f.amount])).toEqual([
      ["BUY", "-200.00"],
      ["SELL", "195.00"]
    ]);
    expect(detail?.trades.map((t) => [t.type, t.amountBase])).toEqual([
      ["BUY", "-200.00"],
      ["SELL", "195.00"]
    ]);
  });

  it("Holdings and Performance rows carry the actual trades", async () => {
    const closed = await getHoldings(ids.user, { status: "CLOSED" });
    expect(closed.rows.find((r) => r.instrumentId === ids.rtrp)).toMatchObject({ firstAcquired: "2025-02-10", lastDisposed: "2025-02-10", periodTotalReturn: "-5.00" });
    const performance = await getPerformance(ids.user, {});
    const row = performance.holdings.find((r) => r.instrumentId === ids.rtrp);
    expect(row).toMatchObject({ firstDate: "2025-02-10", lastDate: "2025-02-10", holdingDays: 0, purchaseOutlay: "200.00", capitalDeployed: "200.00", contribution: "-5.00" });
    expect(row?.irr.status).toBe("SAME_DAY");
    // Attribution still ties to the period gain.
    const a = performance.attribution;
    expect(a.total).toBe("-5.00");
  });
});

describe("estimated-price flag", () => {
  it("a carried close within 10 days does not flag the figure, though the chart points stay exact", async () => {
    // To 2025-03-20: ETFX carried 1–9 days on 9 of 110 days; STAL carried at most 6 days.
    const o = await getOverview(ids.user, { period: "CUSTOM", from: START, to: "2025-03-20" });
    expect(o.headline.irr.estimated).toBe(false);
    expect(o.headline.twr.estimated).toBe(false);
    expect(o.waterfall.quality).toBe("MARKET");
    expect(o.growth.points.find((p) => p.date === "2024-12-28")?.quality).toBe("ESTIMATED");
    const performance = await getPerformance(ids.user, { period: "CUSTOM", from: START, to: "2025-03-20" });
    expect(performance.holdings.find((r) => r.instrumentId === ids.etfx)?.estimated).toBe(false);
    expect(performance.periodTable.every((y) => !y.estimated && (y.children ?? []).every((m) => !m.estimated))).toBe(true);
    expect(performance.monthly.every((m) => !m.estimated)).toBe(true);
  });

  it("a material estimate at the closing valuation flags the portfolio figure and that holding only", async () => {
    const o = await getOverview(ids.user, {});
    expect(o.headline.irr.estimated).toBe(true);
    expect(o.waterfall.quality).toBe("ESTIMATED");
    const performance = await getPerformance(ids.user, {});
    expect(performance.holdings.find((r) => r.instrumentId === ids.stal)?.estimated).toBe(true);
    expect(performance.holdings.find((r) => r.instrumentId === ids.etfx)?.estimated).toBe(false);
    // Only March holds the material estimate.
    expect(performance.monthly.filter((m) => m.estimated).map((m) => `${m.year}-${m.month}`)).toEqual(["2025-3"]);
  });
});
