import {
  ImportBatchStatus,
  PrismaClient,
  RawPayloadKind,
  TransactionSource,
  type MarketLinkStatus,
  type PortfolioDay,
  type PositionDay,
  type TransactionType
} from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { LocalDate, MarketDataJob } from "@/lib/analytics/types";
import { fromDbDate, toDbDate } from "@/lib/analytics/dates";
import { D } from "@/lib/decimal";
import { getLedgerHoldings } from "@/lib/ledger/holdings";
import { rollbackImportBatch } from "@/lib/ledger/ingestion";
import { storeRawPayload } from "@/lib/raw-payloads";
import { checkClosingAgainstLedger, checkDailyIdentity } from "@/lib/valuation/checks";
import { computeValuation, type PortfolioDayRow, type PositionDayRow } from "@/lib/valuation/engine";
import { computeValuationInputsHash } from "@/lib/valuation/fingerprint";
import { loadValuationInputs } from "@/lib/valuation/inputs";
import { getValuationState, rebuildValuation } from "@/lib/valuation/persist";
import { loadBaseCurrencySeries } from "@/lib/valuation/reference-series";
import { VALUATION_ENGINE_VERSION } from "@/lib/valuation/version";
import { handleValuationJob } from "@/worker/jobs/valuation";
import { resetReferenceData } from "./helpers/reference-data";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) {
  throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
}
const databaseName = new URL(testDatabaseUrl).pathname.replace(/^\//, "");
if (databaseName !== "portfolytics_test") {
  throw new Error(`Refusing to run integration tests against database '${databaseName}'`);
}

const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

/** Valuation day 2024-01-10 in Europe/London. */
const NOW = new Date("2024-01-10T12:00:00.000Z");
const LISTING = "test-wp2-mkt-XYZ";

async function resetDatabase() {
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
  await prisma.institution.deleteMany();
  // Global market data through the shared helper: clears listings, prices, links and FX
  // (benchmarks first, since Benchmark restricts deletes) and re-seeds the benchmark listings.
  await resetReferenceData(prisma);
}

beforeAll(async () => {
  await prisma.$connect();
  const [database] = await prisma.$queryRaw<Array<{ name: string }>>`SELECT current_database() AS name`;
  if (database?.name !== "portfolytics_test") {
    throw new Error(`Refusing to run integration tests against database '${database?.name}'`);
  }
});

beforeEach(resetDatabase);

afterAll(async () => {
  await resetDatabase();
  await prisma.$disconnect();
});

let dedup = 0;

async function createUser(email: string) {
  return prisma.user.create({ data: { email, passwordHash: "integration-test-only" } });
}

async function createT212Account(userId: string, key = "t212") {
  const institution = await prisma.institution.upsert({
    where: { slug: "trading212" },
    create: { slug: "trading212", name: "Trading 212" },
    update: {}
  });
  return prisma.account.create({
    data: { userId, institutionId: institution.id, name: "Trading 212 ISA", currency: "GBP", accountType: "ISA", durableKey: key }
  });
}

async function createInstrument(symbol: string, currency = "USD") {
  return prisma.instrument.create({ data: { name: `${symbol} Corp`, symbol, currency } });
}

async function addTransaction(params: {
  userId: string;
  accountId: string;
  instrumentId?: string | null;
  type: TransactionType;
  date?: LocalDate;
  at?: string;
  currency?: string;
  quantity?: string | null;
  price?: string | null;
  amount: string;
  fxRate?: string | null;
  importBatchId?: string;
}) {
  dedup += 1;
  return prisma.transaction.create({
    data: {
      userId: params.userId,
      accountId: params.accountId,
      instrumentId: params.instrumentId ?? null,
      importBatchId: params.importBatchId,
      source: TransactionSource.MANUAL,
      type: params.type,
      tradeDate: new Date(params.at ?? `${params.date}T12:00:00.000Z`),
      currency: params.currency ?? "GBP",
      quantity: params.quantity ?? null,
      price: params.price ?? null,
      amount: params.amount,
      fxRate: params.fxRate ?? null,
      dedupKey: `wp2-${dedup}`
    }
  });
}

async function createListing(id: string, symbol: string, quoteCurrency: string | null, closes: Record<LocalDate, string>) {
  await prisma.marketSymbol.create({ data: { id, provider: "yahoo", symbol, quoteCurrency } });
  const fetchedAt = new Date();
  await prisma.marketPrice.createMany({
    data: Object.entries(closes).map(([date, close]) => ({ marketSymbolId: id, date: toDbDate(date), close, fetchedAt }))
  });
}

async function linkInstrument(instrumentId: string, marketSymbolId: string | null, status: MarketLinkStatus = "RESOLVED") {
  await prisma.instrumentMarketLink.create({
    data: { instrumentId, marketSymbolId, status, method: "manual", candidates: [], checkedAt: new Date() }
  });
}

async function addFx(byDate: Record<LocalDate, Record<string, string>>) {
  const fetchedAt = new Date();
  for (const [date, quotes] of Object.entries(byDate)) {
    await prisma.fxRate.createMany({
      data: Object.entries(quotes).map(([quote, rate]) => ({ source: "frankfurter-ecb", base: "EUR", quote, date: toDbDate(date), rate, fetchedAt }))
    });
  }
}

/** The TECH_PLAN 8.1 golden portfolio, written to the database. */
async function seedGolden(email = "golden@example.com") {
  const user = await createUser(email);
  const account = await createT212Account(user.id);
  const xyz = await createInstrument("XYZ");
  await createListing(LISTING, "XYZ", "USD", {
    "2024-01-02": "100",
    "2024-01-03": "110",
    "2024-01-04": "56",
    "2024-01-05": "57",
    "2024-01-08": "60"
  });
  await prisma.marketSplit.create({ data: { marketSymbolId: LISTING, exDate: toDbDate("2024-01-04"), numerator: "2", denominator: "1" } });
  await linkInstrument(xyz.id, LISTING);
  await addFx({
    "2024-01-02": { GBP: "1", USD: "1.25" },
    "2024-01-03": { GBP: "1", USD: "1.10" },
    "2024-01-08": { GBP: "1", USD: "1.20" },
    "2024-01-09": { GBP: "1", USD: "1.20" }
  });
  const base = { userId: user.id, accountId: account.id };
  await addTransaction({ ...base, type: "DEPOSIT", date: "2024-01-02", amount: "10000" });
  await addTransaction({ ...base, instrumentId: xyz.id, type: "BUY", date: "2024-01-02", currency: "USD", quantity: "10", price: "100", amount: "-1000", fxRate: "1.25" });
  await addTransaction({ ...base, instrumentId: xyz.id, type: "SPLIT", at: "2024-01-04T08:00:00.000Z", currency: "USD", quantity: "10", amount: "0" });
  await addTransaction({ ...base, instrumentId: xyz.id, type: "DIVIDEND", date: "2024-01-05", currency: "USD", amount: "2.20", fxRate: "1.10" });
  await addTransaction({ ...base, instrumentId: xyz.id, type: "SELL", date: "2024-01-08", currency: "USD", quantity: "-20", price: "60", amount: "1200", fxRate: "1.20" });
  return { user, account, xyz };
}

function toPortfolioRow(row: PortfolioDay): PortfolioDayRow {
  return {
    accountId: row.accountId,
    date: fromDbDate(row.date),
    holdingsValue: D(row.holdingsValue),
    cashValue: D(row.cashValue),
    totalValue: D(row.totalValue),
    deposits: D(row.deposits),
    withdrawals: D(row.withdrawals),
    externalFlow: D(row.externalFlow),
    dividends: D(row.dividends),
    interest: D(row.interest),
    fees: D(row.fees),
    fxEffect: D(row.fxEffect),
    realisedGain: D(row.realisedGain),
    costBasis: D(row.costBasis),
    marketPricedValue: D(row.marketPricedValue),
    unpricedPositions: row.unpricedPositions,
    otherCash: D(0)
  };
}

function toPositionRow(row: PositionDay): PositionDayRow {
  return {
    accountId: row.accountId,
    instrumentId: row.instrumentId,
    date: fromDbDate(row.date),
    quantity: D(row.quantity),
    price: row.price === null ? null : D(row.price),
    priceCurrency: row.priceCurrency,
    priceDate: row.priceDate ? fromDbDate(row.priceDate) : null,
    priceSource: row.priceSource,
    fxRate: row.fxRate === null ? null : D(row.fxRate),
    value: D(row.value),
    tradeCash: D(row.tradeCash),
    income: D(row.income),
    fees: D(row.fees),
    fxEffect: D(row.fxEffect),
    realisedGain: D(row.realisedGain),
    costBasis: D(row.costBasis),
    inKindFlow: D(row.inKindFlow)
  };
}

async function activeRunId(userId: string) {
  return (await prisma.valuationState.findUnique({ where: { userId } }))?.activeRunId ?? null;
}

describe.sequential("valuation against Postgres", () => {
  it("builds the golden portfolio through rebuildValuation and stores the unit expectations", async () => {
    const { user, xyz } = await seedGolden();
    const result = await rebuildValuation(prisma, user.id, { now: NOW });
    expect(result.status).toBe("BUILT");
    expect(await activeRunId(user.id)).toBe(result.runId);

    const run = await prisma.valuationRun.findUniqueOrThrow({ where: { id: result.runId } });
    expect(run).toMatchObject({ status: "SUCCEEDED", baseCurrency: "GBP", timeZone: "Europe/London", engineVersion: VALUATION_ENGINE_VERSION });
    expect(fromDbDate(run.fromDate!)).toBe("2024-01-02");
    expect(fromDbDate(run.toDate!)).toBe("2024-01-10");
    expect(run.latestPriceDate).toBeNull();
    expect(run.stats).toMatchObject({ portfolioDayRows: 9, positionDayRows: 7, splitCheck: { matched: 1, missingInLedger: 0, missingInMarketData: 0 } });

    const days = await prisma.portfolioDay.findMany({ where: { userId: user.id, runId: run.id }, orderBy: { date: "asc" } });
    const positions = await prisma.positionDay.findMany({ where: { userId: user.id, runId: run.id }, orderBy: { date: "asc" } });
    expect(days).toHaveLength(9);
    expect(positions).toHaveLength(7);
    const dayOn = (date: string) => days.find((d) => fromDbDate(d.date) === date)!;
    const positionOn = (date: string) => positions.find((p) => fromDbDate(p.date) === date)!;

    expect(dayOn("2024-01-02").totalValue.toString()).toBe("10000");
    expect(dayOn("2024-01-03").holdingsValue.toString()).toBe("1000");
    expect(dayOn("2024-01-03").fxEffect.toString()).toBe("120");
    expect(dayOn("2024-01-04").holdingsValue.toString()).toBe("1018.181818181818");
    expect(dayOn("2024-01-05").dividends.toString()).toBe("2");
    expect(dayOn("2024-01-08").realisedGain.toString()).toBe("200");
    expect(dayOn("2024-01-08").fxEffect.toString()).toBe("-90.909090909091");
    expect(dayOn("2024-01-10").totalValue.toString()).toBe("10202");
    expect(positionOn("2024-01-03")).toMatchObject({ instrumentId: xyz.id, priceSource: "MARKET", priceCurrency: "USD" });
    expect(positionOn("2024-01-03").fxRate?.toString()).toBe("0.9090909091");
    expect(positionOn("2024-01-06").priceDate && fromDbDate(positionOn("2024-01-06").priceDate!)).toBe("2024-01-05");
    expect(positionOn("2024-01-08").tradeCash.toString()).toBe("1000");

    // Stored rows equal the in-memory computation and satisfy the identity exactly.
    const memory = computeValuation(await loadValuationInputs(prisma, user.id, { valuationDate: "2024-01-10" }));
    const stored = { portfolioDays: days.map(toPortfolioRow), positionDays: positions.map(toPositionRow) };
    expect(stored.portfolioDays.map((d) => [d.date, d.totalValue.toFixed(), d.fxEffect.toFixed()])).toEqual(
      memory.portfolioDays.map((d) => [d.date, d.totalValue.toFixed(), d.fxEffect.toFixed()])
    );
    expect(checkDailyIdentity(stored)).toEqual([]);
    expect(checkClosingAgainstLedger(memory, await getLedgerHoldings(prisma, user.id), "GBP")).toEqual([]);
    expect(await prisma.valuationIssue.count({ where: { runId: run.id } })).toBe(0);
  });

  it("skips an unchanged rebuild and reports the state as current", async () => {
    const { user } = await seedGolden();
    const first = await rebuildValuation(prisma, user.id, { now: NOW });
    const second = await rebuildValuation(prisma, user.id, { now: NOW });
    expect(second).toEqual({ status: "SKIPPED_UNCHANGED", runId: first.runId });
    const state = await getValuationState(prisma, user.id, { now: NOW });
    expect(state).toMatchObject({ isCurrent: true, running: false });
    expect(state.activeRun?.id).toBe(first.runId);

    const forced = await rebuildValuation(prisma, user.id, { now: NOW, force: true });
    expect(forced.status).toBe("BUILT");
    expect(forced.runId).not.toBe(first.runId);
    // The superseded run and its rows are gone.
    expect(await prisma.valuationRun.findUnique({ where: { id: first.runId } })).toBeNull();
    expect(await prisma.portfolioDay.count({ where: { runId: first.runId } })).toBe(0);
    // A new valuation date changes the hash.
    expect(await computeValuationInputsHash(prisma, user.id, "2024-01-11")).not.toBe(state.currentHash);
  });

  it("rebuilds after an import batch is rolled back, with its rows gone", async () => {
    const { user, account } = await seedGolden();
    const extra = await createInstrument("ABC", "GBP");
    const raw = await storeRawPayload({ prisma, userId: user.id, kind: RawPayloadKind.CSV_TEXT, provider: "test", content: "abc" });
    const batch = await prisma.importBatch.create({
      data: { userId: user.id, rawPayloadId: raw.id, status: ImportBatchStatus.COMMITTED, source: TransactionSource.CSV, committedAt: new Date() }
    });
    await addTransaction({ userId: user.id, accountId: account.id, instrumentId: extra.id, type: "BUY", date: "2024-01-09", quantity: "5", price: "10", amount: "-50", importBatchId: batch.id });

    const before = await rebuildValuation(prisma, user.id, { now: NOW });
    expect(before.status).toBe("BUILT");
    expect(await prisma.positionDay.count({ where: { runId: before.runId, instrumentId: extra.id } })).toBe(2);
    const hashBefore = (await getValuationState(prisma, user.id, { now: NOW })).currentHash;

    await rollbackImportBatch(prisma, user.id, batch.id);
    const state = await getValuationState(prisma, user.id, { now: NOW });
    expect(state.currentHash).not.toBe(hashBefore);
    expect(state.isCurrent).toBe(false);

    const after = await rebuildValuation(prisma, user.id, { now: NOW });
    expect(after.status).toBe("BUILT");
    expect(await prisma.positionDay.count({ where: { runId: after.runId, instrumentId: extra.id } })).toBe(0);
    expect((await prisma.portfolioDay.findFirstOrThrow({ where: { runId: after.runId, date: toDbDate("2024-01-10") } })).totalValue.toString()).toBe("10202");
  });

  it("changes the hash when a market price row arrives, with or without a lastChangedAt bump", async () => {
    const { user } = await seedGolden();
    const built = await rebuildValuation(prisma, user.id, { now: NOW });
    const hash = await computeValuationInputsHash(prisma, user.id, "2024-01-10");

    await prisma.marketPrice.create({ data: { marketSymbolId: LISTING, date: toDbDate("2024-01-09"), close: "61", fetchedAt: new Date() } });
    const afterRow = await computeValuationInputsHash(prisma, user.id, "2024-01-10");
    expect(afterRow).not.toBe(hash);

    await prisma.marketSymbol.update({ where: { id: LISTING }, data: { lastChangedAt: new Date(Date.now() + 1_000) } });
    expect(await computeValuationInputsHash(prisma, user.id, "2024-01-10")).not.toBe(afterRow);

    const rebuilt = await rebuildValuation(prisma, user.id, { now: NOW });
    expect(rebuilt.status).toBe("BUILT");
    expect(rebuilt.runId).not.toBe(built.runId);
  });

  it("returns BUSY while another build runs, and readers keep seeing the old run until the swap", async () => {
    const { user } = await seedGolden();
    const old = await rebuildValuation(prisma, user.id, { now: NOW });
    const oldRows = await prisma.portfolioDay.count({ where: { runId: old.runId } });

    let observed: { active: string | null; oldRows: number; newRows: number; concurrent: string } | null = null;
    const next = await rebuildValuation(prisma, user.id, {
      now: NOW,
      force: true,
      hooks: {
        afterRowsInserted: async (runId) => {
          const concurrent = await rebuildValuation(prisma, user.id, { now: NOW, force: true });
          observed = {
            active: await activeRunId(user.id),
            oldRows: await prisma.portfolioDay.count({ where: { runId: (await activeRunId(user.id)) ?? "" } }),
            newRows: await prisma.portfolioDay.count({ where: { runId } }),
            concurrent: concurrent.status
          };
        }
      }
    });
    expect(next.status).toBe("BUILT");
    expect(observed).toEqual({ active: old.runId, oldRows, newRows: oldRows, concurrent: "BUSY" });
    expect(await activeRunId(user.id)).toBe(next.runId);
  });

  it("a failed build leaves the previous run active and no partial rows", async () => {
    const { user } = await seedGolden();
    const old = await rebuildValuation(prisma, user.id, { now: NOW });
    let failedRunId = "";
    await expect(
      rebuildValuation(prisma, user.id, {
        now: NOW,
        force: true,
        hooks: {
          afterRowsInserted: (runId) => {
            failedRunId = runId;
            throw new Error("simulated failure after insert");
          }
        }
      })
    ).rejects.toThrow("simulated failure after insert");
    expect(await activeRunId(user.id)).toBe(old.runId);
    const failed = await prisma.valuationRun.findUniqueOrThrow({ where: { id: failedRunId } });
    expect(failed).toMatchObject({ status: "FAILED", errorMessage: "simulated failure after insert" });
    expect(await prisma.portfolioDay.count({ where: { runId: failedRunId } })).toBe(0);
    expect(await prisma.positionDay.count({ where: { runId: failedRunId } })).toBe(0);
    expect(await prisma.portfolioDay.count({ where: { runId: old.runId } })).toBe(9);
    // The next build is not blocked by the failed run.
    expect((await rebuildValuation(prisma, user.id, { now: NOW, force: true })).status).toBe("BUILT");
  });

  it("keeps tenants apart: shared instrument and prices, separate rows, cascading deletes", async () => {
    const { user: alice, xyz } = await seedGolden("alice@example.com");
    const bob = await createUser("bob@example.com");
    const bobAccount = await createT212Account(bob.id, "t212-bob");
    await addTransaction({ userId: bob.id, accountId: bobAccount.id, type: "DEPOSIT", date: "2024-01-03", amount: "500" });
    await addTransaction({ userId: bob.id, accountId: bobAccount.id, instrumentId: xyz.id, type: "BUY", date: "2024-01-03", currency: "USD", quantity: "1", price: "110", amount: "-110", fxRate: "1.10" });

    const aliceRun = await rebuildValuation(prisma, alice.id, { now: NOW });
    const bobRun = await rebuildValuation(prisma, bob.id, { now: NOW });
    expect(aliceRun.status).toBe("BUILT");
    expect(bobRun.status).toBe("BUILT");

    const bobAccounts = await prisma.portfolioDay.findMany({ where: { runId: bobRun.runId }, distinct: ["accountId"], select: { accountId: true, userId: true } });
    expect(bobAccounts).toEqual([{ accountId: bobAccount.id, userId: bob.id }]);
    const bobPositions = await prisma.positionDay.findMany({ where: { runId: bobRun.runId }, distinct: ["accountId"], select: { accountId: true } });
    expect(bobPositions).toEqual([{ accountId: bobAccount.id }]);
    // Bob's ledger has no SPLIT row, so the shared provider split is flagged for Bob only.
    const bobLast = await prisma.positionDay.findFirstOrThrow({ where: { runId: bobRun.runId, date: toDbDate("2024-01-04") } });
    expect(bobLast.quantity.toString()).toBe("1");
    expect(await prisma.valuationIssue.count({ where: { runId: bobRun.runId, kind: "SPLIT_MISSING_IN_LEDGER" } })).toBe(1);
    expect(await prisma.valuationIssue.count({ where: { runId: aliceRun.runId, kind: "SPLIT_MISSING_IN_LEDGER" } })).toBe(0);

    await prisma.user.delete({ where: { id: alice.id } });
    expect(await prisma.valuationRun.count({ where: { userId: alice.id } })).toBe(0);
    expect(await prisma.portfolioDay.count({ where: { userId: alice.id } })).toBe(0);
    expect(await prisma.valuationRun.count({ where: { userId: bob.id } })).toBe(1);
    expect(await prisma.positionDay.count({ where: { runId: bobRun.runId } })).toBeGreaterThan(0);
  });

  it("recovers a RUNNING run abandoned for more than 15 minutes", async () => {
    const { user, account } = await seedGolden();
    const stale = await prisma.valuationRun.create({
      data: {
        userId: user.id,
        status: "RUNNING",
        inputsHash: "stale",
        engineVersion: 1,
        baseCurrency: "GBP",
        timeZone: "Europe/London",
        startedAt: new Date(Date.now() - 20 * 60 * 1_000)
      }
    });
    await prisma.portfolioDay.create({
      data: {
        runId: stale.id, accountId: account.id, userId: user.id, date: toDbDate("2024-01-02"),
        holdingsValue: "0", cashValue: "0", totalValue: "0", deposits: "0", withdrawals: "0", externalFlow: "0",
        dividends: "0", interest: "0", fees: "0", fxEffect: "0", realisedGain: "0", costBasis: "0", marketPricedValue: "0"
      }
    });
    await prisma.valuationRun.create({
      data: { userId: user.id, status: "FAILED", inputsHash: "other", engineVersion: 1, baseCurrency: "GBP", timeZone: "Europe/London" }
    });
    expect((await getValuationState(prisma, user.id, { now: NOW })).running).toBe(false);

    const result = await rebuildValuation(prisma, user.id, { now: NOW });
    expect(result.status).toBe("BUILT");
    expect(await prisma.portfolioDay.count({ where: { runId: stale.id } })).toBe(0);
    expect(await prisma.valuationRun.count({ where: { userId: user.id, status: "RUNNING" } })).toBe(0);
    expect(await prisma.valuationRun.findMany({ where: { userId: user.id }, select: { id: true } })).toEqual([{ id: result.runId }]);
  });

  it("a fresh RUNNING run blocks with BUSY and shows as running", async () => {
    const { user } = await seedGolden();
    await prisma.valuationRun.create({
      data: { userId: user.id, status: "RUNNING", inputsHash: "x", engineVersion: 1, baseCurrency: "GBP", timeZone: "Europe/London" }
    });
    expect(await rebuildValuation(prisma, user.id, { now: NOW })).toEqual({ status: "BUSY" });
    expect((await getValuationState(prisma, user.id, { now: NOW })).running).toBe(true);
  });

  it("the job handler builds without market data and asks for a refresh of unlinked instruments", async () => {
    const user = await createUser("handler@example.com");
    const account = await createT212Account(user.id);
    const fund = await createInstrument("FND", "GBX");
    await addTransaction({ userId: user.id, accountId: account.id, type: "DEPOSIT", date: "2026-11-01", amount: "100" });
    await addTransaction({ userId: user.id, accountId: account.id, instrumentId: fund.id, type: "BUY", date: "2026-11-02", currency: "GBX", quantity: "10", price: "500", amount: "-5000" });

    const enqueued: Array<{ jobId: string; data: MarketDataJob }> = [];
    const deps = {
      prisma,
      enqueueMarketDataRefresh: async (jobId: string, data: MarketDataJob) => {
        enqueued.push({ jobId, data });
      },
      now: () => new Date("2026-11-21T09:30:00.000Z")
    };
    const first = await handleValuationJob({ userId: user.id, reason: "manual" }, deps);
    expect(first.status).toBe("BUILT");
    expect(enqueued).toEqual([{ jobId: `marketdata-new-${Math.floor(Date.parse("2026-11-21T09:30:00.000Z") / 3_600_000)}`, data: { kind: "refresh", reason: "new-instruments" } }]);

    const positions = await prisma.positionDay.findMany({ where: { runId: first.runId }, orderBy: { date: "desc" }, take: 1 });
    expect(positions[0]).toMatchObject({ priceSource: "TRADE_CARRIED", priceCurrency: "GBX" });
    expect(positions[0].value.toString()).toBe("50");
    const issues = await prisma.valuationIssue.findMany({ where: { runId: first.runId }, select: { kind: true, severity: true } });
    expect(issues).toEqual([{ kind: "UNRESOLVED_SYMBOL", severity: "warn" }]);

    const second = await handleValuationJob({ userId: user.id, reason: "scheduled" }, deps);
    expect(second).toEqual({ status: "SKIPPED_UNCHANGED", runId: first.runId });
    expect(enqueued).toHaveLength(1);
  });

  it("stores UNPRICED rows with null price fields and counts them on the account", async () => {
    const user = await createUser("unpriced@example.com");
    const account = await createT212Account(user.id);
    const gift = await createInstrument("GFT", "GBP");
    await linkInstrument(gift.id, null, "NO_MARKET_DATA");
    await addTransaction({ userId: user.id, accountId: account.id, instrumentId: gift.id, type: "TRANSFER_IN", date: "2024-01-08", quantity: "3", amount: "0" });
    const built = await rebuildValuation(prisma, user.id, { now: NOW });
    expect(built.status).toBe("BUILT");
    const rows = await prisma.positionDay.findMany({ where: { runId: built.runId }, orderBy: { date: "asc" } });
    expect(rows).toHaveLength(3);
    expect(rows[2]).toMatchObject({ priceSource: "UNPRICED", price: null, priceCurrency: null, priceDate: null, fxRate: null });
    expect(rows[2].value.toString()).toBe("0");
    const last = await prisma.portfolioDay.findFirstOrThrow({ where: { runId: built.runId, date: toDbDate("2024-01-10") } });
    expect(last.unpricedPositions).toBe(1);
    const kinds = (await prisma.valuationIssue.findMany({ where: { runId: built.runId }, select: { kind: true, severity: true } })).map((i) => `${i.kind}:${i.severity}`).sort();
    expect(kinds).toEqual(["IN_KIND_TRANSFER:info", "UNPRICED_POSITION:error"]);
  });

  it("loads a benchmark series in base currency from pence closes and FX", async () => {
    await createListing("test-wp2-mkt-BENCH", "BENCH.L", "GBX", { "2024-01-02": "1000", "2024-01-04": "1010" });
    await createListing("test-wp2-mkt-USBENCH", "USBENCH", "USD", { "2024-01-01": "50" });
    await addFx({ "2024-01-01": { GBP: "0.8", USD: "1.0" } });
    const series = await loadBaseCurrencySeries(prisma, "test-wp2-mkt-BENCH", "GBP", "2024-01-01", "2024-01-05");
    expect(series.map((p) => [p.date, p.close.toString(), p.stale])).toEqual([
      ["2024-01-02", "10", false],
      ["2024-01-03", "10", false],
      ["2024-01-04", "10.1", false],
      ["2024-01-05", "10.1", false]
    ]);
    const usd = await loadBaseCurrencySeries(prisma, "test-wp2-mkt-USBENCH", "GBP", "2024-01-03", "2024-01-03");
    expect(usd.map((p) => [p.date, p.close.toString()])).toEqual([["2024-01-03", "40"]]);
    expect(await loadBaseCurrencySeries(prisma, "mkt_yahoo_VWRP_L", "GBP", "2024-01-01", "2024-01-05")).toEqual([]);
  });
});
