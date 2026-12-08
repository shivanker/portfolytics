import {
  AccountType,
  PrismaClient,
  TransactionSource,
  TransactionType,
} from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import {
  ingestManualSnapshot,
  MAX_MANUAL_SNAPSHOT_BYTES,
} from "@/lib/ledger/manual-snapshots";
import type { VaultContext } from "@/lib/vault/context";
import { seedAccount, seedTransaction } from "./helpers/ledger-seed";
import { createVaultUser } from "./helpers/vault-user";
import { getRawPayloadWithContent } from "@/lib/vault/repos/raw-payloads";
import { listSnapshotSets } from "@/lib/vault/repos/broker-evidence";
import { evidenceCounts } from "./helpers/evidence-seed";

/** The user's only raw payload, decrypted with its content. */
async function onlyRawPayload(user: { id: string; vault: VaultContext }) {
  const { id } = await prisma.rawPayload.findFirstOrThrow({ where: { userId: user.id }, select: { id: true } });
  return getRawPayloadWithContent(prisma, user.vault, id);
}

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) {
  throw new Error(
    "TEST_DATABASE_URL must point to a dedicated integration-test database",
  );
}
const databaseName = new URL(testDatabaseUrl).pathname.replace(/^\//, "");
if (!isTestDatabase(databaseName)) {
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
    where: { slug: "manual-snapshot-test" },
    update: {},
    create: { slug: "manual-snapshot-test", name: "Manual Snapshot Test" },
  });
  const account = await seedAccount(prisma, user.vault, {
    institutionSlug: institution.slug,
    name: "Test ISA",
    accountType: AccountType.ISA,
    currency: "GBP",
    durableKey: `${institution.slug}:${email}`,
  });
  return { user, institution, account };
}

async function createVisibleInstrument(params: {
  vault: VaultContext;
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
  await seedTransaction(prisma, params.vault, {
    accountId: params.accountId,
    instrumentId: instrument.id,
    source: TransactionSource.MANUAL,
    type: TransactionType.ADJUSTMENT,
    tradeDate: new Date("2026-08-01T00:00:00.000Z"),
    currency: "GBP",
    quantity: "0",
    amount: "0",
    dedupKey: `instrument-access:${instrument.id}`,
  });
  return instrument;
}

beforeAll(async () => {
  await prisma.$connect();
  const [database] = await prisma.$queryRaw<Array<{ name: string }>>`
    SELECT current_database() AS name
  `;
  if (!isTestDatabase(database?.name)) {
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
    const { user, account } = await createContext(
      "manual-snapshot@example.com",
    );
    const instrument = await createVisibleInstrument({
      vault: user.vault,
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
            currency: "GBP",
          },
        ],
        cashBalances: [{ currency: "GBP", balance: "290.25" }],
      },
      null,
      2,
    )}\n`;

    const result = await ingestManualSnapshot({
      prisma,
      vault: user.vault,
      accountId: account.id,
      content,
    });

    expect(result).toMatchObject({
      accountId: account.id,
      asOf: new Date("2026-08-13T12:00:00.000Z"),
      positionCount: 1,
      cashBalanceCount: 1,
    });
    const raw = {
      ...(await getRawPayloadWithContent(prisma, user.vault, result.rawPayloadId))!,
      brokerSnapshotSets: await listSnapshotSets(prisma, user.vault, {
        rawPayloadId: result.rawPayloadId,
      }),
    };
    expect(raw).toMatchObject({
      userId: user.id,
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
        vault: user.vault,
        accountId: account.id,
        content,
      }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(onlyRawPayload(user)).resolves.toMatchObject({
      content,
      replayStatus: "FAILED",
      errorMessage: "Request body must be valid JSON",
    });
    expect(await evidenceCounts(prisma, user.vault)).toEqual({ sets: 0, positions: 0, cashBalances: 0 });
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
        vault: other.user.vault,
        accountId: owner.account.id,
        content,
      }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      ingestManualSnapshot({
        prisma,
        vault: other.user.vault,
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
        vault: user.vault,
        accountId: account.id,
        content: hiddenContent,
      }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      ingestManualSnapshot({
        prisma,
        vault: user.vault,
        accountId: account.id,
        content: numberContent,
      }),
    ).rejects.toMatchObject({ status: 400 });

    expect(
      await prisma.rawPayload.count({
        where: { userId: user.id, replayStatus: "FAILED" },
      }),
    ).toBe(2);
    expect(await evidenceCounts(prisma, user.vault)).toEqual({ sets: 0, positions: 0, cashBalances: 0 });
  });

  it("retains repeated reports as separate auditable occurrences", async () => {
    const { user, account } = await createContext("manual-duplicate@example.com");
    const instrument = await createVisibleInstrument({
      vault: user.vault,
      accountId: account.id,
    });
    const content = JSON.stringify({
      asOf: "2026-08-13T12:00:00.000Z",
      positions: [{ instrumentId: instrument.id, quantity: "8" }],
      cashBalances: [{ currency: "GBP", balance: "290" }],
    });
    const params = {
      prisma,
      vault: user.vault,
      accountId: account.id,
      content,
    };

    const first = await ingestManualSnapshot(params);
    const second = await ingestManualSnapshot(params);

    expect(second.rawPayloadId).not.toBe(first.rawPayloadId);
    expect(second.snapshotSetId).not.toBe(first.snapshotSetId);
    const counts = await evidenceCounts(prisma, user.vault);
    expect(counts.positions).toBe(2);
    expect(counts.cashBalances).toBe(2);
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
      vault: user.vault,
      accountId: account.id,
      content: JSON.stringify({
        asOf: "2026-08-13T12:00:00.000Z",
        positions: [],
      }),
    });
    const cashOnly = await ingestManualSnapshot({
      prisma,
      vault: user.vault,
      accountId: account.id,
      content: JSON.stringify({
        asOf: "2026-08-13T13:00:00.000Z",
        cashBalances: [],
      }),
    });
    const bothEmpty = await ingestManualSnapshot({
      prisma,
      vault: user.vault,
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
      positionCount: 0,
      cashBalanceCount: 0,
    });
    expect(cashOnly).toMatchObject({
      positionsComplete: false,
      cashComplete: true,
      positionCount: 0,
      cashBalanceCount: 0,
    });
    expect(bothEmpty).toMatchObject({
      positionsComplete: true,
      cashComplete: true,
      positionCount: 0,
      cashBalanceCount: 0,
    });
  });

  it("rejects omitted domains, duplicate normalized keys, and unknown fields", async () => {
    const { user, account } = await createContext("manual-schema@example.com");
    const instrument = await createVisibleInstrument({
      vault: user.vault,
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
          { currency: " GBP", balance: "1" },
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
          vault: user.vault,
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
      vault: owner.user.vault,
      accountId: owner.account.id,
      symbol: "OTHER",
    });

    await expect(
      ingestManualSnapshot({
        prisma,
        vault: other.user.vault,
        accountId: other.account.id,
        content: JSON.stringify({
          asOf: "2026-08-13T12:00:00.000Z",
          positions: [{ instrumentId: instrument.id, quantity: "1" }],
        }),
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(await prisma.brokerSnapshotSet.count()).toBe(0);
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
        vault: user.vault,
        accountId: account.id,
        content,
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(onlyRawPayload(user)).resolves.toMatchObject({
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
        vault: user.vault,
        accountId: account.id,
        content: "x".repeat(MAX_MANUAL_SNAPSHOT_BYTES + 1),
      }),
    ).rejects.toMatchObject({ status: 413 });
    expect(await prisma.rawPayload.count()).toBe(0);
  });
});
