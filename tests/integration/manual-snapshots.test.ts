import {
  AccountType,
  ConnectionMethod,
  PrismaClient,
  TransactionSource,
  TransactionType,
} from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ingestManualSnapshot,
  MAX_MANUAL_SNAPSHOT_BYTES,
} from "@/lib/ledger/manual-snapshots";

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

async function createContext(email: string, withConnection = true) {
  const user = await prisma.user.create({
    data: { email, passwordHash: "integration-test-only" },
  });
  const institution = await prisma.institution.upsert({
    where: { slug: "manual-snapshot-test" },
    update: {},
    create: { slug: "manual-snapshot-test", name: "Manual Snapshot Test" },
  });
  const connection = withConnection
    ? await prisma.brokerConnection.create({
        data: {
          userId: user.id,
          institutionId: institution.id,
          method: ConnectionMethod.MANUAL,
          displayName: "Manual snapshot test",
          externalId: email,
        },
      })
    : null;
  const account = await prisma.account.create({
    data: {
      userId: user.id,
      institutionId: institution.id,
      connectionId: connection?.id,
      name: "Test ISA",
      accountType: AccountType.ISA,
      currency: "GBP",
      durableKey: `${institution.slug}:${email}`,
    },
  });
  return { user, institution, connection, account };
}

async function createVisibleInstrument(params: {
  userId: string;
  accountId: string;
  symbol?: string;
}) {
  const symbol = params.symbol ?? "VWRP";
  const instrument = await prisma.instrument.create({
    data: {
      name: `${symbol} instrument`,
      symbol,
      currency: "GBP",
    },
  });
  await prisma.transaction.create({
    data: {
      userId: params.userId,
      accountId: params.accountId,
      instrumentId: instrument.id,
      source: TransactionSource.MANUAL,
      type: TransactionType.ADJUSTMENT,
      tradeDate: new Date("2026-08-01T00:00:00.000Z"),
      currency: "GBP",
      quantity: "0",
      amount: "0",
      dedupKey: `instrument-access:${instrument.id}`,
    },
  });
  return instrument;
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

describe.sequential("manual broker snapshot ingestion against Postgres", () => {
  it("stores the exact body before linked position and cash evidence", async () => {
    const { user, connection, account } = await createContext(
      "manual-snapshot@example.com",
    );
    const instrument = await createVisibleInstrument({
      userId: user.id,
      accountId: account.id,
    });
    const content = `${JSON.stringify(
      {
        asOf: "2026-08-13T12:00:00.000Z",
        positions: [
          {
            instrumentId: instrument.id,
            quantity: "8.125000000001",
            marketValue: "812.50",
            currency: "gbp",
          },
        ],
        cashBalances: [{ currency: "gbp", balance: "290.25" }],
      },
      null,
      2,
    )}\n`;

    const result = await ingestManualSnapshot({
      prisma,
      userId: user.id,
      accountId: account.id,
      content,
    });

    expect(result).toMatchObject({
      accountId: account.id,
      asOf: new Date("2026-08-13T12:00:00.000Z"),
      positionSnapshotIds: [expect.any(String)],
      cashSnapshotIds: [expect.any(String)],
    });
    const raw = await prisma.rawPayload.findUniqueOrThrow({
      where: { id: result.rawPayloadId },
      include: {
        brokerSnapshotSets: {
          include: { positions: true, cashBalances: true },
        },
      },
    });
    expect(raw).toMatchObject({
      userId: user.id,
      connectionId: connection?.id,
      kind: "MANUAL_JSON",
      provider: "manual",
      content,
      replayStatus: "PARSED",
      metadata: {
        accountId: account.id,
        contentType: "application/json",
        size: Buffer.byteLength(content, "utf8"),
      },
    });
    expect(raw.brokerSnapshotSets[0].positions[0].quantity.toString()).toBe(
      "8.125000000001",
    );
    expect(
      raw.brokerSnapshotSets[0].positions[0].marketValue?.toString(),
    ).toBe("812.5");
    expect(raw.brokerSnapshotSets[0].positions[0].currency).toBe("GBP");
    expect(raw.brokerSnapshotSets[0].cashBalances[0].balance.toString()).toBe(
      "290.25",
    );
    expect(raw.brokerSnapshotSets[0].cashBalances[0].currency).toBe("GBP");
  });

  it("retains malformed input as failed raw evidence without normalized rows", async () => {
    const { user, account } = await createContext("manual-invalid@example.com");
    const content = '{ "asOf":';

    await expect(
      ingestManualSnapshot({
        prisma,
        userId: user.id,
        accountId: account.id,
        content,
      }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      prisma.rawPayload.findFirstOrThrow({ where: { userId: user.id } }),
    ).resolves.toMatchObject({
      content,
      replayStatus: "FAILED",
      errorMessage: "Request body must be valid JSON",
    });
    expect(await prisma.positionSnapshot.count()).toBe(0);
    expect(await prisma.cashBalanceSnapshot.count()).toBe(0);
  });

  it("does not retain a payload when the account is missing or belongs to another user", async () => {
    const owner = await createContext("manual-owner@example.com");
    const other = await createContext("manual-other@example.com");
    const content = JSON.stringify({
      asOf: "2026-08-13T12:00:00.000Z",
      cashBalances: [{ currency: "GBP", balance: "1" }],
    });

    await expect(
      ingestManualSnapshot({
        prisma,
        userId: other.user.id,
        accountId: owner.account.id,
        content,
      }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      ingestManualSnapshot({
        prisma,
        userId: other.user.id,
        accountId: "missing-account",
        content,
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(await prisma.rawPayload.count()).toBe(0);
  });

  it("rejects inaccessible instruments and JSON numbers after retaining failed evidence", async () => {
    const { user, account } = await createContext("manual-context@example.com");
    const hiddenInstrument = await prisma.instrument.create({
      data: { name: "Hidden instrument", symbol: "HIDE", currency: "GBP" },
    });
    const asOf = "2026-08-13T12:00:00.000Z";
    const hiddenContent = JSON.stringify({
      asOf,
      positions: [{ instrumentId: hiddenInstrument.id, quantity: "1" }],
    });
    const numberContent = JSON.stringify({
      asOf,
      cashBalances: [{ currency: "GBP", balance: 1.25 }],
    });

    await expect(
      ingestManualSnapshot({
        prisma,
        userId: user.id,
        accountId: account.id,
        content: hiddenContent,
      }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      ingestManualSnapshot({
        prisma,
        userId: user.id,
        accountId: account.id,
        content: numberContent,
      }),
    ).rejects.toMatchObject({ status: 400 });

    expect(
      await prisma.rawPayload.count({
        where: { userId: user.id, replayStatus: "FAILED" },
      }),
    ).toBe(2);
    expect(await prisma.positionSnapshot.count()).toBe(0);
    expect(await prisma.cashBalanceSnapshot.count()).toBe(0);
  });

  it("retains repeated reports as separate auditable occurrences", async () => {
    const { user, account } = await createContext("manual-duplicate@example.com");
    const instrument = await createVisibleInstrument({
      userId: user.id,
      accountId: account.id,
    });
    const content = JSON.stringify({
      asOf: "2026-08-13T12:00:00.000Z",
      positions: [{ instrumentId: instrument.id, quantity: "8" }],
      cashBalances: [{ currency: "GBP", balance: "290" }],
    });
    const params = {
      prisma,
      userId: user.id,
      accountId: account.id,
      content,
    };

    const first = await ingestManualSnapshot(params);
    const second = await ingestManualSnapshot(params);

    expect(second.rawPayloadId).not.toBe(first.rawPayloadId);
    expect(second.snapshotSetId).not.toBe(first.snapshotSetId);
    expect(await prisma.positionSnapshot.count()).toBe(2);
    expect(await prisma.cashBalanceSnapshot.count()).toBe(2);
    const raws = await prisma.rawPayload.findMany({
      where: { userId: user.id },
      orderBy: { createdAt: "asc" },
    });
    expect(raws.map((raw) => raw.replayStatus)).toEqual(["PARSED", "PARSED"]);
  });

  it("preserves omitted versus explicitly empty snapshot domains", async () => {
    const { user, account } = await createContext("manual-empty@example.com");

    const positionOnly = await ingestManualSnapshot({
      prisma,
      userId: user.id,
      accountId: account.id,
      content: JSON.stringify({
        asOf: "2026-08-13T12:00:00.000Z",
        positions: [],
      }),
    });
    const cashOnly = await ingestManualSnapshot({
      prisma,
      userId: user.id,
      accountId: account.id,
      content: JSON.stringify({
        asOf: "2026-08-13T13:00:00.000Z",
        cashBalances: [],
      }),
    });
    const bothEmpty = await ingestManualSnapshot({
      prisma,
      userId: user.id,
      accountId: account.id,
      content: JSON.stringify({
        asOf: "2026-08-13T14:00:00.000Z",
        positions: [],
        cashBalances: [],
      }),
    });

    expect(positionOnly).toMatchObject({
      positionsComplete: true,
      cashComplete: false,
      positionSnapshotIds: [],
      cashSnapshotIds: [],
    });
    expect(cashOnly).toMatchObject({
      positionsComplete: false,
      cashComplete: true,
      positionSnapshotIds: [],
      cashSnapshotIds: [],
    });
    expect(bothEmpty).toMatchObject({
      positionsComplete: true,
      cashComplete: true,
      positionSnapshotIds: [],
      cashSnapshotIds: [],
    });
  });

  it("rejects omitted domains, duplicate normalized keys, and unknown fields", async () => {
    const { user, account } = await createContext("manual-schema@example.com");
    const instrument = await createVisibleInstrument({
      userId: user.id,
      accountId: account.id,
    });
    const invalidDocuments = [
      { asOf: "2026-08-13T12:00:00.000Z" },
      {
        asOf: "2026-08-13T12:00:00.000Z",
        positions: [
          { instrumentId: instrument.id, quantity: "1" },
          { instrumentId: instrument.id, quantity: "2" },
        ],
      },
      {
        asOf: "2026-08-13T12:00:00.000Z",
        cashBalances: [
          { currency: "gbp", balance: "1" },
          { currency: "GBP", balance: "2" },
        ],
      },
      {
        asOf: "2026-08-13T12:00:00.000Z",
        cashBalances: [],
        source: "MANUAL",
      },
    ];

    for (const document of invalidDocuments) {
      await expect(
        ingestManualSnapshot({
          prisma,
          userId: user.id,
          accountId: account.id,
          content: JSON.stringify(document),
        }),
      ).rejects.toMatchObject({ status: 400 });
    }

    expect(
      await prisma.rawPayload.count({
        where: { userId: user.id, replayStatus: "FAILED" },
      }),
    ).toBe(invalidDocuments.length);
    expect(await prisma.brokerSnapshotSet.count()).toBe(0);
  });

  it("does not expose an instrument used only by another user", async () => {
    const owner = await createContext("manual-instrument-owner@example.com");
    const other = await createContext("manual-instrument-other@example.com");
    const instrument = await createVisibleInstrument({
      userId: owner.user.id,
      accountId: owner.account.id,
      symbol: "OTHER",
    });

    await expect(
      ingestManualSnapshot({
        prisma,
        userId: other.user.id,
        accountId: other.account.id,
        content: JSON.stringify({
          asOf: "2026-08-13T12:00:00.000Z",
          positions: [{ instrumentId: instrument.id, quantity: "1" }],
        }),
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(await prisma.brokerSnapshotSet.count()).toBe(0);
  });

  it("supports owned accounts without a broker connection", async () => {
    const { user, account } = await createContext(
      "manual-no-connection@example.com",
      false,
    );

    const result = await ingestManualSnapshot({
      prisma,
      userId: user.id,
      accountId: account.id,
      content: JSON.stringify({
        asOf: "2026-08-13T12:00:00.000Z",
        cashBalances: [],
      }),
    });

    await expect(
      prisma.rawPayload.findUniqueOrThrow({ where: { id: result.rawPayloadId } }),
    ).resolves.toMatchObject({ connectionId: null, replayStatus: "PARSED" });
  });

  it("retains a materially future timestamp as failed evidence", async () => {
    const { user, account } = await createContext("manual-future@example.com");
    const content = JSON.stringify({
      asOf: "2100-01-01T00:00:00.000Z",
      cashBalances: [],
    });

    await expect(
      ingestManualSnapshot({
        prisma,
        userId: user.id,
        accountId: account.id,
        content,
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      prisma.rawPayload.findFirstOrThrow({ where: { userId: user.id } }),
    ).resolves.toMatchObject({
      content,
      replayStatus: "FAILED",
      errorMessage: "Snapshot date cannot be more than five minutes in the future",
    });
  });

  it("rejects an oversized body before retaining raw content", async () => {
    const { user, account } = await createContext("manual-large@example.com");

    await expect(
      ingestManualSnapshot({
        prisma,
        userId: user.id,
        accountId: account.id,
        content: "x".repeat(MAX_MANUAL_SNAPSHOT_BYTES + 1),
      }),
    ).rejects.toMatchObject({ status: 413 });
    expect(await prisma.rawPayload.count()).toBe(0);
  });
});
