import {
  AccountType,
  PrismaClient,
  RawPayloadKind,
  TransactionSource,
  TransactionType,
} from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ingestManualSnapshot } from "@/lib/ledger/manual-snapshots";
import { latestPresentedRun, runReconciliation } from "@/lib/ledger/reconciliation";
import { insertSnapshotSet, listSnapshotSets } from "@/lib/vault/repos/broker-evidence";
import { deleteAccountIfEmpty } from "@/lib/vault/repos/accounts";
import { listReconciliationRuns, RECONCILIATION_RUNS_KEPT } from "@/lib/vault/repos/reconciliation-runs";
import { storeRawPayload } from "@/lib/raw-payloads";
import type { VaultContext } from "@/lib/vault/context";
import { seedSnapshotSet } from "./helpers/evidence-seed";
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
    await seedSnapshotSet(prisma, user.vault, {
      accountId: account.id,
      source: TransactionSource.MANUAL,
      asOf: new Date("2026-08-12T00:00:00.000Z"),
      positionsComplete: false,
      cashComplete: false,
      positions: [{ instrumentId: instrument.id, quantity: "999" }],
      cashBalances: [{ currency: "GBP", balance: "999" }],
    });

    const run = await runReconciliation(prisma, user.vault);

    expect(run.status).toBe("STALE");
    expect(run.items.every((item) => item.ledgerThrough === undefined)).toBe(true);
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
    await seedSnapshotSet(prisma, user.vault, {
      accountId: account.id,
      source: TransactionSource.MANUAL,
      asOf: new Date("2026-08-10T00:00:00.000Z"),
      positionsComplete: true,
      cashComplete: false,
      positions: [
          { instrumentId: first.id, quantity: "10" },
          { instrumentId: exited.id, quantity: "5" },
        ],
    });
    const newest = await seedSnapshotSet(prisma, user.vault, {
      accountId: account.id,
      source: TransactionSource.MANUAL,
      asOf: new Date("2026-08-11T00:00:00.000Z"),
      positionsComplete: true,
      cashComplete: false,
      positions: [{ instrumentId: first.id, quantity: "10" }],
    });

    const run = await runReconciliation(prisma, user.vault);
    const omitted = run.items.find((item) => item.instrumentId === exited.id);

    expect(omitted?.status).toBe("MISMATCHED");
    expect(omitted?.brokerSnapshotSetId).toBe(newest.id);
    expect(omitted?.ledgerQuantity?.toString()).toBe("5");
    expect(omitted?.brokerQuantity?.toString()).toBe("0");
    expect(omitted?.deltaQuantity?.toString()).toBe("5");
  });

  it("compares dated evidence with the ledger as of the end of its own day, per domain", async () => {
    const { user, account } = await createContext("dated@example.com");
    const fund = await createInstrument("DATED");
    const row = (day: string, fields: { type: TransactionType; quantity?: string; amount: string; key: string }) =>
      seedTransaction(prisma, user.vault, {
        accountId: account.id,
        instrumentId: fields.quantity ? fund.id : null,
        source: TransactionSource.MANUAL,
        type: fields.type,
        tradeDate: new Date(`${day}T15:00:00.000Z`),
        currency: "GBP",
        quantity: fields.quantity ?? null,
        amount: fields.amount,
        dedupKey: fields.key,
      });
    // Monday: 8 shares and 100 in cash. Tuesday: 2 more shares, and 50 more cash.
    await row("2026-08-03", { type: TransactionType.ADJUSTMENT, quantity: "8", amount: "0", key: "mon-shares" });
    await row("2026-08-03", { type: TransactionType.DEPOSIT, amount: "100", key: "mon-cash" });
    await row("2026-08-04", { type: TransactionType.ADJUSTMENT, quantity: "2", amount: "0", key: "tue-shares" });
    await row("2026-08-04", { type: TransactionType.DEPOSIT, amount: "50", key: "tue-cash" });
    // The broker saw 10 shares on Monday (the ledger then held 8: a difference that Tuesday's row
    // must not hide), and 150 in cash on Tuesday evening (which the ledger agrees with).
    // Dated evidence (a manual set, source MANUAL; src/lib/ledger/evidence-cutoff.ts): it covers
    // the whole day it names, inclusive, so Monday's 15:00 rows count against a set taken at 09:00.
    // Stored without a stated offset, the day is read in UTC, as before the offset was kept.
    const positions = await seedSnapshotSet(prisma, user.vault, {
      accountId: account.id,
      source: TransactionSource.MANUAL,
      asOf: new Date("2026-08-03T09:00:00.000Z"),
      positionsComplete: true,
      cashComplete: false,
      positions: [{ instrumentId: fund.id, quantity: "10" }],
    });
    const cash = await seedSnapshotSet(prisma, user.vault, {
      accountId: account.id,
      source: TransactionSource.MANUAL,
      asOf: new Date("2026-08-04T20:00:00.000Z"),
      positionsComplete: false,
      cashComplete: true,
      cashBalances: [{ currency: "GBP", balance: "150" }],
    });

    const run = await runReconciliation(prisma, user.vault, { now: new Date("2026-08-20T12:00:00.000Z") });
    const position = run.items.find((item) => item.kind === "POSITION")!;
    expect(position).toMatchObject({ brokerSnapshotSetId: positions.id, status: "MISMATCHED", ledgerThrough: "2026-08-03" });
    // The date shown is the set's own date, not a day stepped back from an exclusive boundary.
    expect([position.ledgerThrough, run.items.find((item) => item.kind === "CASH")?.ledgerThrough]).toEqual(["2026-08-03", "2026-08-04"]);
    expect(position.ledgerQuantity?.toString()).toBe("8");
    expect(position.deltaQuantity?.toString()).toBe("-2");
    const cashItem = run.items.find((item) => item.kind === "CASH")!;
    expect(cashItem).toMatchObject({ brokerSnapshotSetId: cash.id, status: "MATCHED", ledgerThrough: "2026-08-04" });
    expect(cashItem.ledgerAmount?.toString()).toBe("150");
    expect(run.status).toBe("MISMATCHED");

    // Evidence dated after today has no usable date: it is compared with the present ledger,
    // and says so.
    const early = await runReconciliation(prisma, user.vault, { now: new Date("2026-08-02T12:00:00.000Z") });
    expect(early.items.find((item) => item.kind === "POSITION")).toMatchObject({ status: "MATCHED", ledgerThrough: null });
    // The stored run reads back with the same day.
    expect((await latestPresentedRun(prisma, user.vault))?.items.map((item) => item.ledgerThrough)).toEqual(early.items.map((item) => item.ledgerThrough));
  });

  it("reads the ledger and the evidence from one state of the database, so a statement committed between them is wholly in or wholly out", async () => {
    const { user, account } = await createContext("one-read@example.com");
    const fund = await createInstrument("ONEREAD");
    const shares = (quantity: string, key: string) =>
      seedTransaction(prisma, user.vault, {
        accountId: account.id,
        instrumentId: fund.id,
        source: TransactionSource.MANUAL,
        type: TransactionType.ADJUSTMENT,
        tradeDate: new Date("2026-08-03T10:00:00.000Z"),
        currency: "GBP",
        quantity,
        amount: "0",
        dedupKey: key,
      });
    await shares("8", "first-eight");
    const now = new Date("2026-08-20T12:00:00.000Z");
    let statement: { id: string } | null = null;
    // After the ledger is read and before the evidence is, a statement commits two more shares
    // on Monday and Monday's closing evidence of eight: the ledger through Monday holds ten.
    const run = await runReconciliation(prisma, user.vault, {
      now,
      hooks: {
        afterLedger: async () => {
          await shares("2", "two-more");
          statement = await seedSnapshotSet(prisma, user.vault, {
            accountId: account.id,
            source: TransactionSource.MANUAL,
            asOf: new Date("2026-08-03T20:00:00.000Z"),
            positionsComplete: true,
            cashComplete: false,
            positions: [{ instrumentId: fund.id, quantity: "8" }],
          });
        },
      },
    });
    expect(statement).not.toBeNull();
    // The run saw neither the rows nor the evidence: no item compares the evidence with the
    // ledger before its rows, and nothing is stored as matched.
    expect(run.items.some((item) => item.brokerSnapshotSetId === statement!.id)).toBe(false);
    expect(run.items.find((item) => item.kind === "POSITION")).toMatchObject({ status: "STALE" });
    expect(run.status).toBe("STALE");
    // The next run sees both, and the difference.
    const next = await runReconciliation(prisma, user.vault, { now });
    const position = next.items.find((item) => item.kind === "POSITION")!;
    expect(position).toMatchObject({ brokerSnapshotSetId: statement!.id, status: "MISMATCHED", ledgerThrough: "2026-08-03" });
    expect(position.ledgerQuantity?.toString()).toBe("10");
  });

  it("adds up broker positions that are one instrument", async () => {
    // A broker reports two trading lines of one security as two positions; the ledger holds one.
    const { user, account } = await createContext("two-lines@example.com");
    const fund = await createInstrument("TWOLINE");
    await addLedgerPosition({ vault: user.vault, accountId: account.id, instrumentId: fund.id, quantity: "12.5", key: "two-lines" });
    await seedSnapshotSet(prisma, user.vault, {
      accountId: account.id,
      source: TransactionSource.MANUAL,
      asOf: new Date("2026-08-10T00:00:00.000Z"),
      positionsComplete: true,
      cashComplete: false,
      positions: [
        { instrumentId: fund.id, quantity: "10" },
        { instrumentId: fund.id, quantity: "2.5" },
      ],
    });

    const run = await runReconciliation(prisma, user.vault);
    const items = run.items.filter((item) => item.instrumentId === fund.id);

    expect(items).toHaveLength(1);
    expect(items[0].status).toBe("MATCHED");
    expect(items[0].brokerQuantity?.toString()).toBe("12.5");
    expect(items[0].deltaQuantity?.toString()).toBe("0");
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
    await seedSnapshotSet(prisma, user.vault, {
      accountId: account.id,
      source: TransactionSource.MANUAL,
      asOf: new Date("2026-08-10T00:00:00.000Z"),
      positionsComplete: true,
      cashComplete: true,
      positions: [{ instrumentId: instrument.id, quantity: "10" }],
      cashBalances: [
          { currency: "GBP", balance: "100" },
          { currency: "USD", balance: "50" },
        ],
    });
    const latestPosition = await seedSnapshotSet(prisma, user.vault, {
      accountId: account.id,
      source: TransactionSource.MANUAL,
      asOf: new Date("2026-08-11T00:00:00.000Z"),
      positionsComplete: true,
      cashComplete: false,
      positions: [{ instrumentId: instrument.id, quantity: "9" }],
    });
    const latestCash = await seedSnapshotSet(prisma, user.vault, {
      accountId: account.id,
      source: TransactionSource.MANUAL,
      asOf: new Date("2026-08-12T00:00:00.000Z"),
      positionsComplete: false,
      cashComplete: true,
      positions: [{ instrumentId: instrument.id, quantity: "999" }],
      cashBalances: [{ currency: "GBP", balance: "100" }],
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
    const set = await seedSnapshotSet(prisma, user.vault, {
      accountId: account.id,
      rawPayloadId: raw.id,
      source: TransactionSource.MANUAL,
      asOf: new Date("2026-08-13T00:00:00.000Z"),
      positionsComplete: true,
      cashComplete: true,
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
    await seedSnapshotSet(prisma, first.user.vault, {
      id: "tie-a",
      accountId: first.account.id,
      source: TransactionSource.MANUAL,
      asOf,
      createdAt: new Date("2026-08-13T01:00:00.000Z"),
      positionsComplete: true,
      cashComplete: false,
      positions: [{ instrumentId: instrument.id, quantity: "1" }],
    });
    const latest = await seedSnapshotSet(prisma, first.user.vault, {
      id: "tie-z",
      accountId: first.account.id,
      source: TransactionSource.MANUAL,
      asOf,
      createdAt: new Date("2026-08-13T01:00:00.000Z"),
      positionsComplete: true,
      cashComplete: false,
      positions: [{ instrumentId: instrument.id, quantity: "3" }],
    });
    await seedSnapshotSet(prisma, other.user.vault, {
      accountId: other.account.id,
      source: TransactionSource.MANUAL,
      asOf: new Date("2026-08-14T00:00:00.000Z"),
      positionsComplete: true,
      cashComplete: false,
      positions: [{ instrumentId: instrument.id, quantity: "999" }],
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
    const firstSet = await seedSnapshotSet(prisma, user.vault, {
      accountId: firstAccount.id,
      source: TransactionSource.MANUAL,
      asOf: new Date("2026-08-12T00:00:00.000Z"),
      positionsComplete: true,
      cashComplete: false,
      positions: [{ instrumentId: firstInstrument.id, quantity: "1" }],
    });
    const secondSet = await seedSnapshotSet(prisma, user.vault, {
      accountId: secondAccount.id,
      source: TransactionSource.MANUAL,
      asOf: new Date("2026-08-13T00:00:00.000Z"),
      positionsComplete: true,
      cashComplete: false,
      positions: [{ instrumentId: secondInstrument.id, quantity: "2" }],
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

describe.sequential("stored reconciliation runs", () => {
  it("keeps the newest runs per user and presents the newest with names", async () => {
    const { user, account } = await createContext("kept-runs@example.com");
    const other = await createContext("kept-runs-other@example.com");
    const instrument = await createInstrument("KEPT");
    await addLedgerPosition({ vault: user.vault, accountId: account.id, instrumentId: instrument.id, quantity: "1", key: "kept-position" });
    await runReconciliation(prisma, other.user.vault);
    const ids: string[] = [];
    for (let i = 0; i < RECONCILIATION_RUNS_KEPT + 3; i += 1) ids.push((await runReconciliation(prisma, user.vault)).id);
    const stored = await listReconciliationRuns(prisma, user.vault);
    expect(stored.map((run) => run.id)).toEqual(ids.slice(-RECONCILIATION_RUNS_KEPT).reverse());
    expect(await listReconciliationRuns(prisma, other.user.vault)).toHaveLength(1);
    const latest = await latestPresentedRun(prisma, user.vault);
    expect(latest?.id).toBe(ids.at(-1));
    expect(latest?.items).toEqual([
      expect.objectContaining({ accountId: account.id, instrumentId: instrument.id, status: "STALE", account: expect.objectContaining({ name: "Reconciliation account" }), instrument: expect.objectContaining({ symbol: "KEPT" }) })
    ]);
  });

  it("deleting an empty account removes its results without evidence, and refuses one compared against evidence", async () => {
    const { user, account } = await createContext("delete-account@example.com");
    const empty = await seedAccount(prisma, user.vault, { institutionSlug: "reconciliation-test", name: "Empty", durableKey: "reconciliation-test:empty" });
    const instrument = await createInstrument("DEL");
    await addLedgerPosition({ vault: user.vault, accountId: account.id, instrumentId: instrument.id, quantity: "1", key: "kept" });
    await addLedgerPosition({ vault: user.vault, accountId: empty.id, instrumentId: instrument.id, quantity: "2", key: "later-removed" });
    // The empty account's only row is removed below; first record a STALE result for it.
    const before = await runReconciliation(prisma, user.vault);
    expect(before.items.map((item) => item.accountId).sort()).toEqual([account.id, empty.id].sort());
    await prisma.transaction.deleteMany({ where: { accountId: empty.id } });

    expect(await deleteAccountIfEmpty(prisma, user.vault, empty.id)).toBe(true);
    const [run] = await listReconciliationRuns(prisma, user.vault);
    expect(run).toMatchObject({ id: before.id, status: before.status });
    expect(run.items.map((item) => item.accountId)).toEqual([account.id]);

    const evidenced = await seedAccount(prisma, user.vault, { institutionSlug: "reconciliation-test", name: "Evidenced", durableKey: "reconciliation-test:evidenced" });
    const set = await seedSnapshotSet(prisma, user.vault, { accountId: evidenced.id, asOf: new Date("2026-08-13T00:00:00.000Z"), positionsComplete: false, cashComplete: true, cashBalances: [{ currency: "GBP", balance: "0" }] });
    expect((await runReconciliation(prisma, user.vault)).items).toContainEqual(expect.objectContaining({ accountId: evidenced.id, brokerSnapshotSetId: set.id }));
    await runReconciliation(prisma, user.vault);
    await prisma.brokerSnapshotSet.delete({ where: { id: set.id } });
    expect(await deleteAccountIfEmpty(prisma, user.vault, evidenced.id)).toBe(false);
    expect(await prisma.account.count({ where: { id: evidenced.id } })).toBe(1);
  });
});


describe.sequential("precise and dated evidence (docs/simplification/IMPLEMENTATION.md R1)", () => {
  /**
   * An account with 8 shares on Monday afternoon, 1 more on Monday evening in New York (after
   * midnight UTC), and 2 more in Tuesday's US session.
   */
  async function usWeek(email: string) {
    const { user, account } = await createContext(email);
    const fund = await createInstrument(`US${email.slice(0, 4).toUpperCase()}`);
    const shares = (tradeDate: string, quantity: string, key: string) =>
      seedTransaction(prisma, user.vault, {
        accountId: account.id,
        instrumentId: fund.id,
        source: TransactionSource.CSV,
        type: TransactionType.ADJUSTMENT,
        tradeDate: new Date(tradeDate),
        currency: "USD",
        quantity,
        amount: "0",
        dedupKey: key,
      });
    await shares("2026-08-03T15:00:00.000Z", "8", "mon-afternoon");
    await shares("2026-08-04T02:00:00.000Z", "1", "mon-evening-new-york");
    await shares("2026-08-04T14:00:00.000Z", "2", "tue-us-session");
    return { user, account, fund };
  }
  const now = new Date("2026-08-20T12:00:00.000Z");

  it("compares a statement's own evidence with the rows up to its instant, so a New York evening is not compared with the next US session", async () => {
    // A statement ending Monday 3 August in New York: its as-of time is 23:59:59 there (EDT),
    // which is 03:59:59 on Tuesday in UTC. The broker saw 9 shares; Tuesday's purchase is later.
    for (const [email, statedOffsetMinutes] of [["precise-kept@example.com", -240], ["precise-legacy@example.com", null]] as const) {
      const { user, account, fund } = await usWeek(email);
      const set = await insertSnapshotSet(prisma, user.vault, {
        accountId: account.id,
        rawPayloadId: null,
        source: TransactionSource.CSV,
        asOf: new Date("2026-08-04T03:59:59.000Z"),
        statedOffsetMinutes,
        positionsComplete: true,
        cashComplete: false,
        positions: [{ instrumentId: fund.id, quantity: "9" }],
        cashBalances: [],
      });
      const run = await runReconciliation(prisma, user.vault, { now });
      const item = run.items.find((entry) => entry.kind === "POSITION" && entry.brokerSnapshotSetId === set.id);
      // With or without the zone's offset kept, the date shown is the statement's last day.
      expect(item).toMatchObject({ status: "MATCHED", ledgerThrough: "2026-08-03" });
      expect(item?.ledgerQuantity?.toString()).toBe("9");
    }
  });

  it("counts a row at the statement's as-of instant, and none a millisecond after it", async () => {
    const { user, account, fund } = await usWeek("precise-edge@example.com");
    await seedTransaction(prisma, user.vault, {
      accountId: account.id,
      instrumentId: fund.id,
      source: TransactionSource.CSV,
      type: TransactionType.ADJUSTMENT,
      tradeDate: new Date("2026-08-04T03:59:59.000Z"),
      currency: "USD",
      quantity: "3",
      amount: "0",
      dedupKey: "at-as-of",
    });
    await seedTransaction(prisma, user.vault, {
      accountId: account.id,
      instrumentId: fund.id,
      source: TransactionSource.CSV,
      type: TransactionType.ADJUSTMENT,
      tradeDate: new Date("2026-08-04T03:59:59.001Z"),
      currency: "USD",
      quantity: "5",
      amount: "0",
      dedupKey: "after-as-of",
    });
    await insertSnapshotSet(prisma, user.vault, {
      accountId: account.id,
      rawPayloadId: null,
      source: TransactionSource.CSV,
      asOf: new Date("2026-08-04T03:59:59.000Z"),
      statedOffsetMinutes: -240,
      positionsComplete: true,
      cashComplete: false,
      positions: [{ instrumentId: fund.id, quantity: "12" }],
      cashBalances: [],
    });
    const run = await runReconciliation(prisma, user.vault, { now });
    expect(run.items.find((entry) => entry.kind === "POSITION")).toMatchObject({ status: "MATCHED", ledgerThrough: "2026-08-03" });
  });

  it("compares a manual set with the rows up to the end of its stated day in the zone of the offset it was written with", async () => {
    const { user, account, fund } = await usWeek("dated-offset@example.com");
    const raw = await ingestManualSnapshot({
      prisma,
      vault: user.vault,
      accountId: account.id,
      content: JSON.stringify({ asOf: "2026-08-03T23:30:00-04:00", positions: [{ instrumentId: fund.id, quantity: "9" }] }),
    });
    const [set] = await listSnapshotSets(prisma, user.vault);
    expect(set).toMatchObject({ id: raw.snapshotSetId, statedOffset: { offsetMinutes: -240 } });
    const run = await runReconciliation(prisma, user.vault, { now });
    // Monday in New York ends at 04:00 on Tuesday in UTC: the evening row counts, Tuesday's does not.
    expect(run.items.find((entry) => entry.kind === "POSITION")).toMatchObject({ status: "MATCHED", ledgerThrough: "2026-08-03" });
  });

  it("treats evidence dated after today in its own zone as having no usable date", async () => {
    const { user, account, fund } = await usWeek("dated-future@example.com");
    await insertSnapshotSet(prisma, user.vault, {
      accountId: account.id,
      rawPayloadId: null,
      source: TransactionSource.MANUAL,
      asOf: new Date("2026-08-04T03:30:00.000Z"),
      statedOffsetMinutes: -240,
      positionsComplete: true,
      cashComplete: false,
      positions: [{ instrumentId: fund.id, quantity: "11" }],
      cashBalances: [],
    });
    // At 03:45 UTC on Tuesday it is still Monday in New York: the set's day (Monday) is today there.
    const sameDay = await runReconciliation(prisma, user.vault, { now: new Date("2026-08-04T03:45:00.000Z") });
    expect(sameDay.items.find((entry) => entry.kind === "POSITION")).toMatchObject({ ledgerThrough: "2026-08-03" });
    // On Sunday the set's Monday is still ahead: compared with the present ledger, and it says so.
    const early = await runReconciliation(prisma, user.vault, { now: new Date("2026-08-02T12:00:00.000Z") });
    expect(early.items.find((entry) => entry.kind === "POSITION")).toMatchObject({ status: "MATCHED", ledgerThrough: null });
  });
});
