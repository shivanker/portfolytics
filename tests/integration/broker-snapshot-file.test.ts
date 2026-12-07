/**
 * A broker snapshot file (scripts/record-broker-snapshot.ts) against Postgres with a real vault
 * user: compared with the ledger, recorded through the manual evidence path with its exact
 * text stored first, and then compared by reconciliation. Evidence never changes the ledger.
 */
import { AccountType, PrismaClient, TransactionSource, TransactionType } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { compareBrokerSnapshotFile, recordBrokerSnapshotFile } from "@/lib/ledger/broker-snapshot-file";
import { runReconciliation } from "@/lib/ledger/reconciliation";
import type { VaultContext } from "@/lib/vault/context";
import { listSnapshotSets } from "@/lib/vault/repos/broker-evidence";
import { getRawPayloadWithContent } from "@/lib/vault/repos/raw-payloads";
import { evidenceCounts } from "./helpers/evidence-seed";
import { seedAccount, seedTransaction } from "./helpers/ledger-seed";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
if (new URL(testDatabaseUrl).pathname.replace(/^\//, "") !== "portfolytics_test") {
  throw new Error("Refusing to run integration tests against a database not named portfolytics_test");
}
const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

const ACCOUNT_KEY = "schwab:snapshot-test";

async function resetDatabase() {
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
}

/** An account holding 10 of a fund named by ISIN, 5 of a share named by FIGI and symbol, and 250.00 of cash. */
async function seed(email: string) {
  const { user, vault } = await createVaultUser(prisma, { email });
  const account = await seedAccount(prisma, vault, { institutionSlug: "schwab", name: "Snapshot test", accountType: AccountType.GIA, currency: "GBP", durableKey: ACCOUNT_KEY });
  const fund = await prisma.instrument.create({ data: { name: "Alpha Index Fund", isin: "GB00AAAAAAA6", currency: "GBP" } });
  const share = await prisma.instrument.create({ data: { name: "Example Corp", symbol: "EXMPL", figi: "BBG000000AB1", currency: "GBP" } });
  const base = { accountId: account.id, source: TransactionSource.CSV, currency: "GBP" } as const;
  await seedTransaction(prisma, vault, { ...base, type: TransactionType.DEPOSIT, tradeDate: new Date("2025-11-01T12:00:00Z"), amount: "1000.00", dedupKey: "deposit" });
  await seedTransaction(prisma, vault, { ...base, instrumentId: fund.id, type: TransactionType.BUY, tradeDate: new Date("2025-11-02T12:00:00Z"), quantity: "10", price: "50", amount: "-500.00", dedupKey: "buy-fund" });
  await seedTransaction(prisma, vault, { ...base, instrumentId: share.id, type: TransactionType.BUY, tradeDate: new Date("2025-11-03T12:00:00Z"), quantity: "5", price: "50", amount: "-250.00", dedupKey: "buy-share" });
  return { user, vault, account, fund, share };
}

const snapshot = (positions: object[], cash = "250.00") =>
  `${JSON.stringify(
    {
      asOf: "2025-12-01T09:30:00Z",
      note: "read off the broker's holdings page",
      positions,
      cashBalances: [{ currency: "GBP", balance: cash }]
    },
    null,
    2
  )}\n`;

async function ledgerCount(vault: VaultContext) {
  return prisma.transaction.count({ where: { userId: vault.userId } });
}

beforeAll(async () => {
  await prisma.$connect();
});
beforeEach(resetDatabase);
afterAll(async () => {
  await resetDatabase();
  await prisma.$disconnect();
});

describe.sequential("a broker snapshot file against Postgres", () => {
  it("records the file as evidence that reconciliation then compares with the ledger", async () => {
    const { vault, account, fund, share } = await seed("snapshot-file@example.com");
    const content = snapshot([
      { isin: "GB00AAAAAAA6", quantity: "10", marketValue: "520.00", currency: "GBP" },
      { figi: "BBG000000AB1", quantity: "4", note: "one share sold on the day" }
    ]);

    const comparison = await compareBrokerSnapshotFile(prisma, vault, { accountKey: ACCOUNT_KEY, content });
    expect(comparison.problems).toEqual([]);
    expect(comparison.rows.map((row) => [row.kind, row.label, row.ledger.toFixed(), row.broker.toFixed(), row.differs])).toEqual([
      ["position", "Alpha Index Fund", "10", "10", false],
      ["position", "Example Corp", "5", "4", true],
      ["cash", "Cash GBP", "250", "250", false]
    ]);
    const before = await ledgerCount(vault);

    const { recorded } = await recordBrokerSnapshotFile(prisma, vault, { accountKey: ACCOUNT_KEY, content });
    expect(recorded).toMatchObject({ accountId: account.id, positionCount: 2, cashBalanceCount: 1, positionsComplete: true, cashComplete: true });

    // The file's exact text, notes and all, is the evidence's raw payload.
    const raw = await getRawPayloadWithContent(prisma, vault, recorded.rawPayloadId);
    expect(raw).toMatchObject({ kind: "MANUAL_JSON", provider: "manual", content, replayStatus: "PARSED" });
    const [set] = await listSnapshotSets(prisma, vault, { rawPayloadId: recorded.rawPayloadId });
    expect(set.positions.map((position) => [position.instrumentId, position.quantity.toString()])).toEqual(
      expect.arrayContaining([
        [fund.id, "10"],
        [share.id, "4"]
      ])
    );
    expect(await ledgerCount(vault)).toBe(before);

    const run = await runReconciliation(prisma, vault);
    const item = (instrumentId: string) => run.items.find((entry) => entry.instrumentId === instrumentId);
    expect(item(fund.id)?.status).toBe("MATCHED");
    expect(item(share.id)).toMatchObject({ status: "MISMATCHED", brokerSnapshotSetId: set.id });
    expect(item(share.id)?.deltaQuantity?.toString()).toBe("1");
    expect(run.items.find((entry) => entry.kind === "CASH")?.status).toBe("MATCHED");
    expect(run.status).toBe("MISMATCHED");
  });

  it("names a position by symbol, and compares a holding the file lacks against zero", async () => {
    const { vault } = await seed("snapshot-symbol@example.com");
    const comparison = await compareBrokerSnapshotFile(prisma, vault, { accountKey: ACCOUNT_KEY, content: snapshot([{ symbol: "EXMPL", quantity: "5" }]) });
    expect(comparison.problems).toEqual([]);
    expect(comparison.rows.filter((row) => row.differs).map((row) => [row.label, row.ledger.toFixed(), row.broker.toFixed()])).toEqual([["Alpha Index Fund", "10", "0"]]);
  });

  it("refuses an instrument the user has neither traded nor evidenced, and stores nothing", async () => {
    const { vault } = await seed("snapshot-unknown@example.com");
    // In the catalogue, but not in this user's ledger: the evidence path does not take it.
    await prisma.instrument.create({ data: { name: "Other Fund", isin: "GB00DDDDDDD4", currency: "GBP" } });
    const content = snapshot([
      { isin: "GB00DDDDDDD4", quantity: "1" },
      { isin: "GB00CCCCCCC8", quantity: "1" }
    ]);
    const comparison = await compareBrokerSnapshotFile(prisma, vault, { accountKey: ACCOUNT_KEY, content });
    expect(comparison.problems).toEqual([
      "isin GB00DDDDDDD4: not an instrument you have traded or recorded evidence for (the evidence path takes only those)",
      "isin GB00CCCCCCC8: not an instrument you have traded or recorded evidence for (the evidence path takes only those)"
    ]);
    await expect(recordBrokerSnapshotFile(prisma, vault, { accountKey: ACCOUNT_KEY, content })).rejects.toThrow("Refusing to record a snapshot with 2 problems");
    expect(await prisma.rawPayload.count({ where: { userId: vault.userId } })).toBe(0);
    expect(await evidenceCounts(prisma, vault)).toEqual({ sets: 0, positions: 0, cashBalances: 0 });
  });

  it("refuses a symbol that names more than one of the user's instruments", async () => {
    const { vault, account } = await seed("snapshot-ambiguous@example.com");
    const twin = await prisma.instrument.create({ data: { name: "Example Corp (other listing)", symbol: "EXMPL", exchange: "XOTH", currency: "USD" } });
    await seedTransaction(prisma, vault, {
      accountId: account.id,
      instrumentId: twin.id,
      type: TransactionType.BUY,
      tradeDate: new Date("2025-11-04T12:00:00Z"),
      currency: "GBP",
      quantity: "1",
      price: "1",
      amount: "-1.00",
      dedupKey: "buy-twin"
    });
    const comparison = await compareBrokerSnapshotFile(prisma, vault, { accountKey: ACCOUNT_KEY, content: snapshot([{ symbol: "EXMPL", quantity: "5" }]) });
    expect(comparison.problems).toEqual(["symbol EXMPL: names more than one of your instruments; name it by its ISIN or FIGI"]);
  });

  it("compares with the ledger as of the end of the file's day, so a trade on a later day is no difference", async () => {
    const { vault, account, share } = await seed("snapshot-as-of@example.com");
    // A fee dated the day the figures were read, at the nominal noon a date-only source gets: the
    // broker's page, read that morning, already shows it.
    await seedTransaction(prisma, vault, {
      accountId: account.id,
      source: TransactionSource.CSV,
      type: TransactionType.FEE,
      tradeDate: new Date("2025-12-01T12:00:00Z"),
      currency: "GBP",
      amount: "-1.50",
      dedupKey: "same-day-fee"
    });
    // The whole share holding is sold the day after the broker's figures were read.
    await seedTransaction(prisma, vault, {
      accountId: account.id,
      instrumentId: share.id,
      source: TransactionSource.CSV,
      type: TransactionType.SELL,
      tradeDate: new Date("2025-12-02T12:00:00Z"),
      currency: "GBP",
      quantity: "5",
      price: "52",
      amount: "260.00",
      dedupKey: "sell-share"
    });
    const content = snapshot([
      { isin: "GB00AAAAAAA6", quantity: "10" },
      { figi: "BBG000000AB1", quantity: "5" }
    ]);
    const comparison = await compareBrokerSnapshotFile(prisma, vault, { accountKey: ACCOUNT_KEY, content });
    expect(comparison.problems).toEqual([]);
    expect(comparison.rows.map((row) => [row.label, row.ledger.toFixed(), row.broker.toFixed(), row.differs])).toEqual([
      ["Alpha Index Fund", "10", "10", false],
      ["Example Corp", "5", "5", false],
      ["Cash GBP", "248.5", "250", true]
    ]);
  });

  it("compares a file stamped just past midnight with the present ledger, as the stored reconciliation does", async () => {
    const { vault, account, share } = await seed("snapshot-midnight@example.com");
    // The whole share holding is sold two days later: a row after the end of the file's date.
    await seedTransaction(prisma, vault, {
      accountId: account.id,
      instrumentId: share.id,
      source: TransactionSource.CSV,
      type: TransactionType.SELL,
      tradeDate: new Date("2025-12-04T12:00:00Z"),
      currency: "GBP",
      quantity: "5",
      price: "52",
      amount: "260.00",
      dedupKey: "later-sell"
    });
    // Two minutes before midnight, a file stamped one minute after it: within the five minutes'
    // allowance, but its date is tomorrow, which the broker cannot have seen yet.
    const now = new Date("2025-12-02T23:58:00Z");
    const content = `${JSON.stringify({ asOf: "2025-12-03T00:01:00Z", positions: [{ isin: "GB00AAAAAAA6", quantity: "10" }, { figi: "BBG000000AB1", quantity: "5" }], cashBalances: [{ currency: "GBP", balance: "250.00" }] }, null, 2)}\n`;
    const comparison = await compareBrokerSnapshotFile(prisma, vault, { accountKey: ACCOUNT_KEY, content, now });
    expect(comparison.problems).toEqual([]);
    expect(comparison.rows.map((row) => [row.label, row.ledger.toFixed(), row.broker.toFixed(), row.differs])).toEqual([
      ["Alpha Index Fund", "10", "10", false],
      ["Example Corp", "0", "5", true],
      ["Cash GBP", "510", "250", true]
    ]);

    await recordBrokerSnapshotFile(prisma, vault, { accountKey: ACCOUNT_KEY, content });
    const run = await runReconciliation(prisma, vault, { now });
    const shareItem = run.items.find((entry) => entry.instrumentId === share.id);
    const cashItem = run.items.find((entry) => entry.kind === "CASH");
    expect([shareItem?.ledgerQuantity?.toFixed(), cashItem?.ledgerAmount?.toFixed()]).toEqual(["0", "510"]);
  });

  it("finds an ISIN or FIGI the catalogue holds only as an alias, still only among the user's instruments", async () => {
    const { vault, account } = await seed("snapshot-alias@example.com");
    // The catalogue learned these identifiers as aliases; the instruments' own fields are empty.
    const aliased = await prisma.instrument.create({
      data: {
        name: "Beta Fund",
        currency: "GBP",
        aliases: { create: [{ source: "canonical", aliasType: "isin", aliasValue: "GB00EEEEEEE0" }, { source: "canonical", aliasType: "figi", aliasValue: "BBG000000EF2" }] }
      }
    });
    await prisma.instrument.create({
      data: { name: "Gamma Fund", currency: "GBP", aliases: { create: [{ source: "canonical", aliasType: "isin", aliasValue: "GB00FFFFFFF9" }] } }
    });
    await seedTransaction(prisma, vault, {
      accountId: account.id,
      instrumentId: aliased.id,
      source: TransactionSource.CSV,
      type: TransactionType.BUY,
      tradeDate: new Date("2025-11-05T12:00:00Z"),
      currency: "GBP",
      quantity: "3",
      price: "10",
      amount: "-30.00",
      dedupKey: "buy-aliased"
    });

    const byIsin = await compareBrokerSnapshotFile(prisma, vault, { accountKey: ACCOUNT_KEY, content: snapshot([{ isin: "GB00EEEEEEE0", quantity: "3" }], "220.00") });
    expect(byIsin.problems).toEqual([]);
    expect(byIsin.rows.find((row) => row.label === "Beta Fund")).toMatchObject({ differs: false });
    const byFigi = await compareBrokerSnapshotFile(prisma, vault, { accountKey: ACCOUNT_KEY, content: snapshot([{ figi: "BBG000000EF2", quantity: "3" }], "220.00") });
    expect(byFigi.problems).toEqual([]);
    // An alias of an instrument the user has not traded is still not theirs to evidence.
    const other = await compareBrokerSnapshotFile(prisma, vault, { accountKey: ACCOUNT_KEY, content: snapshot([{ isin: "GB00FFFFFFF9", quantity: "1" }]) });
    expect(other.problems).toEqual(["isin GB00FFFFFFF9: not an instrument you have traded or recorded evidence for (the evidence path takes only those)"]);

    const { recorded } = await recordBrokerSnapshotFile(prisma, vault, {
      accountKey: ACCOUNT_KEY,
      content: snapshot([{ isin: "GB00AAAAAAA6", quantity: "10" }, { figi: "BBG000000AB1", quantity: "5" }, { isin: "GB00EEEEEEE0", quantity: "3" }], "220.00")
    });
    const [set] = await listSnapshotSets(prisma, vault, { rawPayloadId: recorded.rawPayloadId });
    expect(set.positions.map((position) => position.instrumentId)).toContain(aliased.id);
  });
});
