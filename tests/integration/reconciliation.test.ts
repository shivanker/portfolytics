import {
  AccountType,
  PrismaClient,
  RawPayloadKind,
  TransactionSource,
  TransactionType,
} from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runReconciliation } from "@/lib/ledger/reconciliation";
import { storeRawPayload } from "@/lib/raw-payloads";
import type { VaultContext } from "@/lib/vault/context";
import { seedAccount, seedTransaction } from "./helpers/ledger-seed";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) {
  throw new Error(
    "TEST_DATABASE_URL must point to a dedicated integration-test database",
  );
}
const databaseName = new URL(testDatabaseUrl).pathname.replace(/^\//, "");
if (databaseName !== "portfolytics_test") {
  throw new Error(
    `Refusing to run integration tests against database '${databaseName}'`,
  );
}

const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

async function resetDatabase() {
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
  await prisma.institution.deleteMany();
}

async function createContext(email: string) {
  const created = await createVaultUser(prisma, { email });
  const user = Object.assign(created.user, { vault: created.vault });
  const institution = await prisma.institution.upsert({
    where: { slug: "reconciliation-test" },
    update: {},
    create: { slug: "reconciliation-test", name: "Reconciliation Test" },
  });
  const account = await seedAccount(prisma, user.vault, {
    institutionSlug: institution.slug,
    name: "Reconciliation account",
    accountType: AccountType.ISA,
    currency: "GBP",
    durableKey: `${institution.slug}:${email}`,
  });
  return { user, account };
}

async function createInstrument(symbol: string) {
  return prisma.instrument.create({
    data: { name: `${symbol} instrument`, symbol, currency: "GBP" },
  });
}

async function addLedgerPosition(params: {
  vault: VaultContext;
  accountId: string;
  instrumentId: string;
  quantity: string;
  key: string;
}) {
  await seedTransaction(prisma, params.vault, {
    accountId: params.accountId,
    instrumentId: params.instrumentId,
    source: TransactionSource.MANUAL,
    type: TransactionType.ADJUSTMENT,
    tradeDate: new Date("2026-08-01T00:00:00.000Z"),
    currency: "GBP",
    quantity: params.quantity,
    amount: "0",
    dedupKey: params.key,
  });
}

async function addLedgerCash(params: {
  vault: VaultContext;
  accountId: string;
  currency: string;
  amount: string;
}) {
  await seedTransaction(prisma, params.vault, {
    accountId: params.accountId,
    source: TransactionSource.MANUAL,
    type: TransactionType.DEPOSIT,
    tradeDate: new Date("2026-08-01T00:00:00.000Z"),
    currency: params.currency,
    amount: params.amount,
    dedupKey: `cash:${params.currency}`,
  });
}

beforeAll(async () => {
  await prisma.$connect();
  const [database] = await prisma.$queryRaw<Array<{ name: string }>>`
    SELECT current_database() AS name
  `;
  if (database?.name !== "portfolytics_test") {
    throw new Error(
      `Refusing to run integration tests against database '${database?.name}'`,
    );
  }
});

beforeEach(resetDatabase);

afterAll(async () => {
  await resetDatabase();
  await prisma.$disconnect();
});

describe.sequential("complete-set reconciliation against Postgres", () => {
  it("marks ledger values stale when no complete broker evidence exists", async () => {
    const { user, account } = await createContext("no-evidence@example.com");
    const instrument = await createInstrument("NONE");
    await addLedgerPosition({
      vault: user.vault,
      accountId: account.id,
      instrumentId: instrument.id,
      quantity: "4",
      key: "no-evidence-position",
    });
    await addLedgerCash({
      vault: user.vault,
      accountId: account.id,
      currency: "GBP",
      amount: "25",
    });
    await prisma.brokerSnapshotSet.create({
      data: {
        userId: user.id,
        accountId: account.id,
        source: TransactionSource.MANUAL,
        asOf: new Date("2026-08-12T00:00:00.000Z"),
        positionsComplete: false,
        cashComplete: false,
        positions: {
          create: [{ instrumentId: instrument.id, quantity: "999" }],
        },
        cashBalances: { create: [{ currency: "GBP", balance: "999" }] },
      },
    });

    const run = await runReconciliation(prisma, user.vault);

    expect(run.status).toBe("STALE");
    expect(run.items).toHaveLength(2);
    expect(run.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "POSITION",
          status: "STALE",
          brokerSnapshotSetId: null,
          brokerQuantity: null,
          deltaQuantity: null,
        }),
        expect.objectContaining({
          kind: "CASH",
          status: "STALE",
          brokerSnapshotSetId: null,
          brokerAmount: null,
          deltaAmount: null,
        }),
      ]),
    );
  });

  it("treats keys omitted from the newest complete set as broker zero", async () => {
    const { user, account } = await createContext("omitted@example.com");
    const first = await createInstrument("FIRST");
    const exited = await createInstrument("EXITED");
    await addLedgerPosition({
      vault: user.vault,
      accountId: account.id,
      instrumentId: first.id,
      quantity: "10",
      key: "first-position",
    });
    await addLedgerPosition({
      vault: user.vault,
      accountId: account.id,
      instrumentId: exited.id,
      quantity: "5",
      key: "exited-position",
    });
    await prisma.brokerSnapshotSet.create({
      data: {
        userId: user.id,
        accountId: account.id,
        source: TransactionSource.MANUAL,
        asOf: new Date("2026-08-10T00:00:00.000Z"),
        positionsComplete: true,
        cashComplete: false,
        positions: {
          create: [
            { instrumentId: first.id, quantity: "10" },
            { instrumentId: exited.id, quantity: "5" },
          ],
        },
      },
    });
    const newest = await prisma.brokerSnapshotSet.create({
      data: {
        userId: user.id,
        accountId: account.id,
        source: TransactionSource.MANUAL,
        asOf: new Date("2026-08-11T00:00:00.000Z"),
        positionsComplete: true,
        cashComplete: false,
        positions: { create: [{ instrumentId: first.id, quantity: "10" }] },
      },
    });

    const run = await runReconciliation(prisma, user.vault);
    const omitted = run.items.find((item) => item.instrumentId === exited.id);

    expect(omitted?.status).toBe("MISMATCHED");
    expect(omitted?.brokerSnapshotSetId).toBe(newest.id);
    expect(omitted?.ledgerQuantity?.toString()).toBe("5");
    expect(omitted?.brokerQuantity?.toString()).toBe("0");
    expect(omitted?.deltaQuantity?.toString()).toBe("5");
  });

  it("selects complete position and cash domains independently", async () => {
    const { user, account } = await createContext("independent@example.com");
    const instrument = await createInstrument("INDEPENDENT");
    await addLedgerPosition({
      vault: user.vault,
      accountId: account.id,
      instrumentId: instrument.id,
      quantity: "10",
      key: "independent-position",
    });
    await addLedgerCash({
      vault: user.vault,
      accountId: account.id,
      currency: "GBP",
      amount: "100",
    });
    await addLedgerCash({
      vault: user.vault,
      accountId: account.id,
      currency: "USD",
      amount: "50",
    });
    await prisma.brokerSnapshotSet.create({
      data: {
        userId: user.id,
        accountId: account.id,
        source: TransactionSource.MANUAL,
        asOf: new Date("2026-08-10T00:00:00.000Z"),
        positionsComplete: true,
        cashComplete: true,
        positions: { create: [{ instrumentId: instrument.id, quantity: "10" }] },
        cashBalances: {
          create: [
            { currency: "GBP", balance: "100" },
            { currency: "USD", balance: "50" },
          ],
        },
      },
    });
    const latestPosition = await prisma.brokerSnapshotSet.create({
      data: {
        userId: user.id,
        accountId: account.id,
        source: TransactionSource.MANUAL,
        asOf: new Date("2026-08-11T00:00:00.000Z"),
        positionsComplete: true,
        cashComplete: false,
        positions: { create: [{ instrumentId: instrument.id, quantity: "9" }] },
      },
    });
    const latestCash = await prisma.brokerSnapshotSet.create({
      data: {
        userId: user.id,
        accountId: account.id,
        source: TransactionSource.MANUAL,
        asOf: new Date("2026-08-12T00:00:00.000Z"),
        positionsComplete: false,
        cashComplete: true,
        positions: { create: [{ instrumentId: instrument.id, quantity: "999" }] },
        cashBalances: { create: [{ currency: "GBP", balance: "100" }] },
      },
    });

    const run = await runReconciliation(prisma, user.vault);

    const position = run.items.find((item) => item.instrumentId === instrument.id);
    expect(position?.brokerQuantity?.toString()).toBe("9");
    expect(position?.deltaQuantity?.toString()).toBe("1");
    expect(position?.status).toBe("MISMATCHED");
    expect(position?.brokerSnapshotSetId).toBe(latestPosition.id);

    const gbp = run.items.find((item) => item.currency === "GBP");
    expect(gbp?.brokerAmount?.toString()).toBe("100");
    expect(gbp?.deltaAmount?.toString()).toBe("0");
    expect(gbp?.status).toBe("MATCHED");
    expect(gbp?.brokerSnapshotSetId).toBe(latestCash.id);

    const usd = run.items.find((item) => item.currency === "USD");
    expect(usd?.brokerAmount?.toString()).toBe("0");
    expect(usd?.deltaAmount?.toString()).toBe("50");
    expect(usd?.status).toBe("MISMATCHED");
    expect(usd?.brokerSnapshotSetId).toBe(latestCash.id);
  });

  it("uses explicit empty sets and keeps normalized evidence after raw deletion", async () => {
    const { user, account } = await createContext("empty-set@example.com");
    const instrument = await createInstrument("EMPTY");
    await addLedgerPosition({
      vault: user.vault,
      accountId: account.id,
      instrumentId: instrument.id,
      quantity: "2",
      key: "empty-set-position",
    });
    await addLedgerCash({
      vault: user.vault,
      accountId: account.id,
      currency: "GBP",
      amount: "7",
    });
    const raw = await storeRawPayload({
      prisma,
      vault: user.vault,
      kind: RawPayloadKind.MANUAL_JSON,
      provider: "manual",
      content: "{}",
    });
    const set = await prisma.brokerSnapshotSet.create({
      data: {
        userId: user.id,
        accountId: account.id,
        rawPayloadId: raw.id,
        source: TransactionSource.MANUAL,
        asOf: new Date("2026-08-13T00:00:00.000Z"),
        positionsComplete: true,
        cashComplete: true,
      },
    });
    await prisma.rawPayload.delete({ where: { id: raw.id } });

    const run = await runReconciliation(prisma, user.vault);

    await expect(
      prisma.brokerSnapshotSet.findUniqueOrThrow({ where: { id: set.id } }),
    ).resolves.toMatchObject({ rawPayloadId: null });
    const position = run.items.find((item) => item.kind === "POSITION");
    expect(position?.instrumentId).toBe(instrument.id);
    expect(position?.brokerQuantity?.toString()).toBe("0");
    expect(position?.deltaQuantity?.toString()).toBe("2");
    expect(position?.status).toBe("MISMATCHED");
    expect(position?.brokerSnapshotSetId).toBe(set.id);
    const cash = run.items.find((item) => item.kind === "CASH");
    expect(cash?.currency).toBe("GBP");
    expect(cash?.brokerAmount?.toString()).toBe("0");
    expect(cash?.deltaAmount?.toString()).toBe("7");
    expect(cash?.status).toBe("MISMATCHED");
    expect(cash?.brokerSnapshotSetId).toBe(set.id);
  });

  it("uses the set ID as the final tie-breaker without crossing tenants", async () => {
    const first = await createContext("tie-first@example.com");
    const other = await createContext("tie-other@example.com");
    const instrument = await createInstrument("TIE");
    await addLedgerPosition({
      vault: first.user.vault,
      accountId: first.account.id,
      instrumentId: instrument.id,
      quantity: "3",
      key: "tie-position",
    });
    const asOf = new Date("2026-08-13T00:00:00.000Z");
    await prisma.brokerSnapshotSet.create({
      data: {
        id: "tie-a",
        userId: first.user.id,
        accountId: first.account.id,
        source: TransactionSource.MANUAL,
        asOf,
        createdAt: new Date("2026-08-13T01:00:00.000Z"),
        positionsComplete: true,
        cashComplete: false,
        positions: { create: [{ instrumentId: instrument.id, quantity: "1" }] },
      },
    });
    const latest = await prisma.brokerSnapshotSet.create({
      data: {
        id: "tie-z",
        userId: first.user.id,
        accountId: first.account.id,
        source: TransactionSource.MANUAL,
        asOf,
        createdAt: new Date("2026-08-13T01:00:00.000Z"),
        positionsComplete: true,
        cashComplete: false,
        positions: { create: [{ instrumentId: instrument.id, quantity: "3" }] },
      },
    });
    await prisma.brokerSnapshotSet.create({
      data: {
        userId: other.user.id,
        accountId: other.account.id,
        source: TransactionSource.MANUAL,
        asOf: new Date("2026-08-14T00:00:00.000Z"),
        positionsComplete: true,
        cashComplete: false,
        positions: { create: [{ instrumentId: instrument.id, quantity: "999" }] },
      },
    });

    const run = await runReconciliation(prisma, first.user.vault);

    expect(run.items).toHaveLength(1);
    expect(run.items[0].brokerQuantity?.toString()).toBe("3");
    expect(run.items[0].deltaQuantity?.toString()).toBe("0");
    expect(run.items[0].status).toBe("MATCHED");
    expect(run.items[0].brokerSnapshotSetId).toBe(latest.id);
  });

  it("selects evidence independently for multiple accounts owned by one user", async () => {
    const { user, account: firstAccount } = await createContext(
      "multi-account@example.com",
    );
    const secondAccount = await seedAccount(prisma, user.vault, {
      institutionSlug: firstAccount.institutionSlug,
      name: "Second reconciliation account",
      accountType: AccountType.GIA,
      currency: "GBP",
      durableKey: "reconciliation-test:multi-account-second",
    });
    const firstInstrument = await createInstrument("MULTI1");
    const secondInstrument = await createInstrument("MULTI2");
    await addLedgerPosition({
      vault: user.vault,
      accountId: firstAccount.id,
      instrumentId: firstInstrument.id,
      quantity: "1",
      key: "multi-first",
    });
    await addLedgerPosition({
      vault: user.vault,
      accountId: secondAccount.id,
      instrumentId: secondInstrument.id,
      quantity: "2",
      key: "multi-second",
    });
    const firstSet = await prisma.brokerSnapshotSet.create({
      data: {
        userId: user.id,
        accountId: firstAccount.id,
        source: TransactionSource.MANUAL,
        asOf: new Date("2026-08-12T00:00:00.000Z"),
        positionsComplete: true,
        cashComplete: false,
        positions: {
          create: [{ instrumentId: firstInstrument.id, quantity: "1" }],
        },
      },
    });
    const secondSet = await prisma.brokerSnapshotSet.create({
      data: {
        userId: user.id,
        accountId: secondAccount.id,
        source: TransactionSource.MANUAL,
        asOf: new Date("2026-08-13T00:00:00.000Z"),
        positionsComplete: true,
        cashComplete: false,
        positions: {
          create: [{ instrumentId: secondInstrument.id, quantity: "2" }],
        },
      },
    });

    const run = await runReconciliation(prisma, user.vault);

    expect(run.items).toHaveLength(2);
    expect(
      run.items.find((item) => item.accountId === firstAccount.id)
        ?.brokerSnapshotSetId,
    ).toBe(firstSet.id);
    expect(
      run.items.find((item) => item.accountId === secondAccount.id)
        ?.brokerSnapshotSetId,
    ).toBe(secondSet.id);
    expect(run.items.every((item) => item.status === "MATCHED")).toBe(true);
  });
});
