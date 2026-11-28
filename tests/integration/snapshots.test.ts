import {
  AccountType,
  PrismaClient,
  RawPayloadKind,
  TransactionSource,
} from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { storeBrokerSnapshots } from "@/lib/ledger/snapshots";
import { storeRawPayload } from "@/lib/raw-payloads";
import { seedAccount } from "./helpers/ledger-seed";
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

async function createUser(email: string) {
  const { user, vault } = await createVaultUser(prisma, { email });
  return Object.assign(user, { vault });
}

async function createContext(params: {
  email: string;
  accountLabel?: string;
}) {
  const user = await createUser(params.email);
  const institution = await prisma.institution.upsert({
    where: { slug: "snapshot-test" },
    update: {},
    create: { slug: "snapshot-test", name: "Snapshot Test" },
  });
  const account = await seedAccount(prisma, user.vault, {
    institutionSlug: institution.slug,
    name: params.accountLabel ?? "Snapshot account",
    accountType: AccountType.ISA,
    currency: "GBP",
    durableKey: `${institution.slug}:${params.accountLabel ?? params.email}`,
  });
  return { user, institution, account };
}

async function createInstrument() {
  return prisma.instrument.create({
    data: { name: "Vanguard FTSE All-World", symbol: "VWRP", currency: "GBP" },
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

describe.sequential("broker snapshot provenance against Postgres", () => {
  it("stores validated position and cash evidence atomically", async () => {
    const { user, account } = await createContext({
      email: "snapshots@example.com",
    });
    const instrument = await createInstrument();
    const raw = await storeRawPayload({
      prisma,
      vault: user.vault,
      kind: RawPayloadKind.MANUAL_JSON,
      provider: "manual",
      sourceRef: "snapshot.json",
      content: "{}",
    });
    const asOf = new Date("2026-08-13T12:00:00.000Z");

    const stored = await storeBrokerSnapshots({
      prisma,
      vault: user.vault,
      rawPayloadId: raw.id,
      provider: "manual",
      source: TransactionSource.MANUAL,
      accountId: account.id,
      asOf,
      positionsComplete: true,
      cashComplete: true,
      positions: [
        {
          instrumentId: instrument.id,
          quantity: "8.125",
          marketValue: "812.50",
          currency: "GBP",
        },
      ],
      cashBalances: [{ currency: "GBP", balance: "290.25" }],
    });

    expect(stored.positions[0].quantity.toString()).toBe("8.125");
    expect(stored.positions[0].marketValue?.toString()).toBe("812.5");
    expect(stored.cashBalances[0].balance.toString()).toBe("290.25");
    expect(stored.snapshotSet).toMatchObject({
      accountId: account.id,
      rawPayloadId: raw.id,
      positionsComplete: true,
      cashComplete: true,
    });
    const linkedRaw = await prisma.rawPayload.findUniqueOrThrow({
      where: { id: raw.id },
      include: {
        brokerSnapshotSets: {
          include: { positions: true, cashBalances: true },
        },
      },
    });
    expect(linkedRaw.replayStatus).toBe("PARSED");
    expect(linkedRaw.brokerSnapshotSets).toHaveLength(1);
    expect(linkedRaw.brokerSnapshotSets[0].positions).toHaveLength(1);
    expect(linkedRaw.brokerSnapshotSets[0].cashBalances).toHaveLength(1);
  });

  it("claims one raw occurrence exactly once under concurrent writes", async () => {
    const { user, account } = await createContext({
      email: "snapshot-claim@example.com",
    });
    const instrument = await createInstrument();
    const raw = await storeRawPayload({
      prisma,
      vault: user.vault,
      kind: RawPayloadKind.MANUAL_JSON,
      provider: "manual",
      content: "{}",
    });
    const input = {
      prisma,
      vault: user.vault,
      rawPayloadId: raw.id,
      provider: "manual",
      source: TransactionSource.MANUAL,
      accountId: account.id,
      asOf: new Date("2026-08-13T12:00:00.000Z"),
      positionsComplete: true,
      cashComplete: false,
      positions: [
        {
          instrumentId: instrument.id,
          quantity: "1",
        },
      ],
      cashBalances: [],
    };

    const results = await Promise.allSettled([
      storeBrokerSnapshots(input),
      storeBrokerSnapshots(input),
    ]);

    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      results.find((result) => result.status === "rejected"),
    ).toMatchObject({
      status: "rejected",
      reason: { status: 409 },
    });
    expect(await prisma.positionSnapshot.count()).toBe(1);
  });

  it("keeps repeated reports as distinct timestamp-tied occurrences", async () => {
    const { user, account } = await createContext({
      email: "snapshot-duplicate@example.com",
    });
    const instrument = await createInstrument();
    const firstRaw = await storeRawPayload({
      prisma,
      vault: user.vault,
      kind: RawPayloadKind.MANUAL_JSON,
      provider: "manual",
      content: "{}",
    });
    const input = {
      prisma,
      vault: user.vault,
      rawPayloadId: firstRaw.id,
      provider: "manual",
      source: TransactionSource.MANUAL,
      accountId: account.id,
      asOf: new Date("2026-08-13T12:00:00.000Z"),
      positionsComplete: true,
      cashComplete: false,
      positions: [
        {
          instrumentId: instrument.id,
          quantity: "1",
        },
      ],
      cashBalances: [],
    };
    await storeBrokerSnapshots(input);

    const duplicateRaw = await storeRawPayload({
      prisma,
      vault: user.vault,
      kind: RawPayloadKind.MANUAL_JSON,
      provider: "manual",
      content: "{}",
    });
    const repeated = await storeBrokerSnapshots({
      ...input,
      rawPayloadId: duplicateRaw.id,
    });
    expect(repeated.snapshotSet.rawPayloadId).toBe(duplicateRaw.id);
    expect(await prisma.positionSnapshot.count()).toBe(2);
    expect(await prisma.brokerSnapshotSet.count()).toBe(2);
    await expect(
      prisma.rawPayload.findUniqueOrThrow({ where: { id: duplicateRaw.id } }),
    ).resolves.toMatchObject({ replayStatus: "PARSED" });
  });

  it("rolls back the raw claim and all rows when one value is invalid", async () => {
    const { user, account } = await createContext({
      email: "snapshot-rollback@example.com",
    });
    const instrument = await createInstrument();
    const raw = await storeRawPayload({
      prisma,
      vault: user.vault,
      kind: RawPayloadKind.MANUAL_JSON,
      provider: "manual",
      content: "{}",
    });

    await expect(
      storeBrokerSnapshots({
        prisma,
        vault: user.vault,
        rawPayloadId: raw.id,
        provider: "manual",
        source: TransactionSource.MANUAL,
        accountId: account.id,
        asOf: new Date("2026-08-13T12:00:00.000Z"),
        positionsComplete: true,
        cashComplete: true,
        positions: [
          {
            instrumentId: instrument.id,
            quantity: "1",
          },
        ],
        cashBalances: [
          {
            currency: "GBP",
            balance: "",
          },
        ],
      }),
    ).rejects.toMatchObject({ status: 400 });

    expect(await prisma.positionSnapshot.count()).toBe(0);
    expect(await prisma.cashBalanceSnapshot.count()).toBe(0);
    await expect(
      prisma.rawPayload.findUniqueOrThrow({ where: { id: raw.id } }),
    ).resolves.toMatchObject({ replayStatus: "PENDING" });
  });

  it("rejects missing or cross-user account and payload context without partial writes", async () => {
    const owner = await createContext({ email: "snapshot-owner@example.com" });
    const other = await createContext({ email: "snapshot-other@example.com" });
    const instrument = await createInstrument();
    const raw = await storeRawPayload({
      prisma,
      vault: owner.user.vault,
      kind: RawPayloadKind.MANUAL_JSON,
      provider: "manual",
      content: "{}",
    });
    const input = {
      prisma,
      vault: other.user.vault,
      rawPayloadId: raw.id,
      provider: "manual",
      source: TransactionSource.MANUAL,
      accountId: other.account.id,
      asOf: new Date("2026-08-13T12:00:00.000Z"),
      positionsComplete: true,
      cashComplete: false,
      positions: [
        {
          instrumentId: instrument.id,
          quantity: "1",
        },
      ],
      cashBalances: [],
    };

    await expect(storeBrokerSnapshots(input)).rejects.toMatchObject({
      status: 404,
    });

    const otherRaw = await storeRawPayload({
      prisma,
      vault: other.user.vault,
      kind: RawPayloadKind.MANUAL_JSON,
      provider: "manual",
      content: "{}",
    });
    await expect(
      storeBrokerSnapshots({
        ...input,
        rawPayloadId: otherRaw.id,
        accountId: owner.account.id,
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(await prisma.positionSnapshot.count()).toBe(0);
    expect(await prisma.cashBalanceSnapshot.count()).toBe(0);
  });

  it("rejects provider and kind mismatches", async () => {
    const first = await createContext({
      email: "snapshot-context@example.com",
    });
    const instrument = await createInstrument();
    const raw = await storeRawPayload({
      prisma,
      vault: first.user.vault,
      kind: RawPayloadKind.MANUAL_JSON,
      provider: "manual",
      content: "{}",
    });
    const base = {
      prisma,
      vault: first.user.vault,
      rawPayloadId: raw.id,
      provider: "manual",
      source: TransactionSource.MANUAL,
      accountId: first.account.id,
      asOf: new Date("2026-08-13T12:00:00.000Z"),
      positionsComplete: true,
      cashComplete: false,
      positions: [
        {
          instrumentId: instrument.id,
          quantity: "1",
        },
      ],
      cashBalances: [],
    };
    await expect(
      storeBrokerSnapshots({ ...base, provider: "wrong-provider" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      storeBrokerSnapshots({ ...base, source: TransactionSource.CSV }),
    ).rejects.toMatchObject({ status: 400 });
    expect(await prisma.positionSnapshot.count()).toBe(0);
  });

  it("enforces payload foreign keys and preserves snapshots when evidence is deleted", async () => {
    const { user, account } = await createContext({
      email: "snapshot-fk@example.com",
    });
    const instrument = await createInstrument();
    const asOf = new Date("2026-08-13T12:00:00.000Z");
    await expect(
      prisma.positionSnapshot.create({
        data: {
          snapshotSetId: "missing-snapshot-set",
          instrumentId: instrument.id,
          quantity: "1",
        },
      }),
    ).rejects.toMatchObject({ code: "P2003" });
    await expect(
      prisma.cashBalanceSnapshot.create({
        data: {
          snapshotSetId: "missing-snapshot-set",
          currency: "GBP",
          balance: "1",
        },
      }),
    ).rejects.toMatchObject({ code: "P2003" });

    const raw = await storeRawPayload({
      prisma,
      vault: user.vault,
      kind: RawPayloadKind.MANUAL_JSON,
      provider: "manual",
      content: "{}",
    });
    const snapshotSet = await prisma.brokerSnapshotSet.create({
      data: {
        userId: user.id,
        accountId: account.id,
        rawPayloadId: raw.id,
        source: TransactionSource.MANUAL,
        asOf,
        positionsComplete: true,
        cashComplete: true,
      },
    });
    const position = await prisma.positionSnapshot.create({
      data: {
        snapshotSetId: snapshotSet.id,
        instrumentId: instrument.id,
        quantity: "1",
      },
    });
    const cash = await prisma.cashBalanceSnapshot.create({
      data: {
        snapshotSetId: snapshotSet.id,
        currency: "GBP",
        balance: "5",
      },
    });

    await prisma.rawPayload.delete({ where: { id: raw.id } });
    await expect(
      prisma.brokerSnapshotSet.findUniqueOrThrow({
        where: { id: snapshotSet.id },
      }),
    ).resolves.toMatchObject({ rawPayloadId: null });
    await expect(
      prisma.positionSnapshot.findUniqueOrThrow({ where: { id: position.id } }),
    ).resolves.toMatchObject({ snapshotSetId: snapshotSet.id });
    await expect(
      prisma.cashBalanceSnapshot.findUniqueOrThrow({ where: { id: cash.id } }),
    ).resolves.toMatchObject({ snapshotSetId: snapshotSet.id });
    await expect(
      prisma.instrument.delete({ where: { id: instrument.id } }),
    ).rejects.toMatchObject({ code: "P2003" });
  });

  it("enforces account ownership for snapshot-set parents in the database", async () => {
    const owner = await createContext({ email: "snapshot-parent-owner@example.com" });
    const other = await createContext({ email: "snapshot-parent-other@example.com" });

    await expect(
      prisma.brokerSnapshotSet.create({
        data: {
          userId: owner.user.id,
          accountId: other.account.id,
          source: TransactionSource.MANUAL,
          asOf: new Date("2026-08-13T12:00:00.000Z"),
          positionsComplete: true,
          cashComplete: false,
        },
      }),
    ).rejects.toMatchObject({ code: "P2003" });
    expect(await prisma.brokerSnapshotSet.count()).toBe(0);
  });
});
