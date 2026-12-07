/**
 * WP3 services against Postgres, on a compact seeded run with hand-checkable answers.
 *
 * User A, valuation date 2025-03-31, all GBP:
 *   Account T (ISA, broker "alpha-broker"):
 *     2025-01-01 DEPOSIT 1000; BUY 10 ALPH at 50.  ALPH closes 50 (Jan), 55 (Feb), 60 (Mar).
 *     2025-01-10 BUY 20 GAMMA at 5; GAMMA closes 5, then 4 from 01-20; 2025-01-25 SELL 20 at 4.
 *     2025-02-15 DIVIDEND ALPH 10.
 *     2025-03-10 SELL 5 ALPH at 60 for 299 (fee 1): realised 299 − 250 = 49.
 *     2025-03-20 FEE 2.
 *   Account G (GIA, broker "beta-broker"):
 *     2025-02-01 DEPOSIT 2000; BUY 100 BETA at 10.  BETA closes 10 (Feb), 9 (Mar).
 *     2025-03-15 WITHDRAWAL 500.  2025-03-31 INTEREST 1.
 * Closing: T = 5 × 60 + 787 cash = 1087; G = 900 + 501 = 1401; total 2488; net invested 2500.
 * Contributions: ALPH +109, GAMMA −20, BETA −100; interest +1; account fee −2 → gain −12.
 * Benchmark proxy (injected): 100 to Jan 31, 110 in Feb, 121 in Mar → shadow ends at 2910.
 * Rates (independent Python references): period IRR −0.005418791887943018 (span 89 days),
 * TWR −0.017435190003801893, shadow IRR 0.18804887728745342, account G IRR
 * −0.053245116891742987 (from 02-01, span 58 days), February MWR 0.020633689214296119.
 */
import { AccountType } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import { createRun, dayList, insertIssues, insertPortfolioDays, insertPositionDays, insertTransactions, type PositionValues } from "./helpers/analytics-seed";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
const databaseName = new URL(testDatabaseUrl).pathname.replace(/^\//, "");
if (!isTestDatabase(databaseName)) throw new Error(`Refusing to run integration tests against database '${databaseName}'`);

const session = vi.hoisted(() => ({ userId: "", vaults: new Map<string, unknown>() }));
vi.mock("@/lib/security/auth", () => ({
  requireApiUser: async () => {
    if (!session.userId) throw Object.assign(new Error("Unauthorized"), { status: 401 });
    return { id: session.userId };
  },
  requireApiVault: async () => {
    if (!session.userId) throw Object.assign(new Error("Unauthorized"), { status: 401 });
    return session.vaults.get(session.userId);
  }
}));
vi.mock("@/lib/prisma", async () => {
  const { PrismaClient: Client } = await import("@prisma/client");
  return { prisma: new Client({ datasourceUrl: process.env.TEST_DATABASE_URL }) };
});

import { PUT as putClassification } from "@/app/api/analytics/classifications/[instrumentToken]/route";
import { instrumentIndex } from "@/lib/vault/indexes";
import { waterfallResidual } from "@/lib/analytics/math/waterfall";
import { resetAnalyticsDeps, setAnalyticsDeps } from "@/lib/analytics/services/deps";
import { readSnapshotState } from "@/lib/valuation/snapshot-store";
import { listClassifications } from "@/lib/vault/repos/classifications";
import { loadBaseCurrencySeries } from "@/lib/valuation/reference-series";
import { getAnalyticsFilters, getDiversification, getHoldingDetail, getHoldings, getOverview, getPerformance, getTrustSummary } from "@/lib/analytics/services";
import { PERIOD_KEYS, type AnalyticsQueryInput, type OverviewData } from "@/lib/analytics/types";
import { D, Decimal } from "@/lib/decimal";
import { prisma } from "@/lib/prisma";
import type { VaultContext } from "@/lib/vault/context";
import { seedAccount } from "./helpers/ledger-seed";
import { createVaultUser } from "./helpers/vault-user";

const VWRP = "mkt_yahoo_VWRP_L";
/** FTSE 100's proxy, injected with history that starts inside the seeded window (2025-02-10). */
const LATE_PROXY = "mkt_yahoo_VUKG_L";
const END = "2025-03-31";

type Ids = { userA: string; userB: string; userC: string; t: string; g: string; bAcc: string; cAcc: string; alph: string; beta: string; gamma: string; bOnly: string };
let ids: Ids;
/** Each seeded user's vault context, keyed as in `ids`. */
let vaults: Record<"userA" | "userB" | "userC", VaultContext>;

/** A synthetic user with real keys, registered with the mocked session. */
async function vaultUser(email: string) {
  const { user, vault } = await createVaultUser(prisma, { email });
  session.vaults.set(user.id, vault);
  return Object.assign(user, { vault });
}

const benchClose = (d: string) => (d <= "2025-01-31" ? "100" : d <= "2025-02-28" ? "110" : "121");

async function resetDatabase() {
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
  await prisma.institution.deleteMany();
}

function alphPrice(d: string) {
  return d < "2025-02-01" ? 50 : d < "2025-03-01" ? 55 : 60;
}
function betaPrice(d: string) {
  return d < "2025-03-01" ? 10 : 9;
}
function gammaPrice(d: string) {
  return d < "2025-01-20" ? 5 : 4;
}
function cashT(d: string) {
  if (d < "2025-01-10") return 500;
  if (d < "2025-01-25") return 400;
  if (d < "2025-02-15") return 480;
  if (d < "2025-03-10") return 490;
  if (d < "2025-03-20") return 789;
  return 787;
}
function cashG(d: string) {
  return d < "2025-03-15" ? 1000 : d < "2025-03-31" ? 500 : 501;
}

async function seed(): Promise<Ids> {
  const [userA, userB, userC] = await Promise.all(
    ["analytics-a@example.test", "analytics-b@example.test", "analytics-c@example.test"].map((email) => vaultUser(email))
  );
  vaults = { userA: userA.vault, userB: userB.vault, userC: userC.vault };
  const alphaBroker = await prisma.institution.create({ data: { slug: "alpha-broker", name: "Alpha Broker" } });
  const betaBroker = await prisma.institution.create({ data: { slug: "beta-broker", name: "Beta Broker" } });
  const account = (user: { id: string; vault: VaultContext }, institutionSlug: string, name: string, accountType: AccountType) =>
    seedAccount(prisma, user.vault, { institutionSlug, name, accountType, currency: "GBP", durableKey: `${user.id}:${name}` });
  const t = await account(userA, alphaBroker.slug, "Alpha ISA", AccountType.ISA);
  const g = await account(userA, betaBroker.slug, "Beta GIA", AccountType.GIA);
  const bAcc = await account(userB, alphaBroker.slug, "B's ISA", AccountType.ISA);
  const cAcc = await account(userC, alphaBroker.slug, "C's ISA", AccountType.ISA);
  const instrument = (name: string, symbol: string) => prisma.instrument.create({ data: { name, symbol, currency: "GBP" } });
  const alph = await instrument("Alpha Holdings plc", "ALPH.L");
  const beta = await instrument("Beta Industries plc", "BETA.L");
  const gamma = await instrument("Gamma Biotech plc", "GAMM.L");
  const bOnly = await instrument("Only B Holds This plc", "BONL.L");

  // Ledger.
  await insertTransactions(prisma, userA.vault, [
    { accountId: t.id, type: "DEPOSIT", date: "2025-01-01", amount: "1000" },
    { accountId: t.id, type: "BUY", date: "2025-01-01", amount: "-500", instrumentId: alph.id, quantity: "10", price: "50" },
    { accountId: t.id, type: "BUY", date: "2025-01-10", amount: "-100", instrumentId: gamma.id, quantity: "20", price: "5" },
    { accountId: t.id, type: "SELL", date: "2025-01-25", amount: "80", instrumentId: gamma.id, quantity: "-20", price: "4" },
    { accountId: t.id, type: "DIVIDEND", date: "2025-02-15", amount: "10", instrumentId: alph.id },
    { accountId: t.id, type: "SELL", date: "2025-03-10", amount: "299", instrumentId: alph.id, quantity: "-5", price: "60", fees: "1" },
    { accountId: t.id, type: "FEE", date: "2025-03-20", amount: "-2" },
    { accountId: g.id, type: "DEPOSIT", date: "2025-02-01", amount: "2000" },
    { accountId: g.id, type: "BUY", date: "2025-02-01", amount: "-1000", instrumentId: beta.id, quantity: "100", price: "10" },
    { accountId: g.id, type: "WITHDRAWAL", date: "2025-03-15", amount: "-500" },
    { accountId: g.id, type: "INTEREST", date: "2025-03-31", amount: "1" }
  ]);
  await insertTransactions(prisma, userB.vault, [
    { accountId: bAcc.id, type: "DEPOSIT", date: "2025-01-01", amount: "5000" },
    { accountId: bAcc.id, type: "BUY", date: "2025-01-01", amount: "-2500", instrumentId: alph.id, quantity: "50", price: "50" },
    { accountId: bAcc.id, type: "BUY", date: "2025-01-01", amount: "-100", instrumentId: bOnly.id, quantity: "10", price: "10" }
  ]);
  await insertTransactions(prisma, userC.vault, [{ accountId: cAcc.id, type: "DEPOSIT", date: "2025-01-01", amount: "100" }]);

  // User A's run.
  const run = await createRun(prisma, userA.vault, { fromDate: "2025-01-01", toDate: END, latestPriceDate: END });
  const tDays = dayList("2025-01-01", END);
  const alphRows = tDays.map((d) => {
    const qty = d < "2025-03-10" ? 10 : 5;
    const row: { date: string } & PositionValues = { date: d, quantity: String(qty), price: String(alphPrice(d)), value: String(qty * alphPrice(d)), costBasis: d < "2025-03-10" ? "500" : "250" };
    if (d === "2025-01-01") row.tradeCash = "-500";
    if (d === "2025-02-15") row.income = "10";
    if (d === "2025-03-10") Object.assign(row, { tradeCash: "299", fees: "1", realisedGain: "49" });
    return row;
  });
  const gammaRows = dayList("2025-01-10", "2025-01-25").map((d) => {
    const qty = d < "2025-01-25" ? 20 : 0;
    const row: { date: string } & PositionValues = { date: d, quantity: String(qty), price: String(gammaPrice(d)), value: String(qty * gammaPrice(d)), costBasis: qty ? "100" : "0" };
    if (d === "2025-01-10") row.tradeCash = "-100";
    if (d === "2025-01-25") Object.assign(row, { tradeCash: "80", realisedGain: "-20" });
    return row;
  });
  const gDays = dayList("2025-02-01", END);
  const betaRows = gDays.map((d) => ({ date: d, quantity: "100", price: String(betaPrice(d)), value: String(100 * betaPrice(d)), costBasis: "1000", ...(d === "2025-02-01" ? { tradeCash: "-1000" } : {}) }));
  await insertPositionDays(prisma, run.id, userA.id, t.id, alph.id, alphRows);
  await insertPositionDays(prisma, run.id, userA.id, t.id, gamma.id, gammaRows);
  await insertPositionDays(prisma, run.id, userA.id, g.id, beta.id, betaRows);
  await insertPortfolioDays(
    prisma,
    run.id,
    userA.id,
    t.id,
    tDays.map((d) => {
      const holdings = (d < "2025-03-10" ? 10 : 5) * alphPrice(d) + (d >= "2025-01-10" && d < "2025-01-25" ? 20 * gammaPrice(d) : 0);
      return {
        date: d,
        holdingsValue: String(holdings),
        cashValue: String(cashT(d)),
        totalValue: String(holdings + cashT(d)),
        costBasis: String((d < "2025-03-10" ? 500 : 250) + (d >= "2025-01-10" && d < "2025-01-25" ? 100 : 0)),
        ...(d === "2025-01-01" ? { deposits: "1000", externalFlow: "1000" } : {}),
        ...(d === "2025-01-25" ? { realisedGain: "-20" } : {}),
        ...(d === "2025-02-15" ? { dividends: "10" } : {}),
        ...(d === "2025-03-10" ? { fees: "1", realisedGain: "49" } : {}),
        ...(d === "2025-03-20" ? { fees: "2" } : {})
      };
    })
  );
  await insertPortfolioDays(
    prisma,
    run.id,
    userA.id,
    g.id,
    gDays.map((d) => ({
      date: d,
      holdingsValue: String(100 * betaPrice(d)),
      cashValue: String(cashG(d)),
      totalValue: String(100 * betaPrice(d) + cashG(d)),
      costBasis: "1000",
      ...(d === "2025-02-01" ? { deposits: "2000", externalFlow: "2000" } : {}),
      ...(d === "2025-03-15" ? { withdrawals: "500", externalFlow: "-500" } : {}),
      ...(d === "2025-03-31" ? { interest: "1" } : {})
    }))
  );
  await insertIssues(prisma, run.id, [
    { kind: "UNRESOLVED_SYMBOL", severity: "info", instrumentId: gamma.id, accountId: t.id, date: null, detail: {} as never },
    { kind: "VALUE_JUMP", severity: "warn", instrumentId: beta.id, accountId: g.id, date: "2025-03-01", detail: { message: "Value fell 10% with no activity." } }
  ]);

  // User B's run: same ALPH instrument, a different portfolio.
  const runB = await createRun(prisma, userB.vault, { fromDate: "2025-01-01", toDate: END });
  const bDays = dayList("2025-01-01", END);
  await insertPositionDays(prisma, runB.id, userB.id, bAcc.id, alph.id, bDays.map((d) => ({ date: d, quantity: "50", price: String(alphPrice(d)), value: String(50 * alphPrice(d)), costBasis: "2500", ...(d === "2025-01-01" ? { tradeCash: "-2500" } : {}) })));
  await insertPositionDays(prisma, runB.id, userB.id, bAcc.id, bOnly.id, bDays.map((d) => ({ date: d, quantity: "10", price: "10", value: "100", costBasis: "100", ...(d === "2025-01-01" ? { tradeCash: "-100" } : {}) })));
  await insertPortfolioDays(prisma, runB.id, userB.id, bAcc.id, bDays.map((d) => ({ date: d, holdingsValue: String(50 * alphPrice(d) + 100), cashValue: "2400", totalValue: String(50 * alphPrice(d) + 2500), ...(d === "2025-01-01" ? { deposits: "5000", externalFlow: "5000" } : {}) })));

  return { userA: userA.id, userB: userB.id, userC: userC.id, t: t.id, g: g.id, bAcc: bAcc.id, cAcc: cAcc.id, alph: alph.id, beta: beta.id, gamma: gamma.id, bOnly: bOnly.id };
}

function expectIdentity(o: OverviewData) {
  const w = o.waterfall;
  const residual = waterfallResidual({
    opening: D(w.opening),
    netDeposits: D(w.netDeposits),
    marketGain: D(w.marketGain),
    fxEffect: D(w.fxEffect),
    income: D(w.income),
    fees: D(w.fees),
    closing: D(w.closing)
  });
  expect(residual.toFixed(2)).toBe("0.00");
  expect(w.opening).toBe(o.headline.opening);
  expect(w.closing).toBe(o.headline.value);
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
    loadBaseCurrencySeries: async (_prisma, marketSymbolId, _base, from, to) =>
      marketSymbolId === VWRP
        ? dayList(from > "2024-12-20" ? from : "2024-12-20", to).map((date) => ({ date, close: new Decimal(benchClose(date)), stale: false }))
        : marketSymbolId === LATE_PROXY
          ? dayList("2025-02-10", to).map((date) => ({ date, close: new Decimal(date < "2025-03-01" ? "200" : "220"), stale: false }))
          : []
  });
});

beforeEach(() => {
  session.userId = "";
});

afterAll(async () => {
  resetAnalyticsDeps();
  await resetDatabase();
  await prisma.$disconnect();
});

describe("getOverview on the seeded run", () => {
  it("headline, waterfall identity, benchmark, and movers", async () => {
    const o = await getOverview(vaults.userA, {});
    expect(o.query.run).toMatchObject({ valuationDate: END, latestPriceDate: END });
    expect(o.query.period).toMatchObject({ key: "ALL", start: "2025-01-01", end: END, days: 90, annualised: false });
    expect(o.headline).toMatchObject({
      value: "2488.00",
      opening: "0.00",
      securitiesValue: "1200.00",
      cashValue: "1288.00",
      netInvested: "2500.00",
      lifetimeDeposits: "3000.00",
      lifetimeWithdrawals: "500.00",
      gainAllTime: "-12.00",
      grossDeposits: "3000.00",
      grossWithdrawals: "500.00",
      netFlows: "2500.00",
      periodGain: "-12.00",
      openInstruments: 2
    });
    expect(o.headline.gainAllTimePct).toBeCloseTo(-12 / 2500, 12);
    expect(o.headline.gainOnCapital).toBeCloseTo(-12 / 3000, 12);
    expect(o.headline.irr).toMatchObject({ status: "OK", basis: "MWR", annualised: false, window: { start: "2025-01-01", end: END, days: 90 }, estimated: false });
    expect(Math.abs((o.headline.irr.value ?? 0) + 0.005418791887943018)).toBeLessThan(1e-9);
    expect(Math.abs((o.headline.twr.value ?? 0) + 0.017435190003801893)).toBeLessThan(1e-12);
    expect(o.headline.timing).toEqual({ effect: expect.closeTo(-0.005418791887943018 + 0.017435190003801893, 9), comparable: "PERIOD" });

    expect(o.waterfall).toEqual({ opening: "0.00", netDeposits: "2500.00", marketGain: "-20.00", fxEffect: "0.00", income: "11.00", fees: "3.00", closing: "2488.00", quality: "MARKET" });
    expectIdentity(o);

    expect(o.headline.benchmark).toMatchObject({
      code: "FTSE_ALL_WORLD",
      symbol: "VWRP.L",
      coverage: { status: "FULL", reason: null, coverageStart: "2025-01-01", clampedWithdrawals: 0, live: null },
      openingSeed: "0.00",
      shadowValue: "2910.00",
      aheadBy: "-422.00"
    });
    expect(Math.abs((o.headline.benchmark?.irr.value ?? 0) - 0.18804887728745342)).toBeLessThan(1e-9);
    expect(o.headline.benchmark?.irrGap).toBeCloseTo(-0.005418791887943018 - 0.18804887728745342, 8);

    expect(o.movers.top.map((m) => [m.instrumentId, m.contribution, m.realised, m.unrealisedChange, m.income, m.isOpen])).toEqual([[ids.alph, "109.00", "49.00", "50.00", "10.00", true]]);
    expect(o.movers.bottom.map((m) => [m.instrumentId, m.contribution, m.isOpen])).toEqual([
      [ids.beta, "-100.00", true],
      [ids.gamma, "-20.00", false]
    ]);

    expect(o.growth.sampling).toBe("DAILY");
    expect(o.growth.points).toHaveLength(90);
    expect(o.growth.points.at(-1)).toMatchObject({ date: END, value: 2488, netInvested: 2500, reference: 2500, gain: -12, periodGain: -12, shadow: 2910 });
    expect(o.growth.points[0]).toMatchObject({ date: "2025-01-01", value: 1000, twrIndex: 1, benchmarkIndex: 1 });
    expect(o.growth.flows).toEqual([
      { date: "2025-01-01", accountId: ids.t, kind: "DEPOSIT", amount: 1000, amountBase: "1000.00", count: 1 },
      { date: "2025-02-01", accountId: ids.g, kind: "DEPOSIT", amount: 2000, amountBase: "2000.00", count: 1 },
      { date: "2025-03-15", accountId: ids.g, kind: "WITHDRAWAL", amount: 500, amountBase: "500.00", count: 1 }
    ]);
    expect(o.instrumentTypes.reduce((s, x) => s + x.weight, 0)).toBeCloseTo(1, 12);
    expect(o.allocation.find((s) => s.isCash)).toMatchObject({ bucket: "CASH", value: "1288.00", periodReturn: null });
    expect(o.errors).toEqual([]);
  });

  it("the waterfall identity holds on every period of the seeded run", async () => {
    const queries: AnalyticsQueryInput[] = PERIOD_KEYS.filter((k) => k !== "CUSTOM").map((period) => ({ period }));
    for (const day of ["2025-01-15", "2025-02-01", "2025-02-28", "2025-03-14", "2025-03-31"]) queries.push({ period: "CUSTOM", from: "2025-01-20", to: day });
    for (const [from, to] of [["2025-01-01", "2025-01-31"], ["2025-02-01", "2025-02-28"], ["2025-03-01", "2025-03-31"], ["2025-03-15", "2025-03-15"]]) queries.push({ period: "CUSTOM", from, to });
    for (const q of queries) {
      for (const accounts of [undefined, { accountIds: [ids.t] }, { accountIds: [ids.g] }] as AnalyticsQueryInput["accounts"][]) {
        const o = await getOverview(vaults.userA, { ...q, accounts });
        expectIdentity(o);
        expect(D(o.headline.periodGain).toFixed(2)).toBe(D(o.headline.value).minus(o.headline.opening).minus(o.headline.netFlows).toFixed(2));
      }
    }
    const march = await getOverview(vaults.userA, { period: "CUSTOM", from: "2025-03-01", to: END });
    expect(march.waterfall).toMatchObject({ opening: "3040.00", netDeposits: "-500.00", income: "1.00", fees: "3.00", closing: "2488.00", marketGain: "-50.00" });
  });

  it("a period starting mid-history seeds the shadow and growth reference with the opening value", async () => {
    const o = await getOverview(vaults.userA, { period: "CUSTOM", from: "2025-02-01", to: END });
    expect(o.headline.opening).toBe("980.00");
    // Shadow: 980 buys 9.8 units at 100 (01-31); +2000 at 110; −500 at 121; × 121 at the end.
    expect(o.headline.benchmark?.shadowValue).toBe(D(980).div(100).plus(D(2000).div(110)).minus(D(500).div(121)).mul(121).toFixed(2));
    expect(o.growth.points[0]).toMatchObject({ date: "2025-01-31", value: 980, reference: 980, periodGain: 0, twrIndex: 1 });
  });
});

describe("scope", () => {
  it("scopes by account id, wrapper, and broker", async () => {
    const t = await getOverview(vaults.userA, { accounts: { accountIds: [ids.t] } });
    expect(t.query).toMatchObject({ accountIds: [ids.t], scopeLabel: "Alpha ISA", scope: { kind: "accounts", empty: false } });
    expect(t.headline).toMatchObject({ value: "1087.00", netInvested: "1000.00", gainAllTime: "87.00" });
    expect(t.headline.irr.value).toBeCloseTo(0.087, 10);
    const gia = await getOverview(vaults.userA, { accounts: { wrapper: "GIA" } });
    expect(gia.query).toMatchObject({ accountIds: [ids.g], scope: { kind: "wrapper", value: "GIA" } });
    expect(gia.headline.value).toBe("1401.00");
    expect(Math.abs((gia.headline.irr.value ?? 0) + 0.053245116891742987)).toBeLessThan(1e-9);
    expect(gia.headline.irr.window).toEqual({ start: "2025-02-01", end: END, days: 59 });
    const broker = await getOverview(vaults.userA, { accounts: { broker: "alpha-broker" } });
    expect(broker.query.accountIds).toEqual([ids.t]);
    expect(broker.query.scopeLabel).toBe("Alpha Broker");
  });

  it("drops a foreign account id; an explicit selection of only foreign ids is the empty scope", async () => {
    const mixed = await getOverview(vaults.userA, { accounts: { accountIds: [ids.t, ids.bAcc] } });
    expect(mixed.query.accountIds).toEqual([ids.t]);
    expect(mixed.headline.value).toBe("1087.00");
    const foreign = await getOverview(vaults.userA, { accounts: { accountIds: [ids.bAcc] } });
    expect(foreign.query).toMatchObject({ accountIds: [], scope: { empty: true } });
    expect(foreign.headline.value).toBe("0.00");
    expect(foreign.growth.points).toEqual([]);
    expect(foreign.trust.accounts).toEqual([]);
    const perf = await getPerformance(vaults.userA, { accounts: { accountIds: [ids.bAcc] } });
    expect(perf.periodTable).toEqual([]);
    const holdings = await getHoldings(vaults.userA, { accounts: { accountIds: [ids.bAcc] }, status: "ALL" });
    expect(holdings.rows).toEqual([]);
    const trust = await getTrustSummary(vaults.userA, [ids.bAcc]);
    expect(trust.accounts).toEqual([]);
  });

  it("reads only the user's own run", async () => {
    const b = await getOverview(vaults.userB, {});
    expect(b.headline.value).toBe(String(50 * 60 + 2500) + ".00");
    expect(b.query.accountIds).toEqual([ids.bAcc]);
    const a = await getHoldings(vaults.userA, { status: "ALL" });
    expect(a.rows.some((r) => r.instrumentId === ids.bOnly)).toBe(false);
  });
});

describe("getPerformance", () => {
  it("period table months sum to their year, with recomputed IRR and TWR", async () => {
    const p = await getPerformance(vaults.userA, {});
    expect(p.periodTable).toHaveLength(1);
    const year = p.periodTable[0];
    expect(year).toMatchObject({ label: "2025 to date", start: "2025-01-01", end: END, partial: true, opening: "0.00", deposits: "3000.00", withdrawals: "500.00", flowCount: 3, gain: "-12.00", income: "11.00", fees: "3.00", closing: "2488.00" });
    expect(year.children?.map((m) => [m.label, m.opening, m.deposits, m.withdrawals, m.gain, m.income, m.fees, m.closing])).toEqual([
      ["Mar 2025", "3040.00", "0.00", "500.00", "-52.00", "1.00", "3.00", "2488.00"],
      ["Feb 2025", "980.00", "2000.00", "0.00", "60.00", "10.00", "0.00", "3040.00"],
      ["Jan 2025", "0.00", "1000.00", "0.00", "-20.00", "0.00", "0.00", "980.00"]
    ]);
    for (const key of ["deposits", "withdrawals", "gain", "income", "fees"] as const) {
      expect(year.children!.reduce((s, m) => s.plus(m[key]), D(0)).toFixed(2)).toBe(year[key]);
    }
    expect(year.children!.reduce((s, m) => s + m.flowCount, 0)).toBe(year.flowCount);
    const feb = year.children![1];
    expect(Math.abs((feb.irr.value ?? 0) - 0.020633689214296119)).toBeLessThan(1e-9);
    expect(feb.twr.value).toBeCloseTo(0.020134228187919323, 12);
    expect(year.twr.value).toBeCloseTo(-0.017435190003801893, 12);
  });

  it("monthly, calendar years, rolling IRR, drawdown, contributions, attribution, and accounts", async () => {
    const p = await getPerformance(vaults.userA, {});
    expect(p.monthly.map((m) => [m.month, m.opening, m.closing, m.netFlows, m.partial])).toEqual([
      [1, "0.00", "980.00", "1000.00", false],
      [2, "980.00", "3040.00", "2000.00", false],
      [3, "3040.00", "2488.00", "-500.00", false]
    ]);
    expect(p.monthly[0].twr).toBeCloseTo(-0.02, 12);
    expect(p.monthly[2].twr).toBeCloseTo(-0.017171343384576265, 12);
    expect(p.calendarYears).toHaveLength(1);
    expect(p.calendarYears[0]).toMatchObject({ year: 2025, partial: true, benchmarkReturn: { status: "OK", basis: "TWR" } });
    expect(p.calendarYears[0].benchmarkReturn?.value).toBeCloseTo(0.21, 12);
    expect(Math.abs((p.calendarYears[0].benchmarkShadowIrr?.value ?? 0) - 0.18804887728745342)).toBeLessThan(1e-9);
    expect(p.rollingIrr.map((r) => [r.date, r.irr12m, r.windowStart, r.sinceInceptionAnnualised])).toEqual([
      ["2025-01-31", null, null, false],
      ["2025-02-28", null, null, false],
      [END, null, null, false]
    ]);
    expect(p.rollingIrr[2].sinceInception).toBeCloseTo(-0.005418791887943018, 9);
    expect(p.rollingIrrMeta).toEqual({ inception: "2025-01-01", basisTransitionDate: "2025-12-31" });
    // The index never regains 1.0: 0.98 after GAMMA, × 1.020134 in February, × 0.982829 in March.
    expect(p.drawdown.max).toEqual({ depth: expect.closeTo(-0.02, 12), peak: "2025-01-19", trough: "2025-01-20", recovered: null, daysToRecover: null });
    expect(p.drawdown.current).toBeCloseTo(-0.017435190003801893, 12);
    expect(p.contributions.defaultGranularity).toBe("MONTH");
    expect(p.contributions.monthly.map((c) => [c.period, c.deposits, c.withdrawals, c.net, c.flowCount])).toEqual([
      ["2025-01", "1000.00", "0.00", "1000.00", 1],
      ["2025-02", "2000.00", "0.00", "2000.00", 1],
      ["2025-03", "0.00", "500.00", "-500.00", 1]
    ]);
    expect(p.attribution).toEqual({ holdings: "-11.00", cashInterest: "1.00", cashFx: "0.00", accountFees: "2.00", other: "0.00", total: "-12.00" });
    const alph = p.holdings.find((h) => h.instrumentId === ids.alph)!;
    expect(alph).toMatchObject({ isOpen: true, openingValue: "0.00", purchaseOutlay: "500.00", capitalDeployed: "500.00", realised: "49.00", unrealised: "50.00", unrealisedChange: "50.00", income: "10.00", total: "109.00", contribution: "109.00", firstDate: "2025-01-01", lastDate: END });
    const gamma = p.holdings.find((h) => h.instrumentId === ids.gamma)!;
    expect(gamma).toMatchObject({ isOpen: false, firstDate: "2025-01-10", lastDate: "2025-01-25", holdingDays: 15, contribution: "-20.00" });
    expect(gamma.irr.value).toBeCloseTo(-0.2, 12);
    expect(p.holdings.map((h) => h.instrumentId)).toEqual([ids.alph, ids.beta, ids.gamma]);
    expect(p.byAccount.map((a) => [a.accountId, a.value, a.netInvested, a.gain, a.firstActivity])).toEqual([
      [ids.g, "1401.00", "1500.00", "-99.00", "2025-02-01"],
      [ids.t, "1087.00", "1000.00", "87.00", "2025-01-01"]
    ]);
    expect(p.benchmarkDuel).toMatchObject({ shadowFinal: "2910.00", actualFinal: "2488.00", aheadBy: "-422.00" });
    expect(p.errors).toEqual([]);
  });
});

describe("getDiversification", () => {
  it("breakdowns, concentration, treemap, and allocation over time", async () => {
    const d = await getDiversification(vaults.userA, { dimension: "account", overTimeDimension: "account" });
    expect(d).toMatchObject({ asOf: END, total: "2488.00", securitiesValue: "1200.00", cashValue: "1288.00", dimension: "account" });
    expect(d.breakdowns.account.map((s) => [s.bucket, s.value, s.holdings])).toEqual([
      [ids.g, "1401.00", 1],
      [ids.t, "1087.00", 1]
    ]);
    expect(d.breakdowns.account[1].periodReturn?.value).toBeCloseTo(0.087, 10);
    expect(d.breakdowns.holding.find((s) => s.bucket === ids.alph)?.periodReturn?.value).toBeCloseTo(
      (await getPerformance(vaults.userA, {})).holdings.find((h) => h.instrumentId === ids.alph)!.irr.value!,
      12
    );
    for (const dim of Object.keys(d.breakdowns) as Array<keyof typeof d.breakdowns>) {
      expect(d.breakdowns[dim].reduce((s, x) => s.plus(x.value), D(0)).toFixed(2)).toBe("2488.00");
    }
    expect(d.breakdowns.currency.map((s) => [s.bucket, s.value])).toEqual([["GBP", "2488.00"]]);
    expect(d.concentration).toMatchObject({ instrumentCount: 2, investedSecuritiesValue: "1200.00", portfolioValue: "2488.00", threshold: 0.1 });
    expect(d.concentration.top1).toBeCloseTo(900 / 2488, 12);
    expect(d.concentration.effectiveN).toBeCloseTo(1 / ((900 / 1200) ** 2 + (300 / 1200) ** 2), 10);
    expect(d.concentration.overThreshold.map((o) => o.instrumentId)).toEqual([ids.beta, ids.alph]);
    expect(d.concentration.cashWeight + d.concentration.fundWeight + d.concentration.singleStockWeight).toBeCloseTo(1, 12);
    expect(d.treemap.map((n) => [n.instrumentId, n.value])).toEqual([
      [ids.beta, "900.00"],
      [null, "787.00"],
      [null, "501.00"],
      [ids.alph, "300.00"]
    ]);
    expect(d.overTime.points.map((p) => [p.date, p.total, p.complete])).toEqual([
      ["2025-01-31", "980.00", true],
      ["2025-02-28", "3040.00", true],
      [END, "2488.00", true]
    ]);
    expect(d.overTime.points[0].values).toEqual({ [ids.t]: "980.00" });
    expect(d.overTime.buckets.map((b) => b.bucket)).toEqual([ids.g, ids.t]);
    expect(d.classifications.map((c) => c.instrumentId).sort()).toEqual([ids.alph, ids.beta, ids.gamma].sort());
  });

  it("a classification override is visible to its owner only; the PUT route refuses an instrument the user never held", async () => {
    session.userId = ids.userA;
    const ok = await putClassification(
      new Request("http://localhost/api/analytics/classifications/x", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sector: "ENERGY", region: "UK" }) }),
      // The route names the instrument by the user's token (review finding 12).
      { params: Promise.resolve({ instrumentToken: instrumentIndex(vaults.userA, ids.alph) }) }
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ resolved: { sector: { value: "ENERGY", source: "user" }, region: { value: "UK", source: "user" } } });

    const a = await getDiversification(vaults.userA, {});
    expect(a.classifications.find((c) => c.instrumentId === ids.alph)).toMatchObject({ resolved: { sector: { value: "ENERGY", source: "user" } }, override: { sector: "ENERGY", region: "UK" } });
    expect(a.breakdowns.sector.find((s) => s.bucket === "ENERGY")?.members.map((m) => m.instrumentId)).toEqual([ids.alph]);
    const b = await getDiversification(vaults.userB, {});
    const bRow = b.classifications.find((c) => c.instrumentId === ids.alph)!;
    expect(bRow.override).toBeNull();
    expect(bRow.resolved.sector.source).not.toBe("user");

    session.userId = ids.userB;
    const refused = await putClassification(
      new Request("http://localhost/api/analytics/classifications/x", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sector: "ENERGY" }) }),
      { params: Promise.resolve({ instrumentToken: instrumentIndex(vaults.userB, ids.gamma) }) }
    );
    expect(refused.status).toBe(404);
    // Another user's token for an instrument this user holds names nothing of this user's either.
    const foreignToken = await putClassification(
      new Request("http://localhost/api/analytics/classifications/x", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sector: "ENERGY" }) }),
      { params: Promise.resolve({ instrumentToken: instrumentIndex(vaults.userA, ids.alph) }) }
    );
    expect(foreignToken.status).toBe(404);
    expect(await listClassifications(prisma, vaults.userB)).toEqual([]);
    expect(await prisma.userInstrumentClassification.count({ where: { userId: ids.userB } })).toBe(0);
    await prisma.userInstrumentClassification.deleteMany({ where: { userId: ids.userA } });
  });
});

describe("getHoldings and getHoldingDetail", () => {
  it("open, closed, and summary rows", async () => {
    const open = await getHoldings(vaults.userA, {});
    expect(open.rows.map((r) => [r.instrumentId, r.accountId, r.quantity, r.value, r.costBasis, r.unrealised, r.realised, r.income, r.totalReturn])).toEqual([
      [ids.beta, ids.g, "100", "900.00", "1000.00", "-100.00", "0.00", "0.00", "-100.00"],
      [ids.alph, ids.t, "5", "300.00", "250.00", "50.00", "49.00", "10.00", "109.00"]
    ]);
    expect(open.rows[1]).toMatchObject({ price: "60", priceCurrency: "GBP", priceBase: "60", averageCost: "50", priceSource: "MARKET", firstAcquired: "2025-01-01", lastDisposed: null, periodTotalReturn: "109.00" });
    expect(open.rows[1].weight).toBeCloseTo(300 / 2488, 12);
    expect(open.summary).toMatchObject({ totalValue: "2488.00", securitiesValue: "1200.00", cashValue: "1288.00", openCount: 2, closedCount: 1 });
    expect(open.summary.cash.map((c) => [c.accountId, c.currency, c.balance, c.value, c.fxMissing])).toEqual([
      [ids.t, "GBP", "787.00", "787.00", false],
      [ids.g, "GBP", "501.00", "501.00", false]
    ]);
    const closed = await getHoldings(vaults.userA, { status: "CLOSED" });
    expect(closed.rows.map((r) => [r.instrumentId, r.isOpen, r.quantity, r.value, r.weight, r.realised, r.lastDisposed, r.price])).toEqual([[ids.gamma, false, "0", "0.00", 0, "-20.00", "2025-01-25", "4"]]);
    const febOnly = await getHoldings(vaults.userA, { status: "ALL", period: "CUSTOM", from: "2025-02-01", to: "2025-02-28" });
    expect(febOnly.rows.find((r) => r.instrumentId === ids.gamma)?.periodTotalReturn).toBeNull();
  });

  it("returns null for an instrument the user never held, or never held in the given account", async () => {
    expect(await getHoldingDetail(vaults.userA, { instrumentId: ids.bOnly })).toBeNull();
    expect(await getHoldingDetail(vaults.userA, { instrumentId: ids.gamma, accountId: ids.g })).toBeNull();
    expect(await getHoldingDetail(vaults.userA, { instrumentId: ids.alph, accountId: ids.bAcc })).toBeNull();
  });

  it("detail figures, trades, and IRR flows", async () => {
    const detail = (await getHoldingDetail(vaults.userA, { instrumentId: ids.alph }))!;
    expect(detail.accountFilter).toBeNull();
    expect(detail.accounts).toEqual([{ id: ids.t, name: "Alpha ISA", wrapper: "ISA", isOpen: true }]);
    expect(detail.summary).toMatchObject({ status: "OPEN", quantity: "5", value: "300.00", costBasis: "250.00", realised: "49.00", income: "10.00", unrealised: "50.00", periodContribution: "109.00", capitalDeployed: "500.00", proceeds: "299.00", firstDate: "2025-01-01", lastDate: null });
    expect(detail.trades.map((t) => [t.date, t.type, t.quantity, t.amountBase, t.fees, t.feesBase])).toEqual([
      ["2025-01-01", "BUY", "10", "-500.00", "0", "0.00"],
      ["2025-03-10", "SELL", "-5", "299.00", "1", "1.00"]
    ]);
    expect(detail.irrFlows.map((f) => [f.date, f.kind, f.amount])).toEqual([
      ["2025-01-01", "BUY", "-500.00"],
      ["2025-02-15", "DIVIDEND", "10.00"],
      ["2025-03-10", "SELL", "299.00"],
      [END, "TERMINAL", "300.00"]
    ]);
    expect(detail.transactions.map((t) => t.type)).toEqual(["SELL", "DIVIDEND", "BUY"]);
    expect(detail.transactions[1].amountBase).toBe("10.00");
    expect(detail.positionSeries.at(-1)).toMatchObject({ date: END, quantity: 5, value: 300, costBasis: 250 });
    expect(detail.priceSeries.length).toBeGreaterThan(80);
    expect(detail.priceSeries.at(-1)).toMatchObject({ date: END, price: 60, splitFactor: 1 });
    const gamma = (await getHoldingDetail(vaults.userA, { instrumentId: ids.gamma, accountId: ids.t }))!;
    expect(gamma.summary).toMatchObject({ status: "CLOSED", lastDate: "2025-01-25", realised: "-20.00" });
    expect(gamma.issues.map((i) => i.kind)).toEqual(["UNRESOLVED_SYMBOL"]);
    expect(gamma.positionSeries.at(-1)).toMatchObject({ date: "2025-01-25", quantity: 0, value: 0 });
  });
});

describe("trust, filters, and states", () => {
  it("trust summary: coverage, issues, accounts", async () => {
    const trust = await getTrustSummary(vaults.userA);
    expect(trust.valuation).toMatchObject({ state: "CURRENT", valuationDate: END });
    expect(trust.coverage).toMatchObject({ asOf: END, marketShare: 1, securitiesValue: "1200.00", marketValue: "1200.00", estimatedValue: "0.00", cashValue: "1288.00", unpricedCount: 0, complete: true });
    expect(trust.issues.map((i) => [i.kind, i.severity, i.count])).toEqual([
      ["VALUE_JUMP", "warn", 1],
      ["UNRESOLVED_SYMBOL", "info", 1]
    ]);
    expect(trust.issues[0].examples[0]).toMatchObject({ instrumentId: ids.beta, name: "Beta Industries plc", date: "2025-03-01", message: "Value fell 10% with no activity." });
    expect(trust.accounts.map((a) => [a.accountId, a.reconciliation])).toEqual([
      [ids.t, "NONE"],
      [ids.g, "NONE"]
    ]);
    const scoped = await getTrustSummary(vaults.userA, [ids.t]);
    expect(scoped.issues.map((i) => i.kind)).toEqual(["UNRESOLVED_SYMBOL"]);
  });

  it("filters list the user's accounts, benchmarks, and settings", async () => {
    const f = await getAnalyticsFilters(vaults.userA);
    expect(f.accounts.map((a) => [a.id, a.firstActivity])).toEqual([
      [ids.t, "2025-01-01"],
      [ids.g, "2025-02-01"]
    ]);
    expect(f).toMatchObject({ inception: "2025-01-01", valuationDate: END, baseCurrency: "GBP", wrappers: ["ISA", "GIA"], settings: { defaultBenchmarkCode: "FTSE_ALL_WORLD", concentrationThreshold: 0.1, timeZone: "Europe/London" } });
    expect(f.benchmarks.map((b) => b.code)).toEqual(["FTSE_ALL_WORLD", "SP500", "FTSE100", "NASDAQ100"]);
  });

  it("the not-built state when there is no active run", async () => {
    const o = await getOverview(vaults.userC, {});
    expect(o.query.run).toBeNull();
    expect(o.query.accountIds).toEqual([ids.cAcc]);
    expect(o.headline.value).toBe("0.00");
    expect(o.growth.points).toEqual([]);
    expect(o.trust.valuation.state).toBe("NOT_BUILT");
    expect((await getPerformance(vaults.userC, {})).monthly).toEqual([]);
    expect((await getHoldings(vaults.userC, {})).rows).toEqual([]);
    expect((await getDiversification(vaults.userC, {})).treemap).toEqual([]);
  });

  it("an unavailable benchmark keeps the comparison present with a reason", async () => {
    const o = await getOverview(vaults.userA, { benchmark: "SP500" });
    expect(o.headline.benchmark).toMatchObject({ code: "SP500", coverage: { status: "UNAVAILABLE", reason: "NO_HISTORY" }, shadowValue: null, aheadBy: null, irr: { status: "NO_BENCHMARK", value: null }, irrGap: null });
    const p = await getPerformance(vaults.userA, { benchmark: "SP500" });
    expect(p.benchmarkDuel).toMatchObject({ code: "SP500", shadowFinal: null, coverage: { status: "UNAVAILABLE" } });
    expect(p.calendarYears[0].benchmarkReturn?.status).toBe("NO_BENCHMARK");
  });
});

describe("coverage at the closing date being analysed (review item 3)", () => {
  it("a historical close with an unpriced holding is incomplete even though the latest close is fully priced", async () => {
    // User E: one GBP account; 10 EPS bought on 2025-01-01 has no usable price until 02-15,
    // then closes at 60. Cash 500 throughout. Synthetic.
    const user = await vaultUser("analytics-e@example.test");
    const broker = await prisma.institution.create({ data: { slug: "epsilon-broker", name: "Epsilon Broker" } });
    const account = await seedAccount(prisma, user.vault, { institutionSlug: broker.slug, name: "Epsilon ISA", accountType: AccountType.ISA, currency: "GBP", durableKey: `${user.id}:e` });
    const eps = await prisma.instrument.create({ data: { name: "Epsilon plc", symbol: "EPS.L", currency: "GBP" } });
    await insertTransactions(prisma, user.vault, [
      { accountId: account.id, type: "DEPOSIT", date: "2025-01-01", amount: "1000" },
      { accountId: account.id, type: "BUY", date: "2025-01-01", amount: "-500", instrumentId: eps.id, quantity: "10", price: "50" }
    ]);
    const run = await createRun(prisma, user.vault, { fromDate: "2025-01-01", toDate: END, latestPriceDate: END });
    const days = dayList("2025-01-01", END);
    const priced = (d: string) => d >= "2025-02-15";
    await insertPositionDays(
      prisma,
      run.id,
      user.id,
      account.id,
      eps.id,
      days.map((d) => ({
        date: d,
        quantity: "10",
        costBasis: "500",
        ...(priced(d) ? { price: "60", value: "600" } : { price: null, priceSource: "UNPRICED" as const, value: "0" }),
        ...(d === "2025-01-01" ? { tradeCash: "-500" } : {})
      }))
    );
    await insertPortfolioDays(
      prisma,
      run.id,
      user.id,
      account.id,
      days.map((d) => ({
        date: d,
        holdingsValue: priced(d) ? "600" : "0",
        cashValue: "500",
        totalValue: priced(d) ? "1100" : "500",
        costBasis: "500",
        unpricedPositions: priced(d) ? 0 : 1,
        ...(d === "2025-01-01" ? { deposits: "1000", externalFlow: "1000" } : {})
      }))
    );

    const historical = await getTrustSummary(user.vault, [account.id], { asOf: "2025-01-31" });
    expect(historical.coverage).toMatchObject({ asOf: "2025-01-31", unpricedCount: 1, complete: false, marketShare: null, cashValue: "500.00" });
    expect(historical.coverage.unpriced.map((p) => p.instrumentId)).toEqual([eps.id]);
    // Operational dates stay those of the latest build.
    expect(historical.valuation).toMatchObject({ valuationDate: END, latestPriceDate: END });

    const latest = await getTrustSummary(user.vault, [account.id]);
    expect(latest.coverage).toMatchObject({ asOf: END, unpricedCount: 0, complete: true, marketShare: 1 });
    // A date past the valuation date is clamped to it.
    expect((await getTrustSummary(user.vault, [account.id], { asOf: "2026-01-01" })).coverage.asOf).toBe(END);

    // Diversification's as-of date is its period end, and coverage on that date decides completeness.
    const january = { period: "CUSTOM" as const, from: "2025-01-01", to: "2025-01-31" };
    const diversification = await getDiversification(user.vault, january);
    expect(diversification.asOf).toBe("2025-01-31");
    expect(diversification.overTime.points.at(-1)).toMatchObject({ date: "2025-01-31", complete: false });
    const pageTrust = await getTrustSummary(user.vault, diversification.query.accountIds, { asOf: diversification.asOf });
    expect(pageTrust.coverage).toMatchObject({ asOf: diversification.asOf, complete: false });
    // Overview computes the same coverage for the same scope and close.
    expect((await getOverview(user.vault, january)).trust.coverage).toEqual(pageTrust.coverage);
  });
});

describe("benchmark history that starts inside the window", () => {
  it("compares the portfolio and the shadow on the same later window, under the full-period hero", async () => {
    const o = await getOverview(vaults.userA, { benchmark: "FTSE100" });
    const b = o.headline.benchmark!;
    expect(b.coverage).toMatchObject({ status: "PARTIAL", reason: "STARTS_AFTER_PERIOD_START", firstQuoteDate: "2025-02-10", coverageStart: "2025-02-11" });
    // Seeded at the portfolio's value on 02-10: T = 10 × 55 + 480 cash; G = 100 × 10 + 1000 cash.
    expect(b.openingSeed).toBe("3030.00");
    // Only G's withdrawal falls inside the comparison window.
    expect(b.matchedNetFlows).toBe("-500.00");
    // Shadow: 3030 buys 15.15 units at 200; −500 at 220 on 03-15; × 220 at the end.
    expect(b.shadowValue).toBe(D(3030).div(200).minus(D(500).div(220)).mul(220).toFixed(2));
    expect(b.matchedIrr?.window).toEqual({ start: "2025-02-11", end: END, days: 49 });
    expect(b.irr.window).toEqual({ start: "2025-02-11", end: END, days: 49 });
    // The hero keeps the full period; the gap is the matched IRR minus the shadow IRR.
    expect(o.headline.irr.window).toEqual({ start: "2025-01-01", end: END, days: 90 });
    expect(Math.abs(b.matchedIrr!.value! - o.headline.irr.value!)).toBeGreaterThan(1e-4);
    expect(b.irrGap).toBeCloseTo(b.matchedIrr!.value! - b.irr.value!, 12);

    const p = await getPerformance(vaults.userA, { benchmark: "FTSE100" });
    const duel = p.benchmarkDuel!;
    expect(duel.coverage).toEqual(b.coverage);
    expect(duel.actualIrr).toEqual(o.headline.irr);
    expect(duel.matchedIrr).toEqual(b.matchedIrr);
    expect(duel.matchedNetFlows).toBe("-500.00");
    expect(duel.irrGap).toBeCloseTo(duel.matchedIrr!.value! - duel.shadowIrr.value!, 12);
  });

  it("at full coverage the matched figures are the period's", async () => {
    const o = await getOverview(vaults.userA, {});
    expect(o.headline.benchmark?.matchedIrr).toEqual(o.headline.irr);
    expect(o.headline.benchmark?.matchedNetFlows).toBe(o.headline.netFlows);
  });
});

describe("display identities with fractional pennies", () => {
  it("every documented identity holds exactly on the rounded strings", async () => {
    // User D: amounts with sub-penny parts, so each part rounds separately.
    const user = await vaultUser("analytics-d@example.test");
    const institution = await prisma.institution.findUniqueOrThrow({ where: { slug: "alpha-broker" } });
    const account = await seedAccount(prisma, user.vault, { institutionSlug: institution.slug, name: "D's ISA", accountType: AccountType.ISA, currency: "GBP", durableKey: `${user.id}:d` });
    const frac = await prisma.instrument.create({ data: { name: "Fraction Holdings plc", symbol: "FRAC.L", currency: "GBP" } });
    await insertTransactions(prisma, user.vault, [
      { accountId: account.id, type: "DEPOSIT", date: "2025-01-01", amount: "1000.005" },
      { accountId: account.id, type: "BUY", date: "2025-01-01", amount: "-500.001", instrumentId: frac.id, quantity: "3", price: "166.667" }
    ]);
    const run = await createRun(prisma, user.vault, { fromDate: "2025-01-01", toDate: END });
    const days = dayList("2025-01-01", END);
    let cash = new Decimal("500.004");
    const positionRows: Array<{ date: string } & PositionValues> = [];
    const portfolioRows = days.map((date, t) => {
      const interest = new Decimal("0.004");
      const fee = t % 9 === 4 ? new Decimal("0.0049") : new Decimal(0);
      const income = date === "2025-02-15" ? new Decimal("0.0012") : new Decimal(0);
      const deposit = date === "2025-02-10" ? new Decimal("10.333333") : date === "2025-03-05" ? new Decimal("-3.141592") : new Decimal(0);
      cash = cash.plus(interest).minus(fee).plus(income).plus(deposit);
      const value = new Decimal("500.001").plus(new Decimal("0.0333").mul(t));
      positionRows.push({ date, quantity: "3", price: value.div(3).toFixed(10), value: value.toFixed(12), costBasis: "500.001", ...(t === 0 ? { tradeCash: "-500.001" } : {}), ...(income.isZero() ? {} : { income: income.toFixed() }) });
      return {
        date,
        holdingsValue: value.toFixed(12),
        cashValue: cash.toFixed(12),
        totalValue: value.plus(cash).toFixed(12),
        interest: interest.toFixed(),
        fees: fee.toFixed(),
        dividends: income.toFixed(),
        ...(t === 0 ? { deposits: "1000.005", externalFlow: "1000.005" } : {}),
        ...(deposit.gt(0) ? { deposits: deposit.toFixed(), externalFlow: deposit.toFixed() } : {}),
        ...(deposit.lt(0) ? { withdrawals: deposit.neg().toFixed(), externalFlow: deposit.toFixed() } : {})
      };
    });
    await insertPositionDays(prisma, run.id, user.id, account.id, frac.id, positionRows);
    await insertPortfolioDays(prisma, run.id, user.id, account.id, portfolioRows);

    const queries: AnalyticsQueryInput[] = [{}, { period: "1M" }, { period: "CUSTOM", from: "2025-02-01", to: "2025-02-28" }, { period: "CUSTOM", from: "2025-01-17", to: "2025-03-09" }];
    for (const q of queries) {
      const o = await getOverview(user.vault, q);
      const h = o.headline;
      expect(waterfallResidual({ opening: D(o.waterfall.opening), netDeposits: D(o.waterfall.netDeposits), marketGain: D(o.waterfall.marketGain), fxEffect: D(o.waterfall.fxEffect), income: D(o.waterfall.income), fees: D(o.waterfall.fees), closing: D(o.waterfall.closing) }).isZero()).toBe(true);
      expect(D(h.value).minus(h.opening).minus(h.netFlows).eq(h.periodGain)).toBe(true);
      expect(D(h.grossDeposits).minus(h.grossWithdrawals).eq(h.netFlows)).toBe(true);
      expect(D(h.lifetimeDeposits).minus(h.lifetimeWithdrawals).eq(h.netInvested)).toBe(true);
      expect(D(h.value).minus(h.netInvested).eq(h.gainAllTime)).toBe(true);
      expect(D(h.securitiesValue).plus(h.cashValue).eq(h.value)).toBe(true);
      expect(o.waterfall.netDeposits).toBe(h.netFlows);
      const p = await getPerformance(user.vault, q);
      for (const year of p.periodTable) {
        for (const key of ["deposits", "withdrawals", "income", "fees", "gain"] as const) {
          expect(year.children!.reduce((s, m) => s.plus(m[key]), D(0)).eq(year[key])).toBe(true);
        }
        for (const row of [year, ...year.children!]) expect(D(row.closing).minus(row.opening).minus(row.deposits).plus(row.withdrawals).eq(row.gain)).toBe(true);
      }
      const a = p.attribution;
      expect(D(a.holdings).plus(a.cashInterest).plus(a.cashFx).minus(a.accountFees).plus(a.other).eq(a.total)).toBe(true);
      expect(a.total).toBe(h.periodGain);
      expect(p.holdings.reduce((s, r) => s.plus(r.contribution), D(0)).eq(a.holdings)).toBe(true);
      for (const r of p.holdings) {
        expect(D(r.realised).plus(r.unrealisedChange).plus(r.income).eq(r.contribution)).toBe(true);
        expect(r.total).toBe(r.contribution);
      }
      for (const y of p.contributions.yearly) {
        expect(p.contributions.monthly.filter((m) => m.period.startsWith(y.period)).reduce((s, m) => s.plus(m.deposits), D(0)).eq(y.deposits)).toBe(true);
      }
      const holdings = await getHoldings(user.vault, { ...q, status: "ALL" });
      for (const r of holdings.rows) {
        expect(D(r.value).minus(r.costBasis).eq(r.unrealised)).toBe(true);
        expect(D(r.realised).plus(r.unrealised).plus(r.income).eq(r.totalReturn)).toBe(true);
      }
      expect(D(holdings.summary.securitiesValue).plus(holdings.summary.cashValue).eq(holdings.summary.totalValue)).toBe(true);
    }
  });
});

describe("local valuation seam", () => {
  it("converts a USD listing's raw closes into GBP through EUR crosses, carrying forward", async () => {
    const symbol = await prisma.marketSymbol.create({ data: { provider: "yahoo", symbol: "WP3TEST", quoteCurrency: "USD" } });
    await prisma.marketPrice.createMany({
      data: [
        { marketSymbolId: symbol.id, date: new Date("2001-03-01T00:00:00Z"), close: "110", fetchedAt: new Date() },
        { marketSymbolId: symbol.id, date: new Date("2001-03-05T00:00:00Z"), close: "121", fetchedAt: new Date() }
      ]
    });
    await prisma.fxRate.createMany({
      data: [
        { source: "frankfurter-ecb", base: "EUR", quote: "USD", date: new Date("2001-03-01T00:00:00Z"), rate: "1.1", fetchedAt: new Date() },
        { source: "frankfurter-ecb", base: "EUR", quote: "GBP", date: new Date("2001-03-01T00:00:00Z"), rate: "0.8", fetchedAt: new Date() }
      ]
    });
    try {
      const series = await loadBaseCurrencySeries(prisma, symbol.id, "GBP", "2001-03-01", "2001-03-06");
      expect(series.map((s) => [s.date, s.close.toFixed(4)])).toEqual([
        ["2001-03-01", "80.0000"],
        ["2001-03-02", "80.0000"],
        ["2001-03-03", "80.0000"],
        ["2001-03-04", "80.0000"],
        ["2001-03-05", "88.0000"],
        ["2001-03-06", "88.0000"]
      ]);
    } finally {
      await prisma.fxRate.deleteMany({ where: { date: { lt: new Date("2002-01-01T00:00:00Z") } } });
      await prisma.marketSymbol.delete({ where: { id: symbol.id } });
    }
  });
});
