import { ConnectionStatus, SnapTradeAuthMode, SyncRunStatus } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { decryptSecret, encryptSecret } from "@/lib/security/crypto";
import { createSnapTradePortalLink, loadSnapTradeAuth, saveSnapTradeByokCredentials } from "@/lib/snaptrade/byok";
import { buildSnapTradeFetcher, runSnapTradeLiveSync } from "@/lib/snaptrade/sync";
import { runReconciliation } from "@/lib/ledger/reconciliation";

vi.mock("@/lib/prisma", async () => {
  const { PrismaClient } = await import("@prisma/client");
  const url = process.env.TEST_DATABASE_URL;
  if (!url || new URL(url).pathname !== "/portfolytics_test") {
    throw new Error("TEST_DATABASE_URL must point to portfolytics_test");
  }
  return { prisma: new PrismaClient({ datasourceUrl: url }) };
});

const credentials = { clientId: "personal-client", consumerKey: "personal-consumer-secret" };
const portal = { redirectURI: "https://connect.snaptrade.com/test-portal", sessionId: "test-session" };
const asOf = "2026-09-05T12:00:00Z";
const responseFor = (path: string) => {
  if (path === "/snapTrade/partners") return { slug: "test-client" };
  if (path === "/snapTrade/login") return portal;
  if (path === "/snapTrade/registerUser") return { userId: "unused", userSecret: "commercial-user-secret" };
  if (path === "/accounts") return [{
    id: "account-personal", institution_name: "Trading 212", institution_account_id: "durable-personal",
    account_category: "INVESTMENT", name: "Trading 212 Invest", raw_type: "Invest",
    sync_status: {
      holdings: { initial_sync_completed: true, last_successful_sync: asOf },
      transactions: { initial_sync_completed: true, last_successful_sync: asOf }
    }
  }];
  if (path.endsWith("/activities")) return {
    data: [{ id: "deposit-personal", type: "CONTRIBUTION", currency: { code: "GBP" }, amount: "100.125", trade_date: asOf }],
    pagination: { total: 1 }
  };
  if (path.endsWith("/positions/all")) return { results: [], data_freshness: { as_of: asOf } };
  if (path.endsWith("/balances")) return [{ currency: { code: "GBP" }, cash: "100.125" }];
  throw new Error(`Unexpected endpoint: ${path}`);
};
const fetchMock = vi.fn<typeof fetch>();

async function resetDatabase() {
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
  await prisma.institution.deleteMany();
}
beforeAll(async () => {
  const [database] = await prisma.$queryRaw<Array<{ name: string }>>`SELECT current_database() AS name`;
  if (database?.name !== "portfolytics_test") throw new Error("Refusing to use a non-test database");
});
beforeEach(async () => {
  await resetDatabase();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input) => new Response(JSON.stringify(responseFor(new URL(String(input)).pathname)), {
    status: 200, headers: { "x-request-id": "personal-test-request" }
  }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => { await resetDatabase(); await prisma.$disconnect(); });

async function createUser(email = "personal@example.com") {
  return prisma.user.create({ data: { email, passwordHash: "test-only" } });
}
async function savePersonal(userId: string) {
  return saveSnapTradeByokCredentials({ userId, ...credentials, authMode: SnapTradeAuthMode.PERSONAL });
}
function paths() { return fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname); }

describe.sequential("SnapTrade BYOK authentication against Postgres", () => {
  it("onboards Personal, opens a read portal, and syncs raw-first without Commercial identity fields", async () => {
    const user = await createUser();
    const saved = await savePersonal(user.id);
    expect(paths()).toEqual(["/snapTrade/partners", "/snapTrade/login"]);
    expect(saved.portal).toEqual(portal);
    expect(saved.user).toMatchObject({ snapTradeAuthMode: "PERSONAL", snapTradeUserId: null, snapTradeUserSecretEnc: null });
    expect(saved.user.snapTradeClientIdEnc).not.toBe(credentials.clientId);
    expect(saved.user.snapTradeConsumerKeyEnc).not.toBe(credentials.consumerKey);
    expect(decryptSecret(saved.user.snapTradeConsumerKeyEnc!)).toBe(credentials.consumerKey);
    expect(saved.connection.status).toBe(ConnectionStatus.NEEDS_SETUP);
    expect(await createSnapTradePortalLink({ userId: user.id })).toEqual(portal);
    const loaded = await loadSnapTradeAuth(user.id);
    expect(loaded).toEqual({ credentials, auth: { mode: "PERSONAL" } });
    const run = await prisma.syncRun.create({ data: { userId: user.id, connectionId: saved.connection.id } });
    const outcome = await runSnapTradeLiveSync({
      prisma, userId: user.id, connectionId: saved.connection.id, syncRunId: run.id,
      fetcher: buildSnapTradeFetcher(loaded.credentials, loaded.auth), force: true,
      now: () => new Date(asOf)
    });
    expect(outcome.status).toBe(SyncRunStatus.SUCCEEDED);
    expect(outcome.counts.inserted).toBe(1);
    const raws = await prisma.rawPayload.findMany({ where: { userId: user.id, syncRunId: run.id } });
    expect(raws).toHaveLength(4);
    expect(raws.every(raw => raw.replayStatus === "PARSED")).toBe(true);
    expect(await prisma.brokerSnapshotSet.count({ where: { userId: user.id } })).toBe(2);
    const transaction = await prisma.transaction.findFirstOrThrow({ where: { userId: user.id } });
    expect(transaction.amount.toString()).toBe("100.125");
    expect(transaction.rawPayloadId).toBeTruthy();
    expect((await runReconciliation(prisma, user.id)).status).toBe("MATCHED");
    for (const [input, init] of fetchMock.mock.calls) {
      const url = new URL(String(input));
      expect(url.searchParams.has("userId")).toBe(false);
      expect(url.searchParams.has("userSecret")).toBe(false);
      expect(url.searchParams.get("clientId")).toBe(credentials.clientId);
      if (url.pathname === "/snapTrade/login") {
        expect(JSON.parse(String(init?.body))).toMatchObject({ connectionType: "read", connectionPortalVersion: "v4" });
      }
    }
  });

  it("preserves the Commercial default, registers once, and reuses encrypted user credentials", async () => {
    const user = await createUser();
    expect(user.snapTradeAuthMode).toBe("COMMERCIAL");
    await saveSnapTradeByokCredentials({ userId: user.id, ...credentials });
    const saved = await saveSnapTradeByokCredentials({ userId: user.id, ...credentials });
    expect(paths().filter(path => path === "/snapTrade/registerUser")).toHaveLength(1);
    expect(saved.user.snapTradeUserId).toBe(`portfolytics_${user.id}`);
    expect(decryptSecret(saved.user.snapTradeUserSecretEnc!)).toBe("commercial-user-secret");
    const loaded = await loadSnapTradeAuth(user.id);
    expect(loaded.auth).toEqual({ mode: "COMMERCIAL", userId: `portfolytics_${user.id}`, userSecret: "commercial-user-secret" });
    await createSnapTradePortalLink({ userId: user.id });
    const fetcher = buildSnapTradeFetcher(loaded.credentials, loaded.auth);
    await fetcher.listAccounts();
    await fetcher.listActivities("account-personal", { offset: 0, limit: 1000 });
    await fetcher.listPositions("account-personal");
    await fetcher.listBalances("account-personal");
    for (const [input] of fetchMock.mock.calls.slice(-5)) {
      const url = new URL(String(input));
      expect(url.searchParams.get("userId")).toBe(`portfolytics_${user.id}`);
      expect(url.searchParams.get("userSecret")).toBe("commercial-user-secret");
    }
  });

  it.each([401, 403])("rejects invalid credentials (%s) without replacing saved credentials", async status => {
    const user = await createUser();
    const previous = await savePersonal(user.id);
    fetchMock.mockResolvedValueOnce(new Response("sensitive upstream error", { status }));
    await expect(savePersonal(user.id)).rejects.toMatchObject({ status: 400, message: expect.not.stringContaining("sensitive") });
    expect(await prisma.user.findUnique({ where: { id: user.id } })).toEqual(previous.user);
  });

  it("reports the portal rejection without blaming Personal credentials or configuring the user", async () => {
    const user = await createUser();
    fetchMock.mockResolvedValueOnce(new Response('{}')).mockResolvedValueOnce(new Response(JSON.stringify({
      code: "1012", detail: "The requested redirect is not allowed."
    }), { status: 400, headers: { "x-request-id": "portal-failure-123" } }));
    await expect(savePersonal(user.id)).rejects.toMatchObject({
      status: 400,
      message: "SnapTrade could not create a broker link (HTTP 400, code 1012). The requested redirect is not allowed. Reference: portal-failure-123."
    });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).snapTradeClientIdEnc).toBeNull();
    expect(await prisma.brokerConnection.count()).toBe(0);
  });

  it("refuses to replace a configured provider identity or mode", async () => {
    const user = await createUser();
    const saved = await savePersonal(user.id);
    fetchMock.mockClear();
    await expect(saveSnapTradeByokCredentials({ userId: user.id, ...credentials, authMode: "COMMERCIAL" })).rejects.toMatchObject({ status: 409 });
    await expect(saveSnapTradeByokCredentials({ userId: user.id, ...credentials, clientId: "other-client", authMode: "PERSONAL" })).rejects.toMatchObject({ status: 409 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await prisma.user.findUnique({ where: { id: user.id } })).toEqual(saved.user);
  });

  it("recovers a broken Personal connection while preserving its cursor and sync time", async () => {
    const user = await createUser();
    const saved = await savePersonal(user.id);
    const cursor = { version: 1, accounts: { test: { activitiesSyncedThrough: asOf } } };
    await prisma.brokerConnection.update({ where: { id: saved.connection.id }, data: {
      status: "BROKEN", consecutiveFailures: 3, lastSyncedAt: new Date(asOf), syncCursor: cursor
    } });
    const resaved = await savePersonal(user.id);
    expect(resaved.connection).toMatchObject({ id: saved.connection.id, status: "STALE", consecutiveFailures: 0, lastSyncedAt: new Date(asOf), syncCursor: cursor });
  });

  it("isolates keys between Portfolytics users and refuses incomplete Commercial identity", async () => {
    const first = await createUser();
    const second = await createUser("other@example.com");
    await savePersonal(first.id);
    await expect(loadSnapTradeAuth(second.id)).rejects.toMatchObject({ status: 400 });
    await prisma.user.update({ where: { id: second.id }, data: {
      snapTradeClientIdEnc: encryptSecret("second-client"), snapTradeConsumerKeyEnc: encryptSecret("second-secret")
    } });
    await expect(loadSnapTradeAuth(second.id)).rejects.toMatchObject({ status: 400, message: expect.stringContaining("Commercial") });
    expect(await loadSnapTradeAuth(first.id)).toEqual({ credentials, auth: { mode: "PERSONAL" } });
  });

  it("allows only one of two concurrent first-time credential saves", async () => {
    const user = await createUser();
    let validations = 0;
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    fetchMock.mockImplementation(async input => {
      const path = new URL(String(input)).pathname;
      if (path === "/snapTrade/partners") {
        validations += 1;
        if (validations === 2) release();
        await barrier;
      }
      return new Response(JSON.stringify(responseFor(path)));
    });
    const results = await Promise.allSettled([
      savePersonal(user.id),
      saveSnapTradeByokCredentials({ userId: user.id, clientId: "other-client", consumerKey: "other-secret", authMode: "PERSONAL" })
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find(result => result.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ status: 409 });
    expect(await prisma.brokerConnection.count({ where: { userId: user.id } })).toBe(1);
  });
});
