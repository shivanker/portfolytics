/**
 * The Transactions page's `event` link (UX review item 10) against Postgres: an event older
 * than the newest 500 rows is still found, and only for its owner. Synthetic data.
 */
import { AccountType, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import { addDays } from "@/lib/analytics/dates";
import { instrumentToken } from "@/lib/ledger/instrument-token";
import { loadTransactionsView, TRANSACTIONS_PAGE_LIMIT, transactionsHref, withLedgerEvent } from "@/lib/ledger/transaction-filter";
import { insertTransactions } from "./helpers/analytics-seed";
import type { VaultContext } from "@/lib/vault/context";
import { seedAccount } from "./helpers/ledger-seed";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
const databaseName = new URL(testDatabaseUrl).pathname.replace(/^\//, "");
if (!isTestDatabase(databaseName)) throw new Error(`Refusing to run integration tests against database '${databaseName}'`);

const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });
let owner: string;
let stranger: string;
let ownerVault: VaultContext;
let strangerVault: VaultContext;
let accountId: string;
let instrumentId: string;

beforeAll(async () => {
  await prisma.user.deleteMany({ where: { email: { in: ["tx-event-owner@example.test", "tx-event-stranger@example.test"] } } });
  const [a, b] = await Promise.all(
    ["tx-event-owner@example.test", "tx-event-stranger@example.test"].map((email) => createVaultUser(prisma, { email }))
  );
  owner = a.user.id;
  stranger = b.user.id;
  ownerVault = a.vault;
  strangerVault = b.vault;
  const broker = await prisma.institution.upsert({ where: { slug: "tx-event-broker" }, update: {}, create: { slug: "tx-event-broker", name: "Event Broker" } });
  const account = await seedAccount(prisma, ownerVault, { institutionSlug: broker.slug, name: "Event ISA", accountType: AccountType.ISA, currency: "GBP", durableKey: `${owner}:event` });
  accountId = account.id;
  const instrument = await prisma.instrument.create({ data: { name: "Event Holdings plc", symbol: "EVT.L", currency: "GBP" } });
  instrumentId = instrument.id;
  // 520 dividends, one a day from 2024-01-01: the first 20 are older than the newest 500.
  await insertTransactions(
    prisma,
    ownerVault,
    Array.from({ length: TRANSACTIONS_PAGE_LIMIT + 20 }, (_, i) => ({ accountId, type: "DIVIDEND" as const, date: addDays("2024-01-01", i), amount: "1.00", instrumentId }))
  );
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { id: { in: [owner, stranger] } } });
  await prisma.instrument.deleteMany({ where: { id: instrumentId } });
  await prisma.institution.deleteMany({ where: { slug: "tx-event-broker" } });
  await prisma.$disconnect();
});

describe("Transactions event link", () => {
  it("finds the selected event even when it is older than the newest 500 rows listed", async () => {
    const oldest = await prisma.transaction.findFirstOrThrow({ where: { userId: owner }, orderBy: { tradeDate: "asc" } });
    const token = instrumentToken(ownerVault, instrumentId);
    const href = withLedgerEvent(transactionsHref(token, accountId), oldest.id);
    expect(href).toBe(`/transactions?instrument=${token}&accountId=${accountId}&event=${oldest.id}`);
    const view = await loadTransactionsView(prisma, ownerVault, { instrumentToken: token, accountId }, oldest.id);
    expect(view.transactions).toHaveLength(TRANSACTIONS_PAGE_LIMIT);
    expect(view.eventListed).toBe(false);
    expect(view.event).toMatchObject({ id: oldest.id, source: "MANUAL", account: { name: "Event ISA" }, instrument: { symbol: "EVT.L" } });
    expect(view.event?.tradeDate.toISOString().slice(0, 10)).toBe("2024-01-01");
  });

  it("highlights a listed event, and finds nothing for another user", async () => {
    const newest = await prisma.transaction.findFirstOrThrow({ where: { userId: owner }, orderBy: { tradeDate: "desc" } });
    expect((await loadTransactionsView(prisma, ownerVault, { instrumentToken: null, accountId: null }, newest.id)).eventListed).toBe(true);
    const foreign = await loadTransactionsView(prisma, strangerVault, { instrumentToken: null, accountId: null }, newest.id);
    expect(foreign).toMatchObject({ event: null, eventMissing: true, transactions: [] });
  });
});
