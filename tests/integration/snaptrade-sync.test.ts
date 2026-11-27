import {
  ConnectionMethod,
  ConnectionStatus,
  PrismaClient,
  RawPayloadKind,
  ReplayStatus,
  SyncRunStatus,
  TransactionSource
} from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createImportPreview } from "@/lib/ledger/ingestion";
import { runReconciliation } from "@/lib/ledger/reconciliation";
import { storeRawPayload } from "@/lib/raw-payloads";
import {
  applySnapTradeSyncOutcome,
  runSnapTradeLiveSync,
  type SnapTradeFetcher
} from "@/lib/snaptrade/sync";
import type { SnapTradeRawResponse } from "@/lib/snaptrade/client";
import { getProviderSyncStatus } from "@/lib/snaptrade/provider-status";
import { shouldSkipSnapTradeSync } from "@/lib/snaptrade/sync-policy";
import { getSnapTradeSyncStatus } from "@/lib/snaptrade/sync-status";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) {
  throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
}
const databaseName = new URL(testDatabaseUrl).pathname.replace(/^\//, "");
if (databaseName !== "portfolytics_test") {
  throw new Error(`Refusing to run integration tests against database '${databaseName}'`);
}

const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

async function resetDatabase() {
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
  await prisma.institution.deleteMany();
}

beforeAll(async () => {
  await prisma.$connect();
  const [database] = await prisma.$queryRaw<Array<{ name: string }>>`
    SELECT current_database() AS name
  `;
  if (database?.name !== "portfolytics_test") {
    throw new Error(`Refusing to run integration tests against database '${database?.name}'`);
  }
});

beforeEach(resetDatabase);

afterAll(async () => {
  await resetDatabase();
  await prisma.$disconnect();
});

const NOW = () => new Date("2026-08-30T12:00:00.000Z");

async function createSnapTradeContext(email: string) {
  const user = await prisma.user.create({
    data: { email, passwordHash: "integration-test-only" }
  });
  const institution = await prisma.institution.upsert({
    where: { slug: "snaptrade" },
    update: {},
    create: { slug: "snaptrade", name: "SnapTrade" }
  });
  const connection = await prisma.brokerConnection.create({
    data: {
      userId: user.id,
      institutionId: institution.id,
      method: ConnectionMethod.SNAPTRADE,
      status: ConnectionStatus.NEEDS_SETUP,
      displayName: "SnapTrade BYOK",
      externalId: "snaptrade-byok"
    }
  });
  return { user, connection };
}

async function createSyncRun(userId: string, connectionId: string) {
  return prisma.syncRun.create({
    data: { userId, connectionId, status: SyncRunStatus.RUNNING }
  });
}

const T212_ACCOUNT = {
  id: "st-acct-1",
  brokerage_authorization: "auth-1",
  name: "Trading 212 ISA",
  number: "T212-123",
  institution_account_id: "ia-999",
  institution_name: "Trading 212",
  account_category: "INVESTMENT",
  raw_type: "Stocks ISA",
  is_paper: false,
  created_date: "2026-08-01T00:00:00Z",
  balance: { total: { amount: 1010.5, currency: "GBP" } },
  sync_status: {
    transactions: { initial_sync_completed: true, last_successful_sync: "2026-08-29" },
    holdings: { initial_sync_completed: true, last_successful_sync: "2026-08-29T04:00:00Z" }
  },
  status: "open"
};

const VWRP_SYMBOL = {
  id: "sym-vwrp",
  symbol: "VWRP.L",
  raw_symbol: "VWRP",
  description: "Vanguard FTSE All-World",
  currency: { code: "GBP" },
  exchange: { code: "LSE" },
  figi_code: "BBG00KKR03D0"
};

const DEFAULT_ACTIVITIES = [
  {
    id: "act-deposit-1",
    type: "CONTRIBUTION",
    trade_date: "2026-08-10T09:00:00Z",
    settlement_date: "2026-08-10T09:00:00Z",
    currency: { code: "GBP" },
    amount: 1010,
    fee: 0,
    description: "Card deposit",
    institution: "Trading 212"
  },
  {
    id: "act-buy-1",
    type: "BUY",
    trade_date: "2026-08-11T14:30:00Z",
    settlement_date: "2026-08-13T00:00:00Z",
    currency: { code: "GBP" },
    units: 8,
    price: 90,
    amount: -720,
    fee: 0,
    description: "Buy VWRP",
    institution: "Trading 212",
    symbol: VWRP_SYMBOL
  }
];

const DEFAULT_POSITIONS = {
  results: [
    {
      instrument: {
        kind: "etf",
        id: "inst-vwrp",
        symbol: "VWRP.L",
        raw_symbol: "VWRP",
        description: "Vanguard FTSE All-World",
        currency: "GBP",
        exchange: "LSE",
        figi_instrument: { figi_code: "BBG00KKR03D0" }
      },
      units: 8,
      price: 90.5,
      currency: "GBP"
    }
  ],
  data_freshness: { as_of: "2026-08-29T14:30:00Z" }
};

const DEFAULT_BALANCES = [{ currency: { code: "GBP" }, cash: 290, buying_power: 290 }];

type FetcherCall = {
  endpoint: string;
  accountId?: string;
  params?: { startDate?: string; offset: number; limit: number };
};

function makeFetcher(config: {
  accounts?: unknown | (() => unknown);
  activities?: (accountId: string, params: { startDate?: string; offset: number; limit: number }) => unknown;
  positions?: (accountId: string) => unknown;
  balances?: (accountId: string) => unknown;
}): SnapTradeFetcher & { calls: FetcherCall[] } {
  let requestCounter = 0;
  const raw = (value: unknown): SnapTradeRawResponse => {
    if (value instanceof Error) throw value;
    requestCounter += 1;
    return { body: JSON.stringify(value), requestId: `req-${requestCounter}` };
  };
  const calls: FetcherCall[] = [];
  return {
    calls,
    listAccounts: async () => {
      calls.push({ endpoint: "accounts" });
      const value = config.accounts;
      return raw(typeof value === "function" ? (value as () => unknown)() : value ?? [T212_ACCOUNT]);
    },
    listActivities: async (accountId, params) => {
      calls.push({ endpoint: "activities", accountId, params });
      return raw(
        config.activities
          ? config.activities(accountId, params)
          : { data: DEFAULT_ACTIVITIES, pagination: { offset: params.offset, limit: params.limit, total: DEFAULT_ACTIVITIES.length } }
      );
    },
    listPositions: async (accountId) => {
      calls.push({ endpoint: "positions", accountId });
      return raw(config.positions ? config.positions(accountId) : DEFAULT_POSITIONS);
    },
    listBalances: async (accountId) => {
      calls.push({ endpoint: "balances", accountId });
      return raw(config.balances ? config.balances(accountId) : DEFAULT_BALANCES);
    }
  };
}

async function runSync(params: {
  userId: string;
  connectionId: string;
  fetcher: SnapTradeFetcher;
  force?: boolean;
}) {
  const syncRun = await createSyncRun(params.userId, params.connectionId);
  const startedAt = new Date();
  const outcome = await runSnapTradeLiveSync({
    prisma,
    userId: params.userId,
    connectionId: params.connectionId,
    syncRunId: syncRun.id,
    fetcher: params.fetcher,
    force: params.force ?? true,
    now: NOW
  });
  await applySnapTradeSyncOutcome({
    prisma,
    userId: params.userId,
    connectionId: params.connectionId,
    syncRunId: syncRun.id,
    startedAt,
    outcome
  });
  return { outcome, syncRunId: syncRun.id };
}

describe.sequential("live SnapTrade sync against Postgres", () => {
  it("reports pending provider history and retries on the next scheduler tick, then returns to six-hour syncs", async () => {
    const { user, connection } = await createSnapTradeContext("pending-history@example.com");
    await runSync({
      userId: user.id, connectionId: connection.id,
      fetcher: makeFetcher({
        accounts: [{ ...T212_ACCOUNT, sync_status: { ...T212_ACCOUNT.sync_status,
          transactions: { initial_sync_completed: false, last_successful_sync: null } } }],
        activities: () => ({ data: [], pagination: { total: 0 } })
      })
    });
    const pending = await getSnapTradeSyncStatus(prisma, user.id);
    expect(pending).toMatchObject({
      automatic: true, intervalMinutes: 15,
      provider: { accountCount: 1, transactionsPending: 1, holdingsPending: 0 },
      latestRun: { status: "SUCCEEDED", inserted: 0, responsesReceived: 4, errors: 0 }
    });
    // The prior run finished five seconds after the scheduler tick. A full
    // 15-minute cooldown would incorrectly skip this next tick.
    const updated = await prisma.brokerConnection.update({ where: { id: connection.id }, data: {
      lastSyncedAt: new Date(NOW().getTime() - (15 * 60 - 5) * 1000)
    } });
    expect(await shouldSkipSnapTradeSync(prisma, updated, NOW())).toBe(false);
    const fetcher = makeFetcher({});
    const second = await runSync({ userId: user.id, connectionId: connection.id, fetcher, force: false });
    expect(second.outcome.skipped).toBe(false);
    expect(second.outcome.counts.inserted).toBe(2);
    const complete = await getSnapTradeSyncStatus(prisma, user.id);
    expect(complete).toMatchObject({ intervalMinutes: 360,
      provider: { transactionsPending: 0 }, latestRun: { inserted: 2, status: "SUCCEEDED" } });
    const recent = await prisma.brokerConnection.update({ where: { id: connection.id }, data: { lastSyncedAt: NOW() } });
    expect(await shouldSkipSnapTradeSync(prisma, recent, new Date(NOW().getTime() + 15 * 60_000))).toBe(true);
    expect(await shouldSkipSnapTradeSync(prisma, recent, new Date(NOW().getTime() + 6 * 60 * 60_000))).toBe(false);
  });

  it("reports committed progress while a run is still active without exposing raw financial data or diagnostics", async () => {
    const { user, connection } = await createSnapTradeContext("visible-progress@example.com");
    const syncRun = await createSyncRun(user.id, connection.id);
    await runSnapTradeLiveSync({ prisma, userId: user.id, connectionId: connection.id,
      syncRunId: syncRun.id, fetcher: makeFetcher({}), force: true, now: NOW });
    await prisma.syncRun.update({ where: { id: syncRun.id }, data: { errorMessage: "private diagnostic" } });
    const status = await getSnapTradeSyncStatus(prisma, user.id);
    expect(status.latestRun).toMatchObject({ status: "RUNNING", inserted: 2, responsesReceived: 4, finishedAt: null });
    const text = JSON.stringify(status);
    expect(text).not.toContain("private diagnostic");
    expect(text).not.toContain("T212-123");
    expect(text).not.toContain("VWRP");
    expect(text).not.toContain("st-acct-1");
  });

  it("scopes readiness and run status to the authenticated user's connection", async () => {
    const alice = await createSnapTradeContext("status-alice@example.com");
    const bob = await createSnapTradeContext("status-bob@example.com");
    await runSync({ userId: alice.user.id, connectionId: alice.connection.id, fetcher: makeFetcher({}) });
    expect(await getProviderSyncStatus(prisma, bob.user.id, alice.connection.id)).toBeNull();
    expect(await getSnapTradeSyncStatus(prisma, bob.user.id)).toMatchObject({
      connection: { id: bob.connection.id }, provider: null, latestRun: null
    });
  });

  it("does not infer pending history from missing flags or retry permanently unavailable holdings faster", async () => {
    const { user, connection } = await createSnapTradeContext("unknown-readiness@example.com");
    await runSync({ userId: user.id, connectionId: connection.id, fetcher: makeFetcher({
      accounts: [{ ...T212_ACCOUNT, sync_status: {
        transactions: {}, holdings: { initial_sync_completed: false, holdings_unavailable: true }
      } }]
    }) });
    expect(await getSnapTradeSyncStatus(prisma, user.id)).toMatchObject({
      intervalMinutes: 360, provider: { transactionsPending: 0, holdingsPending: 0, holdingsUnavailable: 1 }
    });
  });

  it("reports pending holdings and pauses automatic retries for a broken connection", async () => {
    const { user, connection } = await createSnapTradeContext("pending-holdings@example.com");
    await runSync({ userId: user.id, connectionId: connection.id, fetcher: makeFetcher({
      accounts: [{ ...T212_ACCOUNT, sync_status: { ...T212_ACCOUNT.sync_status,
        holdings: { initial_sync_completed: false } } }]
    }) });
    expect(await getSnapTradeSyncStatus(prisma, user.id)).toMatchObject({
      automatic: true, intervalMinutes: 15, provider: { holdingsPending: 1 }
    });
    await prisma.brokerConnection.update({ where: { id: connection.id }, data: { status: "BROKEN" } });
    expect(await getSnapTradeSyncStatus(prisma, user.id)).toMatchObject({ automatic: false });
  });

  it("syncs accounts, activities, positions, and cash raw-first and reconciles MATCHED", async () => {
    const { user, connection } = await createSnapTradeContext("snaptrade-live@example.com");
    const fetcher = makeFetcher({});

    const { outcome, syncRunId } = await runSync({
      userId: user.id,
      connectionId: connection.id,
      fetcher
    });

    expect(outcome.status).toBe(SyncRunStatus.SUCCEEDED);
    expect(outcome.errors).toEqual([]);
    expect(outcome.counts.inserted).toBe(2);

    const account = await prisma.account.findFirstOrThrow({
      where: { userId: user.id },
      include: { institution: true }
    });
    expect(account.durableKey).toBe("trading-212:inst:ia-999");
    expect(account.externalId).toBe("st-acct-1");
    expect(account.brokerAccountRef).toBe("T212-123");
    expect(account.accountType).toBe("ISA");
    expect(account.connectionId).toBe(connection.id);
    expect(account.institution.slug).toBe("trading-212");

    const transactions = await prisma.transaction.findMany({
      where: { userId: user.id },
      orderBy: { tradeDate: "asc" },
      include: { instrument: true }
    });
    expect(transactions).toHaveLength(2);
    expect(transactions[0].type).toBe("DEPOSIT");
    expect(transactions[0].amount.toString()).toBe("1010");
    expect(transactions[0].source).toBe(TransactionSource.SNAPTRADE);
    expect(transactions[0].rawPayloadId).not.toBeNull();
    expect(transactions[1].type).toBe("BUY");
    expect(transactions[1].amount.toString()).toBe("-720");
    expect(transactions[1].quantity?.toString()).toBe("8");
    expect(transactions[1].externalId).toBe("act-buy-1");
    expect(transactions[1].instrument?.figi).toBe("BBG00KKR03D0");

    const aliases = await prisma.instrumentAlias.findMany({
      where: { instrumentId: transactions[1].instrumentId!, source: "snaptrade" }
    });
    expect(aliases.map((alias) => alias.aliasType).sort()).toEqual(
      expect.arrayContaining(["symbol", "universal_symbol_id"])
    );

    const snapshotSets = await prisma.brokerSnapshotSet.findMany({
      where: { userId: user.id },
      include: { positions: true, cashBalances: true, rawPayload: true },
      orderBy: { createdAt: "asc" }
    });
    expect(snapshotSets).toHaveLength(2);
    const positionSet = snapshotSets.find((set) => set.positionsComplete);
    const cashSet = snapshotSets.find((set) => set.cashComplete);
    expect(positionSet).toBeDefined();
    expect(positionSet!.cashComplete).toBe(false);
    expect(positionSet!.asOf.toISOString()).toBe("2026-08-29T14:30:00.000Z");
    expect(positionSet!.positions).toHaveLength(1);
    expect(positionSet!.positions[0].quantity.toString()).toBe("8");
    expect(positionSet!.rawPayload?.syncRunId).toBe(syncRunId);
    expect(cashSet).toBeDefined();
    expect(cashSet!.positionsComplete).toBe(false);
    expect(cashSet!.asOf.toISOString()).toBe("2026-08-29T04:00:00.000Z");
    expect(cashSet!.cashBalances[0].balance.toString()).toBe("290");
    expect(cashSet!.cashBalances[0].currency).toBe("GBP");

    const payloads = await prisma.rawPayload.findMany({ where: { userId: user.id } });
    expect(payloads).toHaveLength(4);
    expect(payloads.every((payload) => payload.syncRunId === syncRunId)).toBe(true);
    expect(payloads.every((payload) => payload.replayStatus === ReplayStatus.PARSED)).toBe(true);
    expect(payloads.every((payload) => payload.provider === "snaptrade")).toBe(true);

    const syncRun = await prisma.syncRun.findUniqueOrThrow({ where: { id: syncRunId } });
    expect(syncRun.status).toBe(SyncRunStatus.SUCCEEDED);
    expect(syncRun.insertedCount).toBe(2);
    expect(syncRun.errorCount).toBe(0);
    expect(syncRun.cursorAfter).toMatchObject({
      accounts: {
        "trading-212:inst:ia-999": {
          activitiesSyncedThrough: "2026-08-29",
          snapTradeAccountId: "st-acct-1"
        }
      }
    });
    expect(Array.isArray(syncRun.providerRequestIds)).toBe(true);
    expect(syncRun.providerRequestIds).toHaveLength(4);

    const updatedConnection = await prisma.brokerConnection.findUniqueOrThrow({
      where: { id: connection.id }
    });
    expect(updatedConnection.status).toBe(ConnectionStatus.ACTIVE);
    expect(updatedConnection.lastSyncedAt).not.toBeNull();
    expect(updatedConnection.consecutiveFailures).toBe(0);

    const reconciliation = await runReconciliation(prisma, user.id);
    expect(reconciliation.status).toBe("MATCHED");
    const items = await prisma.reconciliationItem.findMany({
      where: { reconciliationRunId: reconciliation.id }
    });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((item) => item.status === "MATCHED")).toBe(true);
    expect(items.every((item) => item.brokerSnapshotSetId !== null)).toBe(true);
  });

  it("is idempotent on re-sync and requests only the watermark overlap window", async () => {
    const { user, connection } = await createSnapTradeContext("snaptrade-idem@example.com");
    await runSync({ userId: user.id, connectionId: connection.id, fetcher: makeFetcher({}) });

    const fetcher = makeFetcher({});
    const { outcome } = await runSync({ userId: user.id, connectionId: connection.id, fetcher });

    expect(outcome.status).toBe(SyncRunStatus.SUCCEEDED);
    expect(outcome.counts.inserted).toBe(0);
    expect(outcome.counts.duplicate).toBe(2);

    const activityCall = fetcher.calls.find((call) => call.endpoint === "activities");
    // Watermark 2026-08-29 minus the 7-day overlap.
    expect(activityCall?.params?.startDate).toBe("2026-08-22");

    expect(await prisma.transaction.count({ where: { userId: user.id } })).toBe(2);
    // Evidence accumulates as new sets; reconciliation picks the newest.
    expect(await prisma.brokerSnapshotSet.count({ where: { userId: user.id } })).toBe(4);
  });

  it("keeps ledger identity when the SnapTrade account id rotates", async () => {
    const { user, connection } = await createSnapTradeContext("snaptrade-rotate@example.com");
    await runSync({ userId: user.id, connectionId: connection.id, fetcher: makeFetcher({}) });

    const rotated = { ...T212_ACCOUNT, id: "st-acct-2-after-reconnect" };
    const fetcher = makeFetcher({
      accounts: [rotated],
      activities: (_accountId, params) => ({
        data: DEFAULT_ACTIVITIES,
        pagination: { offset: params.offset, limit: params.limit, total: 2 }
      })
    });
    const { outcome } = await runSync({ userId: user.id, connectionId: connection.id, fetcher });

    expect(outcome.status).toBe(SyncRunStatus.SUCCEEDED);
    expect(outcome.counts.duplicate).toBe(2);
    const accounts = await prisma.account.findMany({ where: { userId: user.id } });
    expect(accounts).toHaveLength(1);
    expect(accounts[0].durableKey).toBe("trading-212:inst:ia-999");
    expect(accounts[0].externalId).toBe("st-acct-2-after-reconnect");
    expect(fetcher.calls.some((call) => call.accountId === "st-acct-2-after-reconnect")).toBe(true);
  });

  it("matches by account number when the institution id appears later, without forking", async () => {
    const { user, connection } = await createSnapTradeContext("snaptrade-number@example.com");
    const numberOnly = { ...T212_ACCOUNT, institution_account_id: null };
    await runSync({
      userId: user.id,
      connectionId: connection.id,
      fetcher: makeFetcher({ accounts: [numberOnly] })
    });

    const first = await prisma.account.findFirstOrThrow({ where: { userId: user.id } });
    expect(first.durableKey).toBe("trading-212:num:T212-123");

    await runSync({ userId: user.id, connectionId: connection.id, fetcher: makeFetcher({}) });

    const accounts = await prisma.account.findMany({ where: { userId: user.id } });
    expect(accounts).toHaveLength(1);
    expect(accounts[0].durableKey).toBe("trading-212:num:T212-123");
    expect(accounts[0].externalId).toBe("st-acct-1");
  });

  it("refuses to map two SnapTrade accounts onto one ledger account", async () => {
    const { user, connection } = await createSnapTradeContext("snaptrade-ambiguous@example.com");
    const duplicate = { ...T212_ACCOUNT, id: "st-acct-9", number: "OTHER-1" };
    const fetcher = makeFetcher({ accounts: [T212_ACCOUNT, duplicate] });

    const { outcome } = await runSync({ userId: user.id, connectionId: connection.id, fetcher });

    expect(outcome.status).toBe(SyncRunStatus.PARTIAL);
    expect(outcome.errors.join(" ")).toContain("both map to ledger account");
    expect(await prisma.account.count({ where: { userId: user.id } })).toBe(1);
    // Only the first claimant synced data.
    expect(fetcher.calls.filter((call) => call.endpoint === "activities")).toHaveLength(1);
  });

  it("skips holdings evidence when the brokerage hides holdings, keeping reconciliation STALE not wrong", async () => {
    const { user, connection } = await createSnapTradeContext("snaptrade-hidden@example.com");
    const hidden = {
      ...T212_ACCOUNT,
      sync_status: {
        transactions: T212_ACCOUNT.sync_status.transactions,
        holdings: { initial_sync_completed: true, holdings_unavailable: true }
      }
    };
    const fetcher = makeFetcher({ accounts: [hidden] });

    const { outcome } = await runSync({ userId: user.id, connectionId: connection.id, fetcher });

    expect(outcome.status).toBe(SyncRunStatus.SUCCEEDED);
    expect(fetcher.calls.some((call) => call.endpoint === "positions")).toBe(false);
    expect(fetcher.calls.some((call) => call.endpoint === "balances")).toBe(false);
    expect(await prisma.brokerSnapshotSet.count({ where: { userId: user.id } })).toBe(0);
    expect(await prisma.transaction.count({ where: { userId: user.id } })).toBe(2);

    const reconciliation = await runReconciliation(prisma, user.id);
    expect(reconciliation.status).toBe("STALE");
  });

  it("marks the balances payload FAILED when a cash value is unknown and continues as PARTIAL", async () => {
    const { user, connection } = await createSnapTradeContext("snaptrade-nullcash@example.com");
    const fetcher = makeFetcher({
      balances: () => [{ currency: { code: "GBP" }, cash: null }]
    });

    const { outcome, syncRunId } = await runSync({
      userId: user.id,
      connectionId: connection.id,
      fetcher
    });

    expect(outcome.status).toBe(SyncRunStatus.PARTIAL);
    expect(outcome.errors.join(" ")).toContain("cash");

    const failedPayload = await prisma.rawPayload.findFirstOrThrow({
      where: { userId: user.id, sourceRef: "snaptrade:balances:st-acct-1" }
    });
    expect(failedPayload.replayStatus).toBe(ReplayStatus.FAILED);
    expect(failedPayload.errorMessage).toContain("cash");

    const sets = await prisma.brokerSnapshotSet.findMany({ where: { userId: user.id } });
    expect(sets).toHaveLength(1);
    expect(sets[0].positionsComplete).toBe(true);

    const syncRun = await prisma.syncRun.findUniqueOrThrow({ where: { id: syncRunId } });
    expect(syncRun.status).toBe(SyncRunStatus.PARTIAL);
    expect(syncRun.errorCount).toBeGreaterThan(0);
  });

  it("records a transient endpoint failure as PARTIAL while other evidence lands", async () => {
    const { user, connection } = await createSnapTradeContext("snaptrade-transient@example.com");
    const fetcher = makeFetcher({
      positions: () => Object.assign(new Error("SnapTrade request failed (503)"), { upstreamStatus: 503 })
    });

    const { outcome } = await runSync({ userId: user.id, connectionId: connection.id, fetcher });

    expect(outcome.status).toBe(SyncRunStatus.PARTIAL);
    expect(outcome.authFailure).toBe(false);
    expect(outcome.errors.join(" ")).toContain("positions:st-acct-1");

    const sets = await prisma.brokerSnapshotSet.findMany({ where: { userId: user.id } });
    expect(sets).toHaveLength(1);
    expect(sets[0].cashComplete).toBe(true);

    const updatedConnection = await prisma.brokerConnection.findUniqueOrThrow({
      where: { id: connection.id }
    });
    expect(updatedConnection.status).toBe(ConnectionStatus.ACTIVE);
    expect(updatedConnection.consecutiveFailures).toBe(1);
    expect(updatedConnection.lastSyncedAt).not.toBeNull();
  });

  it("marks the connection BROKEN on an upstream auth failure", async () => {
    const { user, connection } = await createSnapTradeContext("snaptrade-auth@example.com");
    const fetcher = makeFetcher({
      accounts: () => {
        throw Object.assign(new Error("SnapTrade request failed (401)"), { upstreamStatus: 401 });
      }
    });

    const { outcome, syncRunId } = await runSync({
      userId: user.id,
      connectionId: connection.id,
      fetcher
    });

    expect(outcome.status).toBe(SyncRunStatus.FAILED);
    expect(outcome.authFailure).toBe(true);

    const syncRun = await prisma.syncRun.findUniqueOrThrow({ where: { id: syncRunId } });
    expect(syncRun.status).toBe(SyncRunStatus.FAILED);
    expect(syncRun.errorMessage).toContain("401");

    const updatedConnection = await prisma.brokerConnection.findUniqueOrThrow({
      where: { id: connection.id }
    });
    expect(updatedConnection.status).toBe(ConnectionStatus.BROKEN);
    expect(updatedConnection.consecutiveFailures).toBe(1);
  });

  it("goes STALE after repeated non-auth failures", async () => {
    const { user, connection } = await createSnapTradeContext("snaptrade-stale@example.com");
    await prisma.brokerConnection.update({
      where: { id: connection.id },
      data: { status: ConnectionStatus.ACTIVE, consecutiveFailures: 2 }
    });
    const fetcher = makeFetcher({
      accounts: () => {
        throw Object.assign(new Error("SnapTrade request failed (503)"), { upstreamStatus: 503 });
      }
    });

    const { outcome } = await runSync({ userId: user.id, connectionId: connection.id, fetcher });

    expect(outcome.status).toBe(SyncRunStatus.FAILED);
    const updatedConnection = await prisma.brokerConnection.findUniqueOrThrow({
      where: { id: connection.id }
    });
    expect(updatedConnection.status).toBe(ConnectionStatus.STALE);
    expect(updatedConnection.consecutiveFailures).toBe(3);
  });

  it("preserves changed economics as reviewable conflicts instead of overwriting", async () => {
    const { user, connection } = await createSnapTradeContext("snaptrade-conflict@example.com");
    await runSync({ userId: user.id, connectionId: connection.id, fetcher: makeFetcher({}) });

    const changedBuy = { ...DEFAULT_ACTIVITIES[1], amount: -725 };
    const fetcher = makeFetcher({
      activities: (_accountId, params) => ({
        data: [DEFAULT_ACTIVITIES[0], changedBuy],
        pagination: { offset: params.offset, limit: params.limit, total: 2 }
      })
    });
    const { outcome, syncRunId } = await runSync({
      userId: user.id,
      connectionId: connection.id,
      fetcher
    });

    expect(outcome.status).toBe(SyncRunStatus.SUCCEEDED);
    expect(outcome.counts.conflict).toBe(1);
    expect(outcome.counts.duplicate).toBe(1);
    expect(outcome.counts.inserted).toBe(0);

    const transaction = await prisma.transaction.findFirstOrThrow({
      where: { userId: user.id, externalId: "act-buy-1" }
    });
    expect(transaction.amount.toString()).toBe("-720");

    const conflictRow = await prisma.importRow.findFirstOrThrow({
      where: { importBatch: { userId: user.id }, disposition: "CONFLICT" }
    });
    expect(conflictRow.transactionId).toBe(transaction.id);

    const syncRun = await prisma.syncRun.findUniqueOrThrow({ where: { id: syncRunId } });
    expect(syncRun.conflictCount).toBe(1);
  });

  it("skips a recent sync unless forced", async () => {
    const { user, connection } = await createSnapTradeContext("snaptrade-skip@example.com");
    await prisma.brokerConnection.update({
      where: { id: connection.id },
      data: {
        status: ConnectionStatus.ACTIVE,
        lastSyncedAt: new Date(NOW().getTime() - 60 * 60 * 1000)
      }
    });

    const fetcher = makeFetcher({});
    const { outcome, syncRunId } = await runSync({
      userId: user.id,
      connectionId: connection.id,
      fetcher,
      force: false
    });

    expect(outcome.skipped).toBe(true);
    expect(outcome.status).toBe(SyncRunStatus.SUCCEEDED);
    expect(fetcher.calls).toHaveLength(0);
    const syncRun = await prisma.syncRun.findUniqueOrThrow({ where: { id: syncRunId } });
    expect(syncRun.status).toBe(SyncRunStatus.SUCCEEDED);

    const forced = makeFetcher({});
    const result = await runSync({
      userId: user.id,
      connectionId: connection.id,
      fetcher: forced,
      force: true
    });
    expect(result.outcome.skipped).toBe(false);
    expect(forced.calls.length).toBeGreaterThan(0);
  });

  it("ignores non-investment accounts", async () => {
    const { user, connection } = await createSnapTradeContext("snaptrade-deposit@example.com");
    const bankAccount = {
      ...T212_ACCOUNT,
      id: "st-bank-1",
      number: "BANK-1",
      institution_account_id: "bank-ia",
      institution_name: "Some Bank",
      account_category: "DEPOSIT"
    };
    const fetcher = makeFetcher({ accounts: [T212_ACCOUNT, bankAccount] });

    const { outcome } = await runSync({ userId: user.id, connectionId: connection.id, fetcher });

    expect(outcome.status).toBe(SyncRunStatus.SUCCEEDED);
    const accounts = await prisma.account.findMany({ where: { userId: user.id } });
    expect(accounts).toHaveLength(1);
    expect(accounts[0].externalId).toBe("st-acct-1");
  });

  it("holds accounts new to the ledger while the hold switch is on, then admits them", async () => {
    const { user, connection } = await createSnapTradeContext("snaptrade-hold@example.com");
    await runSync({ userId: user.id, connectionId: connection.id, fetcher: makeFetcher({}) });

    // A newly linked broker whose initial data SnapTrade has not fetched yet.
    const newBrokerAccount = {
      ...T212_ACCOUNT,
      id: "st-ibkr-1",
      number: "U1234567",
      institution_account_id: "ibkr-ia-1",
      institution_name: "Interactive Brokers",
      sync_status: {
        transactions: { initial_sync_completed: false, last_successful_sync: null },
        holdings: { initial_sync_completed: false, last_successful_sync: null }
      }
    };
    const accounts = [T212_ACCOUNT, newBrokerAccount];
    const activities = (accountId: string) =>
      accountId === "st-ibkr-1"
        ? { data: [], pagination: { total: 0 } }
        : { data: DEFAULT_ACTIVITIES, pagination: { total: DEFAULT_ACTIVITIES.length } };

    const heldFetcher = makeFetcher({ accounts, activities });
    const syncRun = await createSyncRun(user.id, connection.id);
    const startedAt = new Date();
    const held = await runSnapTradeLiveSync({
      prisma, userId: user.id, connectionId: connection.id, syncRunId: syncRun.id,
      fetcher: heldFetcher, force: true, holdNewAccounts: true, now: NOW
    });
    await applySnapTradeSyncOutcome({
      prisma, userId: user.id, connectionId: connection.id, syncRunId: syncRun.id, startedAt, outcome: held
    });

    expect(held).toMatchObject({ status: SyncRunStatus.SUCCEEDED, heldAccounts: 1 });
    expect(held.counts).toMatchObject({ inserted: 0, duplicate: 2 });
    expect(heldFetcher.calls.some((call) => call.accountId === "st-ibkr-1")).toBe(false);
    const whileHeld = await prisma.account.findMany({ where: { userId: user.id } });
    expect(whileHeld.map((account) => account.externalId)).toEqual(["st-acct-1"]);
    expect(await prisma.institution.count({ where: { slug: "interactive-brokers" } })).toBe(0);

    // The held account's pending initial data does not count toward readiness, so the
    // account that does sync is not put on 15-minute retries.
    expect(await getProviderSyncStatus(prisma, user.id, connection.id, { holdNewAccounts: true }))
      .toMatchObject({ accountCount: 1, transactionsPending: 0, holdingsPending: 0 });
    expect(await getProviderSyncStatus(prisma, user.id, connection.id, { holdNewAccounts: false }))
      .toMatchObject({ accountCount: 2, transactionsPending: 1, holdingsPending: 1 });
    const recent = await prisma.brokerConnection.update({
      where: { id: connection.id },
      data: { lastSyncedAt: new Date(NOW().getTime() - 20 * 60_000) }
    });
    const previous = process.env.SNAPTRADE_HOLD_NEW_ACCOUNTS;
    try {
      process.env.SNAPTRADE_HOLD_NEW_ACCOUNTS = "true";
      expect(await shouldSkipSnapTradeSync(prisma, recent, NOW())).toBe(true);
      process.env.SNAPTRADE_HOLD_NEW_ACCOUNTS = "false";
      expect(await shouldSkipSnapTradeSync(prisma, recent, NOW())).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.SNAPTRADE_HOLD_NEW_ACCOUNTS;
      else process.env.SNAPTRADE_HOLD_NEW_ACCOUNTS = previous;
    }

    const admitFetcher = makeFetcher({ accounts, activities });
    const admitted = await runSync({ userId: user.id, connectionId: connection.id, fetcher: admitFetcher });
    expect(admitted.outcome.heldAccounts).toBe(0);
    expect(admitFetcher.calls.some((call) => call.accountId === "st-ibkr-1")).toBe(true);
    const afterAdmit = await prisma.account.findMany({ where: { userId: user.id }, orderBy: { createdAt: "asc" } });
    expect(afterAdmit.map((account) => account.durableKey)).toEqual([
      "trading-212:inst:ia-999",
      "interactive-brokers:inst:ibkr-ia-1"
    ]);
  });

  it("pages by the provider's reported total even when pages are short", async () => {
    const { user, connection } = await createSnapTradeContext("snaptrade-paging@example.com");
    const fetcher = makeFetcher({
      activities: (_accountId, params) => ({
        data: DEFAULT_ACTIVITIES.slice(params.offset, params.offset + 1),
        pagination: { offset: params.offset, limit: params.limit, total: DEFAULT_ACTIVITIES.length }
      })
    });

    const { outcome } = await runSync({ userId: user.id, connectionId: connection.id, fetcher });

    expect(outcome.status).toBe(SyncRunStatus.SUCCEEDED);
    expect(outcome.counts.inserted).toBe(2);
    expect(
      fetcher.calls
        .filter((call) => call.endpoint === "activities")
        .map((call) => call.params?.offset)
    ).toEqual([0, 1]);
    expect(outcome.cursorAfter).toMatchObject({
      accounts: { "trading-212:inst:ia-999": { activitiesSyncedThrough: "2026-08-29" } }
    });
  });

  it("does not advance the watermark when the provider truncates before its reported total", async () => {
    const { user, connection } = await createSnapTradeContext("snaptrade-truncated@example.com");
    const fetcher = makeFetcher({
      activities: (_accountId, params) => ({
        data: params.offset === 0 ? [DEFAULT_ACTIVITIES[0]] : [],
        pagination: { offset: params.offset, limit: params.limit, total: 5 }
      })
    });

    const { outcome } = await runSync({ userId: user.id, connectionId: connection.id, fetcher });

    expect(outcome.status).toBe(SyncRunStatus.PARTIAL);
    expect(outcome.errors.join(" ")).toContain("before the reported total");
    expect(outcome.counts.inserted).toBe(1);
    const cursor = outcome.cursorAfter as { accounts: Record<string, { activitiesSyncedThrough?: string }> };
    expect(cursor.accounts["trading-212:inst:ia-999"]?.activitiesSyncedThrough).toBeUndefined();
  });

  it("counts PARTIAL runs toward staleness and recovers on a clean run", async () => {
    const { user, connection } = await createSnapTradeContext("snaptrade-partial-stale@example.com");
    await prisma.brokerConnection.update({
      where: { id: connection.id },
      data: { status: ConnectionStatus.ACTIVE, consecutiveFailures: 2 }
    });
    const failing = makeFetcher({
      positions: () => Object.assign(new Error("SnapTrade request failed (503)"), { upstreamStatus: 503 })
    });

    const partial = await runSync({ userId: user.id, connectionId: connection.id, fetcher: failing });
    expect(partial.outcome.status).toBe(SyncRunStatus.PARTIAL);
    let updated = await prisma.brokerConnection.findUniqueOrThrow({ where: { id: connection.id } });
    expect(updated.status).toBe(ConnectionStatus.STALE);
    expect(updated.consecutiveFailures).toBe(3);
    expect(updated.lastSyncedAt).not.toBeNull();

    const clean = await runSync({ userId: user.id, connectionId: connection.id, fetcher: makeFetcher({}) });
    expect(clean.outcome.status).toBe(SyncRunStatus.SUCCEEDED);
    updated = await prisma.brokerConnection.findUniqueOrThrow({ where: { id: connection.id } });
    expect(updated.status).toBe(ConnectionStatus.ACTIVE);
    expect(updated.consecutiveFailures).toBe(0);
  });

  it("does not let a sync outcome update another user's run or connection", async () => {
    const owner = await createSnapTradeContext("snaptrade-owner@example.com");
    const other = await createSnapTradeContext("snaptrade-other@example.com");
    const syncRun = await createSyncRun(owner.user.id, owner.connection.id);
    const outcome = await runSnapTradeLiveSync({
      prisma,
      userId: owner.user.id,
      connectionId: owner.connection.id,
      syncRunId: syncRun.id,
      fetcher: makeFetcher({}),
      force: true,
      now: NOW
    });
    expect(outcome.status).toBe(SyncRunStatus.SUCCEEDED);

    await applySnapTradeSyncOutcome({
      prisma,
      userId: other.user.id,
      connectionId: owner.connection.id,
      syncRunId: syncRun.id,
      startedAt: new Date(),
      outcome
    });

    const untouchedRun = await prisma.syncRun.findUniqueOrThrow({ where: { id: syncRun.id } });
    expect(untouchedRun.status).toBe(SyncRunStatus.RUNNING);
    expect(untouchedRun.insertedCount).toBe(0);
    const untouchedConnection = await prisma.brokerConnection.findUniqueOrThrow({
      where: { id: owner.connection.id }
    });
    expect(untouchedConnection.status).toBe(ConnectionStatus.NEEDS_SETUP);
    expect(untouchedConnection.lastSyncedAt).toBeNull();
  });

  it("stages a cash-bearing activity with no amount as INVALID instead of a zero-cost trade", async () => {
    const { user, connection } = await createSnapTradeContext("snaptrade-noamount@example.com");
    const fetcher = makeFetcher({
      activities: (_accountId, params) => ({
        data: [{ ...DEFAULT_ACTIVITIES[1], amount: null }],
        pagination: { offset: params.offset, limit: params.limit, total: 1 }
      })
    });

    const { outcome } = await runSync({ userId: user.id, connectionId: connection.id, fetcher });

    expect(outcome.status).toBe(SyncRunStatus.SUCCEEDED);
    expect(outcome.counts.inserted).toBe(0);
    expect(outcome.counts.error).toBe(1);
    expect(await prisma.transaction.count({ where: { userId: user.id } })).toBe(0);
    const row = await prisma.importRow.findFirstOrThrow({
      where: { importBatch: { userId: user.id } }
    });
    expect(row.disposition).toBe("INVALID");
    expect(row.errors as string[]).toContain("Missing amount");
  });

  it("keeps a failed commit reviewable and marks unresolvable position evidence FAILED", async () => {
    const { user, connection } = await createSnapTradeContext("snaptrade-ambiguous-instrument@example.com");
    // Two canonical instruments claiming the same FIGI make identity AMBIGUOUS.
    await prisma.instrument.createMany({
      data: [
        { name: "Duplicate A", symbol: "VWRP", figi: "BBG00KKR03D0" },
        { name: "Duplicate B", symbol: "VWRP-B", figi: "BBG00KKR03D0" }
      ]
    });

    const { outcome } = await runSync({
      userId: user.id,
      connectionId: connection.id,
      fetcher: makeFetcher({})
    });

    expect(outcome.status).toBe(SyncRunStatus.PARTIAL);
    expect(outcome.errors.join(" ")).toContain("multiple instruments");

    const batch = await prisma.importBatch.findFirstOrThrow({
      where: { userId: user.id },
      include: { rawPayload: true }
    });
    expect(batch.status).toBe("STAGED");
    expect(batch.rawPayload.replayStatus).toBe(ReplayStatus.PARSED);

    const positionsPayload = await prisma.rawPayload.findFirstOrThrow({
      where: { userId: user.id, sourceRef: "snaptrade:positions:st-acct-1" }
    });
    expect(positionsPayload.replayStatus).toBe(ReplayStatus.FAILED);
    expect(positionsPayload.errorMessage).toContain("multiple instruments");

    const sets = await prisma.brokerSnapshotSet.findMany({ where: { userId: user.id } });
    expect(sets).toHaveLength(1);
    expect(sets[0].cashComplete).toBe(true);
  });

  it("requires sync-run provenance for SnapTrade import batches and still rejects sync payloads elsewhere", async () => {
    const { user, connection } = await createSnapTradeContext("snaptrade-guard@example.com");

    const plainPayload = await storeRawPayload({
      prisma,
      userId: user.id,
      connectionId: connection.id,
      kind: RawPayloadKind.API_JSON,
      provider: "snaptrade",
      content: "[]"
    });
    await expect(
      createImportPreview({
        prisma,
        userId: user.id,
        connectionId: connection.id,
        rawPayloadId: plainPayload.id,
        provider: "snaptrade",
        source: TransactionSource.SNAPTRADE,
        transactions: []
      })
    ).rejects.toMatchObject({ status: 400, message: expect.stringContaining("sync-run") });

    const syncRun = await createSyncRun(user.id, connection.id);
    const syncPayload = await storeRawPayload({
      prisma,
      userId: user.id,
      connectionId: connection.id,
      syncRunId: syncRun.id,
      kind: RawPayloadKind.CSV_TEXT,
      provider: "csv-upload",
      content: "a,b\n1,2"
    });
    await expect(
      createImportPreview({
        prisma,
        userId: user.id,
        connectionId: connection.id,
        rawPayloadId: syncPayload.id,
        provider: "csv-upload",
        source: TransactionSource.CSV,
        transactions: []
      })
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining("Sync payloads cannot be attached")
    });

    const manualInstitution = await prisma.institution.upsert({
      where: { slug: "manual" },
      update: {},
      create: { slug: "manual", name: "Manual" }
    });
    const manualConnection = await prisma.brokerConnection.create({
      data: {
        userId: user.id,
        institutionId: manualInstitution.id,
        method: ConnectionMethod.MANUAL,
        displayName: "Manual",
        externalId: "manual"
      }
    });
    const syncRun2 = await createSyncRun(user.id, connection.id);
    const snapPayload = await storeRawPayload({
      prisma,
      userId: user.id,
      connectionId: connection.id,
      syncRunId: syncRun2.id,
      kind: RawPayloadKind.API_JSON,
      provider: "snaptrade",
      content: "[]"
    });
    await expect(
      createImportPreview({
        prisma,
        userId: user.id,
        connectionId: manualConnection.id,
        rawPayloadId: snapPayload.id,
        provider: "snaptrade",
        source: TransactionSource.SNAPTRADE,
        transactions: []
      })
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining("SnapTrade connection")
    });
  });
});
