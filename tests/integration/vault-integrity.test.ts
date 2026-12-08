/**
 * Integrity guardrails for the converted tables (docs/PRIVACY_MODEL.md "Integrity", PLAN WP5
 * "Tests"):
 *
 * - One user's key cannot open another user's rows: the repositories never return them, and
 *   opening the ciphertext with the other user's key fails.
 * - A ciphertext moved to another row, another column, or another user fails to open.
 * - A changed plaintext column with economic meaning (a transaction's type, trade date,
 *   account, or source; a batch's source or raw payload; a raw payload's kind; a row's
 *   disposition) or a changed blind index is detected on read.
 *
 * Rows are written through the real import path. All values are synthetic.
 */
import { AccountType, PrismaClient, RawPayloadKind, TransactionSource } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import { parseTransactionsCsv } from "@/lib/import/csv";
import { loadTransactions } from "@/lib/ledger/loader";
import { commitImportBatch, createImportPreview } from "@/lib/ledger/ingestion";
import { storeRawPayload } from "@/lib/raw-payloads";
import type { VaultContext } from "@/lib/vault/context";
import { VaultCryptoError } from "@/lib/vault/crypto";
import { getAccount, getAccounts, listAccounts, ACCOUNT_PAYLOAD } from "@/lib/vault/repos/accounts";
import { getSnapshotSet, listSnapshotSets, SNAPSHOT_SET_PAYLOAD } from "@/lib/vault/repos/broker-evidence";
import { getImportBatchWithRows, listImportBatches } from "@/lib/vault/repos/import-batches";
import { CLASSIFICATION_PAYLOAD, getClassification, listClassifications, saveClassification } from "@/lib/vault/repos/classifications";
import { createReconciliationRun, latestReconciliationRun, listReconciliationRuns, RECONCILIATION_RUN_PAYLOAD } from "@/lib/vault/repos/reconciliation-runs";
import { getRawPayload, getRawPayloadWithContent } from "@/lib/vault/repos/raw-payloads";
import { getTransaction, listLedger, TRANSACTION_PAYLOAD } from "@/lib/vault/repos/transactions";
import { deleteTransferDecisions, insertTransferDismissals, insertTransferLinks, listTransferDecisions, TRANSFER_DECISION_PAYLOAD, TransferRowTakenError } from "@/lib/vault/repos/transfer-decisions";
import { D } from "@/lib/decimal";
import { openColumn, VaultIntegrityError } from "@/lib/vault/rows";
import { rebuildValuation } from "@/lib/valuation/persist";
import { openSnapshot, readSnapshotBlobs, readSnapshotState } from "@/lib/valuation/snapshot-store";
import { SNAPSHOT_META_PAYLOAD } from "@/lib/vault/repos/valuation-snapshots";
import { seedSnapshotSet } from "./helpers/evidence-seed";
import { seedAccount } from "./helpers/ledger-seed";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
if (!isTestDatabase(new URL(testDatabaseUrl).pathname.replace(/^\//, ""))) throw new Error("Refusing to run against a non-test database");

const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });
const fixture = [
  "Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),Total,Currency (Total),ID",
  "Deposit,2024-01-01T09:00:00Z,,,,,,GBP,1000,GBP,int-0",
  "Market buy,2024-01-02T10:00:00Z,XS0INTEGRTY0,INTG,Integrity Holdings plc,10,90,GBP,900,GBP,int-1"
].join("\n");

type User = { id: string; vault: VaultContext };

async function importFor(user: User, durableKey: string) {
  const raw = await storeRawPayload({ prisma, vault: user.vault, kind: RawPayloadKind.CSV_TEXT, provider: "integrity-broker", sourceRef: `${durableKey}.csv`, content: fixture });
  const transactions = parseTransactionsCsv(fixture, { institutionSlug: "integrity-broker", accountName: `Integrity ${durableKey}`, accountType: AccountType.ISA, accountCurrency: "GBP", durableAccountKey: durableKey });
  const preview = await createImportPreview({ prisma, vault: user.vault, filename: `${durableKey}.csv`, rawPayloadId: raw.id, provider: "integrity-broker", source: TransactionSource.CSV, transactions });
  return commitImportBatch(prisma, user.vault, preview.id);
}

let alice: User;
let bob: User;

async function reset() {
  await prisma.user.deleteMany({ where: { email: { in: ["integrity-alice@example.test", "integrity-bob@example.test"] } } });
  await prisma.instrument.deleteMany({ where: { isin: "XS0INTEGRTY0" } });
  await prisma.institution.deleteMany({ where: { slug: "integrity-broker" } });
}

beforeAll(async () => {
  await prisma.$connect();
});

beforeEach(async () => {
  await reset();
  const a = await createVaultUser(prisma, { email: "integrity-alice@example.test" });
  const b = await createVaultUser(prisma, { email: "integrity-bob@example.test" });
  alice = { id: a.user.id, vault: a.vault };
  bob = { id: b.user.id, vault: b.vault };
});

afterAll(async () => {
  await reset();
  await prisma.$disconnect();
});

async function expectCrypto(promise: Promise<unknown>) {
  await expect(promise).rejects.toBeInstanceOf(VaultCryptoError);
}

async function expectIntegrity(promise: Promise<unknown>, field: string) {
  await expect(promise).rejects.toBeInstanceOf(VaultIntegrityError);
  await expect(promise).rejects.toMatchObject({ field });
}

describe("one user's key cannot open another user's rows", () => {
  it("the repositories return nothing of another user's", async () => {
    const batch = await importFor(alice, "alice-isa");
    const [tx] = await listLedger(prisma, alice.vault);
    const [account] = await listAccounts(prisma, alice.vault);
    expect(await getTransaction(prisma, bob.vault, tx.id)).toBeNull();
    expect(await getAccount(prisma, bob.vault, account.id)).toBeNull();
    expect(await getAccounts(prisma, bob.vault, [account.id])).toEqual([]);
    expect(await getRawPayload(prisma, bob.vault, batch.rawPayloadId)).toBeNull();
    expect(await getImportBatchWithRows(prisma, bob.vault, batch.id)).toBeNull();
    expect(await listLedger(prisma, bob.vault)).toEqual([]);
    expect(await listImportBatches(prisma, bob.vault)).toEqual([]);
  });

  it("opening the ciphertext with another user's key fails", async () => {
    await importFor(alice, "alice-isa");
    const stored = await prisma.transaction.findFirstOrThrow({ where: { userId: alice.id }, select: { id: true, payload: true } });
    expect(openColumn(alice.vault, TRANSACTION_PAYLOAD, { table: "Transaction", column: "payload", rowId: stored.id }, stored.payload).dedupKey).toMatch(/^e:/);
    expect(() => openColumn(bob.vault, TRANSACTION_PAYLOAD, { table: "Transaction", column: "payload", rowId: stored.id }, stored.payload)).toThrow(VaultCryptoError);
    const account = await prisma.account.findFirstOrThrow({ where: { userId: alice.id }, select: { id: true, payload: true } });
    expect(() => openColumn(bob.vault, ACCOUNT_PAYLOAD, { table: "Account", column: "payload", rowId: account.id }, account.payload)).toThrow(VaultCryptoError);
  });

  it("two users importing the same file neither collide nor correlate", async () => {
    await importFor(alice, "same-key");
    await importFor(bob, "same-key");
    const [a, b] = await Promise.all([alice, bob].map((user) => prisma.transaction.findMany({ where: { userId: user.id }, select: { importIdentity: true, instrumentIndex: true }, orderBy: { tradeDate: "asc" } })));
    expect(a).toHaveLength(2);
    expect(b).toHaveLength(2);
    const aValues = new Set(a.flatMap((row) => [row.importIdentity, row.instrumentIndex]).filter(Boolean));
    expect(b.flatMap((row) => [row.importIdentity, row.instrumentIndex]).filter((value) => value && aValues.has(value))).toEqual([]);
    const [aAccount, bAccount] = await Promise.all([alice, bob].map((user) => prisma.account.findFirstOrThrow({ where: { userId: user.id }, select: { identityIndex: true } })));
    expect(aAccount.identityIndex).not.toBe(bAccount.identityIndex);
    const [aRaw, bRaw] = await Promise.all([alice, bob].map((user) => prisma.rawPayload.findFirstOrThrow({ where: { userId: user.id }, select: { contentIndex: true } })));
    expect(aRaw.contentIndex).not.toBe(bRaw.contentIndex);
  });
});

describe("a moved ciphertext fails to open", () => {
  it("to another row", async () => {
    await importFor(alice, "alice-isa");
    const [first, second] = await prisma.transaction.findMany({ where: { userId: alice.id }, select: { id: true, payload: true }, orderBy: { tradeDate: "asc" } });
    await prisma.transaction.update({ where: { id: second.id }, data: { payload: first.payload } });
    await expectCrypto(getTransaction(prisma, alice.vault, second.id));
    await expectCrypto(loadTransactions(prisma, alice.vault));
  });

  it("to another column", async () => {
    const batch = await importFor(alice, "alice-isa");
    const stored = await prisma.rawPayload.findUniqueOrThrow({ where: { id: batch.rawPayloadId }, select: { payload: true, content: true } });
    await prisma.rawPayload.update({ where: { id: batch.rawPayloadId }, data: { content: stored.payload } });
    await expectCrypto(getRawPayloadWithContent(prisma, alice.vault, batch.rawPayloadId));
    await prisma.rawPayload.update({ where: { id: batch.rawPayloadId }, data: { content: stored.content, payload: stored.content } });
    await expectCrypto(getRawPayload(prisma, alice.vault, batch.rawPayloadId));
  });

  it("to another user", async () => {
    await importFor(alice, "alice-isa");
    const bobAccount = await seedAccount(prisma, bob.vault, { institutionSlug: "integrity-broker", name: "Bob ISA", durableKey: "integrity-broker:bob" });
    const moved = await prisma.transaction.findFirstOrThrow({ where: { userId: alice.id }, select: { id: true } });
    await prisma.transaction.update({ where: { id: moved.id }, data: { userId: bob.id, accountId: bobAccount.id, importBatchId: null, rawPayloadId: null } });
    await expectCrypto(getTransaction(prisma, bob.vault, moved.id));
    await expectCrypto(listLedger(prisma, bob.vault));
  });
});

describe("a tampered plaintext column is detected through its authenticated copy", () => {
  async function firstBuy(user: User) {
    return prisma.transaction.findFirstOrThrow({ where: { userId: user.id, type: "BUY" }, select: { id: true } });
  }

  it("a transaction's type", async () => {
    await importFor(alice, "alice-isa");
    const { id } = await firstBuy(alice);
    await prisma.transaction.update({ where: { id }, data: { type: "SELL" } });
    await expectIntegrity(getTransaction(prisma, alice.vault, id), "type");
    await expectIntegrity(loadTransactions(prisma, alice.vault), "type");
  });

  it("a transaction's trade date", async () => {
    await importFor(alice, "alice-isa");
    const { id } = await firstBuy(alice);
    await prisma.transaction.update({ where: { id }, data: { tradeDate: new Date("2024-01-02T10:00:00.001Z") } });
    await expectIntegrity(getTransaction(prisma, alice.vault, id), "tradeDate");
  });

  it("a transaction's account", async () => {
    await importFor(alice, "alice-isa");
    const other = await seedAccount(prisma, alice.vault, { institutionSlug: "integrity-broker", name: "Alice GIA", durableKey: "integrity-broker:alice-gia" });
    const { id } = await firstBuy(alice);
    await prisma.transaction.update({ where: { id }, data: { accountId: other.id } });
    await expectIntegrity(getTransaction(prisma, alice.vault, id), "accountId");
  });

  it("a transaction's source", async () => {
    await importFor(alice, "alice-isa");
    const { id } = await firstBuy(alice);
    await prisma.transaction.update({ where: { id }, data: { source: "MANUAL" } });
    await expectIntegrity(getTransaction(prisma, alice.vault, id), "source");
  });

  // Review finding 10: rows of one statement often share a trade instant, and `createdAt` is
  // plaintext with no authenticated copy. Ledger order is trade date, then id (bound to the row's
  // ciphertext), so swapping creation times cannot put a sale before the purchase it followed.
  it("swapping two same-instant rows' creation times does not reorder the ledger", async () => {
    const sameInstant = [
      "Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),Total,Currency (Total),ID",
      "Deposit,2024-01-01T09:00:00Z,,,,,,GBP,1000,GBP,ord-0",
      "Market buy,2024-01-02T10:00:00Z,XS0INTEGRTY0,INTG,Integrity Holdings plc,10,90,GBP,900,GBP,ord-1",
      "Market sell,2024-01-02T10:00:00Z,XS0INTEGRTY0,INTG,Integrity Holdings plc,10,95,GBP,950,GBP,ord-2"
    ].join("\n");
    const raw = await storeRawPayload({ prisma, vault: alice.vault, kind: RawPayloadKind.CSV_TEXT, provider: "integrity-broker", sourceRef: "order.csv", content: sameInstant });
    const parsed = parseTransactionsCsv(sameInstant, { institutionSlug: "integrity-broker", accountName: "Integrity order", accountType: AccountType.ISA, accountCurrency: "GBP", durableAccountKey: "alice-order" });
    const preview = await createImportPreview({ prisma, vault: alice.vault, filename: "order.csv", rawPayloadId: raw.id, provider: "integrity-broker", source: TransactionSource.CSV, transactions: parsed });
    await commitImportBatch(prisma, alice.vault, preview.id);
    const before = (await listLedger(prisma, alice.vault)).map((tx) => tx.type);
    expect(before).toEqual(["DEPOSIT", "BUY", "SELL"]);
    const buy = await prisma.transaction.findFirstOrThrow({ where: { userId: alice.id, type: "BUY" } });
    const sell = await prisma.transaction.findFirstOrThrow({ where: { userId: alice.id, type: "SELL" } });
    await prisma.transaction.update({ where: { id: buy.id }, data: { createdAt: new Date(sell.createdAt.getTime() + 60_000) } });
    await prisma.transaction.update({ where: { id: sell.id }, data: { createdAt: new Date(buy.createdAt.getTime() - 60_000) } });
    expect((await listLedger(prisma, alice.vault)).map((tx) => tx.type)).toEqual(before);
    expect((await loadTransactions(prisma, alice.vault)).map((tx) => tx.type)).toEqual(before);
  });

  it("a transaction's blind indexes", async () => {
    await importFor(alice, "alice-isa");
    const [deposit, buy] = await prisma.transaction.findMany({ where: { userId: alice.id }, select: { id: true, instrumentIndex: true, importIdentity: true }, orderBy: { tradeDate: "asc" } });
    await prisma.transaction.update({ where: { id: deposit.id }, data: { instrumentIndex: buy.instrumentIndex } });
    await expectIntegrity(getTransaction(prisma, alice.vault, deposit.id), "instrumentIndex");
    await prisma.transaction.update({ where: { id: deposit.id }, data: { instrumentIndex: null, importIdentity: "AAAAAAAAAAAAAAAAAAAAAA" } });
    await expectIntegrity(getTransaction(prisma, alice.vault, deposit.id), "importIdentity");
  });

  it("an account's identity index", async () => {
    await importFor(alice, "alice-isa");
    const account = await prisma.account.findFirstOrThrow({ where: { userId: alice.id }, select: { id: true } });
    await prisma.account.update({ where: { id: account.id }, data: { identityIndex: "AAAAAAAAAAAAAAAAAAAAAA" } });
    await expectIntegrity(getAccount(prisma, alice.vault, account.id), "identityIndex");
  });

  it("a raw payload's kind and an import batch's source", async () => {
    const batch = await importFor(alice, "alice-isa");
    await prisma.rawPayload.update({ where: { id: batch.rawPayloadId }, data: { kind: "MANUAL_JSON" } });
    await expectIntegrity(getRawPayload(prisma, alice.vault, batch.rawPayloadId), "kind");
    await prisma.importBatch.update({ where: { id: batch.id }, data: { source: "MANUAL" } });
    await expectIntegrity(getImportBatchWithRows(prisma, alice.vault, batch.id), "source");
  });

  it("an import row's disposition", async () => {
    const batch = await importFor(alice, "alice-isa");
    await prisma.importRow.update({ where: { id: batch.rows[0].id }, data: { disposition: "INVALID" } });
    await expectIntegrity(getImportBatchWithRows(prisma, alice.vault, batch.id), "disposition");
  });
});

describe("broker evidence", () => {
  async function evidenceFor(user: User, key: string) {
    const account = await seedAccount(prisma, user.vault, { institutionSlug: "integrity-broker", name: `Evidence ${key}`, durableKey: `integrity-broker:${key}` });
    const instrument = await prisma.instrument.create({ data: { name: "Integrity Holdings plc", isin: "XS0INTEGRTY0", currency: "GBP" } });
    const asOf = new Date("2024-02-01T12:00:00.000Z");
    const first = await seedSnapshotSet(prisma, user.vault, { accountId: account.id, asOf, positionsComplete: true, cashComplete: true, positions: [{ instrumentId: instrument.id, quantity: "10", marketValue: "950", currency: "GBP" }], cashBalances: [{ currency: "GBP", balance: "12.5" }] });
    const second = await seedSnapshotSet(prisma, user.vault, { accountId: account.id, asOf: new Date("2024-02-02T12:00:00.000Z"), positionsComplete: false, cashComplete: true, cashBalances: [] });
    return { account, first, second };
  }

  it("another user can neither list nor open a snapshot set", async () => {
    const { first } = await evidenceFor(alice, "alice-evidence");
    expect(await getSnapshotSet(prisma, bob.vault, first.id)).toBeNull();
    expect(await listSnapshotSets(prisma, bob.vault)).toEqual([]);
    const stored = await prisma.brokerSnapshotSet.findUniqueOrThrow({ where: { id: first.id }, select: { payload: true } });
    expect(openColumn(alice.vault, SNAPSHOT_SET_PAYLOAD, { table: "BrokerSnapshotSet", column: "payload", rowId: first.id }, stored.payload).positions).toHaveLength(1);
    expect(() => openColumn(bob.vault, SNAPSHOT_SET_PAYLOAD, { table: "BrokerSnapshotSet", column: "payload", rowId: first.id }, stored.payload)).toThrow(VaultCryptoError);
  });

  it("a payload moved to another set fails to open", async () => {
    const { first, second } = await evidenceFor(alice, "alice-evidence");
    const stored = await prisma.brokerSnapshotSet.findUniqueOrThrow({ where: { id: first.id }, select: { payload: true } });
    await prisma.brokerSnapshotSet.update({ where: { id: second.id }, data: { payload: stored.payload } });
    await expectCrypto(getSnapshotSet(prisma, alice.vault, second.id));
    await expectCrypto(listSnapshotSets(prisma, alice.vault));
  });

  it("a changed as-of time, completeness flag, source, or account is detected", async () => {
    const { first, second } = await evidenceFor(alice, "alice-evidence");
    const other = await seedAccount(prisma, alice.vault, { institutionSlug: "integrity-broker", name: "Other", durableKey: "integrity-broker:other" });
    const cases: Array<[string, Record<string, unknown>]> = [
      ["asOf", { asOf: new Date("2024-03-01T12:00:00.000Z") }],
      ["positionsComplete", { positionsComplete: false }],
      ["cashComplete", { cashComplete: false }],
      ["source", { source: "CSV" }],
      ["accountId", { accountId: other.id }]
    ];
    for (const [field, data] of cases) {
      const before = await prisma.brokerSnapshotSet.findUniqueOrThrow({ where: { id: first.id } });
      await prisma.brokerSnapshotSet.update({ where: { id: first.id }, data });
      await expectIntegrity(getSnapshotSet(prisma, alice.vault, first.id), field);
      await expectIntegrity(listSnapshotSets(prisma, alice.vault), field);
      await prisma.brokerSnapshotSet.update({ where: { id: first.id }, data: { asOf: before.asOf, positionsComplete: before.positionsComplete, cashComplete: before.cashComplete, source: before.source, accountId: before.accountId } });
    }
    // An explicit empty report stays distinct from a missing domain.
    expect(await getSnapshotSet(prisma, alice.vault, second.id)).toMatchObject({ positionsComplete: false, cashComplete: true, positions: [], cashBalances: [] });
  });
});

describe("reconciliation runs", () => {
  async function runsFor(user: User) {
    const account = await seedAccount(prisma, user.vault, { institutionSlug: "integrity-broker", name: "Runs", durableKey: "integrity-broker:runs" });
    const item = { accountId: account.id, brokerSnapshotSetId: "set-1", kind: "CASH" as const, currency: "GBP", ledgerAmount: "10", brokerAmount: "9", deltaAmount: "1", status: "MISMATCHED" as const };
    const first = await createReconciliationRun(prisma, user.vault, { status: "MISMATCHED", tolerance: { cash: "0.01" }, items: [item], asOf: new Date("2024-02-01T00:00:00.000Z") });
    const second = await createReconciliationRun(prisma, user.vault, { status: "MATCHED", tolerance: { cash: "0.01" }, items: [], asOf: new Date("2024-02-02T00:00:00.000Z") });
    return { first, second };
  }

  it("another user can neither list nor open a run", async () => {
    const { first } = await runsFor(alice);
    expect(await latestReconciliationRun(prisma, bob.vault)).toBeNull();
    expect(await listReconciliationRuns(prisma, bob.vault)).toEqual([]);
    const stored = await prisma.reconciliationRun.findUniqueOrThrow({ where: { id: first.id }, select: { payload: true } });
    expect(() => openColumn(bob.vault, RECONCILIATION_RUN_PAYLOAD, { table: "ReconciliationRun", column: "payload", rowId: first.id }, stored.payload)).toThrow(VaultCryptoError);
  });

  it("a payload moved to another run fails to open", async () => {
    const { first, second } = await runsFor(alice);
    const stored = await prisma.reconciliationRun.findUniqueOrThrow({ where: { id: first.id }, select: { payload: true } });
    await prisma.reconciliationRun.update({ where: { id: second.id }, data: { payload: stored.payload } });
    await expectCrypto(latestReconciliationRun(prisma, alice.vault));
  });

  it("a changed status or as-of time is detected", async () => {
    const { second } = await runsFor(alice);
    await prisma.reconciliationRun.update({ where: { id: second.id }, data: { status: "MISMATCHED" } });
    await expectIntegrity(latestReconciliationRun(prisma, alice.vault), "status");
    await prisma.reconciliationRun.update({ where: { id: second.id }, data: { status: "MATCHED", asOf: new Date("2024-02-03T00:00:00.000Z") } });
    await expectIntegrity(latestReconciliationRun(prisma, alice.vault), "asOf");
  });
});

describe("classification overrides", () => {
  const fields = { assetClass: null, vehicle: null, sector: "ENERGY", region: "UK", country: null };

  it("another user can neither find nor open an override, and the indexes do not correlate", async () => {
    const instrument = await prisma.instrument.create({ data: { name: "Integrity Holdings plc", isin: "XS0INTEGRTY0", currency: "GBP" } });
    const saved = await saveClassification(prisma, alice.vault, instrument.id, fields);
    await saveClassification(prisma, bob.vault, instrument.id, fields);
    expect(await getClassification(prisma, bob.vault, instrument.id)).toMatchObject({ sector: "ENERGY" });
    expect((await listClassifications(prisma, bob.vault)).map((c) => c.id)).not.toContain(saved.id);
    const [a, b] = await Promise.all([alice, bob].map((user) => prisma.userInstrumentClassification.findFirstOrThrow({ where: { userId: user.id }, select: { instrumentIndex: true } })));
    expect(a.instrumentIndex).not.toBe(b.instrumentIndex);
    const stored = await prisma.userInstrumentClassification.findUniqueOrThrow({ where: { id: saved.id }, select: { payload: true } });
    expect(() => openColumn(bob.vault, CLASSIFICATION_PAYLOAD, { table: "UserInstrumentClassification", column: "payload", rowId: saved.id }, stored.payload)).toThrow(VaultCryptoError);
  });

  it("an override moved to another instrument (index or payload) is detected", async () => {
    const one = await prisma.instrument.create({ data: { name: "Integrity Holdings plc", isin: "XS0INTEGRTY0", currency: "GBP" } });
    const two = await prisma.instrument.create({ data: { name: "Integrity Two plc", isin: "XS0INTEGRTY0", currency: "GBP" } });
    const first = await saveClassification(prisma, alice.vault, one.id, fields);
    const second = await saveClassification(prisma, alice.vault, two.id, { ...fields, sector: "UTILITIES" });
    const rows = await prisma.userInstrumentClassification.findMany({ where: { userId: alice.id }, select: { id: true, instrumentIndex: true, payload: true } });
    const [r1, r2] = [rows.find((r) => r.id === first.id)!, rows.find((r) => r.id === second.id)!];
    await prisma.userInstrumentClassification.update({ where: { id: r1.id }, data: { instrumentIndex: "AAAAAAAAAAAAAAAAAAAAAA" } });
    await expectIntegrity(listClassifications(prisma, alice.vault), "instrumentIndex");
    await prisma.userInstrumentClassification.update({ where: { id: r1.id }, data: { instrumentIndex: r1.instrumentIndex, payload: r2.payload } });
    await expectCrypto(getClassification(prisma, alice.vault, one.id));
  });
});

describe("transfer decisions", () => {
  const end = (accountId: string, dedupKey: string, amount: string) => ({ accountId, dedupKey, tradeDate: new Date("2024-01-04T12:00:00.000Z"), currency: "GBP", amount: D(amount) });
  const pair = { out: end("acct-integrity-a", "integrity-out", "-75"), in: end("acct-integrity-b", "integrity-in", "75") };

  it("another user can neither list nor open a decision, and the same rows give unrelated indexes", async () => {
    const [link] = await insertTransferLinks(prisma, alice.vault, [pair]);
    await insertTransferLinks(prisma, bob.vault, [pair]);
    await insertTransferDismissals(prisma, alice.vault, [pair]);
    await insertTransferDismissals(prisma, bob.vault, [pair]);
    expect((await listTransferDecisions(prisma, bob.vault)).map((d) => d.id)).not.toContain(link);
    expect(await deleteTransferDecisions(prisma, bob.vault, "LINK", [link])).toBe(0);
    const rows = await prisma.transferDecision.findMany({ where: { userId: { in: [alice.id, bob.id] } }, select: { userId: true, kind: true, outEndIndex: true, inEndIndex: true, pairIndex: true } });
    const of = (userId: string, kind: string) => rows.find((r) => r.userId === userId && r.kind === kind)!;
    for (const field of ["outEndIndex", "inEndIndex"] as const) expect(of(alice.id, "LINK")[field]).not.toBe(of(bob.id, "LINK")[field]);
    expect(of(alice.id, "DISMISSAL").pairIndex).not.toBe(of(bob.id, "DISMISSAL").pairIndex);
    const stored = await prisma.transferDecision.findUniqueOrThrow({ where: { id: link }, select: { payload: true } });
    expect(() => openColumn(bob.vault, TRANSFER_DECISION_PAYLOAD, { table: "TransferDecision", column: "payload", rowId: link }, stored.payload)).toThrow(VaultCryptoError);
  });

  it("a payload moved to another decision fails to open, and a changed or swapped index is detected", async () => {
    const [first, second] = await insertTransferLinks(prisma, alice.vault, [pair, { out: end("acct-integrity-a", "integrity-out-2", "-80"), in: end("acct-integrity-b", "integrity-in-2", "80") }]);
    const [dismissal] = await insertTransferDismissals(prisma, alice.vault, [pair]);
    const rows = await prisma.transferDecision.findMany({ where: { userId: alice.id }, select: { id: true, outEndIndex: true, inEndIndex: true, pairIndex: true, payload: true } });
    const row = (id: string) => rows.find((r) => r.id === id)!;
    await prisma.transferDecision.update({ where: { id: first }, data: { payload: row(second).payload } });
    await expectCrypto(listTransferDecisions(prisma, alice.vault));
    await prisma.transferDecision.update({ where: { id: first }, data: { payload: row(first).payload, outEndIndex: row(first).inEndIndex, inEndIndex: row(first).outEndIndex } });
    await expectIntegrity(listTransferDecisions(prisma, alice.vault), "outEndIndex");
    await prisma.transferDecision.update({ where: { id: first }, data: { outEndIndex: row(first).outEndIndex, inEndIndex: "AAAAAAAAAAAAAAAAAAAAAA" } });
    await expectIntegrity(listTransferDecisions(prisma, alice.vault), "inEndIndex");
    await prisma.transferDecision.update({ where: { id: first }, data: { inEndIndex: row(first).inEndIndex } });
    await prisma.transferDecision.update({ where: { id: dismissal }, data: { pairIndex: "AAAAAAAAAAAAAAAAAAAAAA" } });
    await expectIntegrity(listTransferDecisions(prisma, alice.vault), "pairIndex");
  });

  it("the database refuses a row as an end of two links, a repeated dismissal, and a decision whose indexes do not fit its kind", async () => {
    await insertTransferLinks(prisma, alice.vault, [pair]);
    await expect(insertTransferLinks(prisma, alice.vault, [{ out: pair.out, in: end("acct-integrity-c", "integrity-other", "75") }])).rejects.toBeInstanceOf(TransferRowTakenError);
    await expect(insertTransferLinks(prisma, alice.vault, [{ out: end("acct-integrity-c", "integrity-other", "-75"), in: pair.in }])).rejects.toBeInstanceOf(TransferRowTakenError);
    expect(await insertTransferDismissals(prisma, alice.vault, [pair])).toHaveLength(1);
    expect(await insertTransferDismissals(prisma, alice.vault, [pair])).toHaveLength(0);
    const [link] = await listTransferDecisions(prisma, alice.vault, "LINK");
    await expect(prisma.transferDecision.update({ where: { id: link.id }, data: { pairIndex: "AAAAAAAAAAAAAAAAAAAAAA" } })).rejects.toThrow();
    await expect(prisma.transferDecision.update({ where: { id: link.id }, data: { kind: "DISMISSAL" } })).rejects.toThrow();
  });
});

describe("valuation snapshots", () => {
  async function built(user: User, durableKey: string) {
    await importFor(user, durableKey);
    const result = await rebuildValuation(prisma, user.vault, { force: true, now: new Date("2024-01-10T12:00:00.000Z") });
    expect(result.status).toBe("BUILT");
    return result.runId!;
  }

  it("another user cannot open a snapshot, and the same ledger gives unrelated fingerprints", async () => {
    const aliceBuild = await built(alice, "same-key");
    await built(bob, "same-key");
    const stored = await prisma.valuationSnapshot.findUniqueOrThrow({ where: { userId: alice.id }, select: { meta: true } });
    expect(() => openColumn(bob.vault, SNAPSHOT_META_PAYLOAD, { table: "ValuationSnapshot", column: "meta", rowId: aliceBuild }, stored.meta!)).toThrow(VaultCryptoError);
    const [a, b] = await Promise.all([alice, bob].map((user) => prisma.valuationSnapshot.findUniqueOrThrow({ where: { userId: user.id }, select: { inputsHash: true } })));
    expect(a.inputsHash).not.toBe(b.inputsHash);
    expect(a.inputsHash).not.toMatch(/^[0-9a-f]{64}$/);
  });

  it("a blob or date range moved to another build, column, or user fails to open", async () => {
    const first = await built(alice, "alice-isa");
    const firstRow = await prisma.valuationSnapshot.findUniqueOrThrow({ where: { userId: alice.id } });
    const second = await built(alice, "alice-isa");
    expect(second).not.toBe(first);
    // The previous build's sealed columns presented as the current build's.
    await prisma.valuationSnapshot.update({ where: { userId: alice.id }, data: { positionDays: firstRow.positionDays } });
    await expectCrypto(readSnapshotBlobs(prisma, alice.vault, second));
    const view = await openSnapshot(prisma, alice.vault, second);
    expect(() => view.positions()).toThrow(VaultCryptoError);
    await prisma.valuationSnapshot.update({ where: { userId: alice.id }, data: { positionDays: firstRow.accountDays } });
    await expectCrypto(readSnapshotBlobs(prisma, alice.vault, second));
    await prisma.valuationSnapshot.update({ where: { userId: alice.id }, data: { meta: firstRow.meta } });
    await expectCrypto(readSnapshotState(prisma, alice.vault));
    // Another user's whole row content under their own user id.
    await built(bob, "bob-isa");
    const bobRow = await prisma.valuationSnapshot.findUniqueOrThrow({ where: { userId: bob.id } });
    await prisma.valuationSnapshot.update({ where: { userId: alice.id }, data: { buildId: bobRow.buildId, meta: bobRow.meta, summary: bobRow.summary, accountDays: bobRow.accountDays, positionDays: bobRow.positionDays } });
    await expectCrypto(readSnapshotState(prisma, alice.vault));
  });

  // Review finding 10: an older build's sealed columns restored under the current plaintext
  // fingerprint would show old figures with no stale marker.
  it("an older build restored under the current fingerprint is detected through the sealed copy", async () => {
    await built(alice, "alice-isa");
    const older = await prisma.valuationSnapshot.findUniqueOrThrow({ where: { userId: alice.id } });
    await seedAccount(prisma, alice.vault, { institutionSlug: "integrity-broker", name: "Alice GIA", durableKey: "integrity-broker:alice-gia" });
    const result = await rebuildValuation(prisma, alice.vault, { now: new Date("2024-01-10T12:00:00.000Z") });
    expect(result.status).toBe("BUILT");
    const current = await prisma.valuationSnapshot.findUniqueOrThrow({ where: { userId: alice.id } });
    expect(current.inputsHash).not.toBe(older.inputsHash);
    await prisma.valuationSnapshot.update({
      where: { userId: alice.id },
      data: { buildId: older.buildId, meta: older.meta, summary: older.summary, accountDays: older.accountDays, positionDays: older.positionDays, builtAt: older.builtAt }
    });
    await expect(readSnapshotState(prisma, alice.vault)).rejects.toMatchObject({ field: "inputsHash" });
  });

  it("a changed engine version is detected through the sealed copy", async () => {
    await built(alice, "alice-isa");
    await prisma.valuationSnapshot.update({ where: { userId: alice.id }, data: { engineVersion: 999 } });
    await expect(readSnapshotState(prisma, alice.vault)).rejects.toMatchObject({ field: "engineVersion" });
  });
});
