/**
 * The Transactions page's filter labels and event lookup, against Postgres through the vault
 * (moved from the unit test, which mocked plaintext Prisma rows): an instrument is named only
 * when the user has a transaction in it, an account only when the user owns it, and an event
 * id is read under the signed-in user only. Synthetic data.
 */
import { AccountType, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import { instrumentToken } from "@/lib/ledger/instrument-token";
import { loadTransactionsView, parseTransactionFilter, resolveTransactionFilter, TRANSACTIONS_PAGE_LIMIT, transactionsHref } from "@/lib/ledger/transaction-filter";
import type { VaultContext } from "@/lib/vault/context";
import { seedAccount, seedTransactions } from "./helpers/ledger-seed";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
if (!isTestDatabase(new URL(testDatabaseUrl).pathname.replace(/^\//, ""))) throw new Error("Refusing to run against a non-test database");

const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });
const EMAILS = ["tx-filter-owner@example.test", "tx-filter-other@example.test"];
let owner: VaultContext;
let other: VaultContext;
let accountId: string;
let instrumentId: string;
let ids: string[];

beforeAll(async () => {
  await prisma.user.deleteMany({ where: { email: { in: EMAILS } } });
  [owner, other] = (await Promise.all(EMAILS.map((email) => createVaultUser(prisma, { email })))).map((created) => created.vault);
  const broker = await prisma.institution.upsert({ where: { slug: "tx-filter-broker" }, update: {}, create: { slug: "tx-filter-broker", name: "Filter Broker" } });
  accountId = (await seedAccount(prisma, owner, { institutionSlug: broker.slug, name: "Example ISA", accountType: AccountType.ISA, currency: "GBP", durableKey: "tx-filter:isa" })).id;
  instrumentId = (await prisma.instrument.create({ data: { name: "Example Corp", symbol: "EXC", currency: "GBP" } })).id;
  ids = await seedTransactions(
    prisma,
    owner,
    Array.from({ length: TRANSACTIONS_PAGE_LIMIT + 1 }, (_, i) => ({
      accountId,
      instrumentId,
      type: "DIVIDEND" as const,
      tradeDate: new Date(Date.UTC(2019, 0, 2 + i, 12)),
      currency: "GBP",
      amount: "1",
      dedupKey: `tx-filter-${i}`
    }))
  );
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: { in: EMAILS } } });
  await prisma.instrument.deleteMany({ where: { id: instrumentId } });
  await prisma.institution.deleteMany({ where: { slug: "tx-filter-broker" } });
  await prisma.$disconnect();
});

describe("transaction filter through the vault", () => {
  it("names the instrument (by the user's token) and account only from the user's own data", async () => {
    const token = instrumentToken(owner, instrumentId);
    const own = await resolveTransactionFilter(prisma, owner, { instrumentToken: token, accountId });
    expect(own).toEqual({ active: true, instrument: { token, label: "Example Corp (EXC)" }, account: { id: accountId, label: "Example ISA" } });
    // The owner's token, presented by another user, names nothing of theirs (and so does their own token).
    for (const presented of [token, instrumentToken(other, instrumentId)]) {
      const foreign = await resolveTransactionFilter(prisma, other, { instrumentToken: presented, accountId });
      expect(foreign.instrument?.label).toBe("An instrument you have no transactions in");
      expect(foreign.account?.label).not.toContain("Example");
    }
    expect(await resolveTransactionFilter(prisma, owner, { instrumentToken: null, accountId: null })).toEqual({ active: false, instrument: null, account: null });
  });

  // Review finding 12: the query names the instrument by token; a catalogue id is not accepted.
  it("reads the instrument token from ?instrument= and ignores a catalogue id or a malformed value", () => {
    const token = instrumentToken(owner, instrumentId);
    expect(parseTransactionFilter({ instrument: token, accountId })).toEqual({ instrumentToken: token, accountId });
    expect(parseTransactionFilter({ instrumentId, instrument: instrumentId })).toEqual({ instrumentToken: null, accountId: null });
    expect(transactionsHref(token, accountId)).toBe(`/transactions?instrument=${token}&accountId=${accountId}`);
    expect(transactionsHref(token, accountId)).not.toContain(instrumentId);
  });

  it("filters the register by token, and a foreign token lists nothing", async () => {
    const own = await loadTransactionsView(prisma, owner, { instrumentToken: instrumentToken(owner, instrumentId), accountId: null });
    expect(own.transactions).toHaveLength(TRANSACTIONS_PAGE_LIMIT);
    const foreign = await loadTransactionsView(prisma, owner, { instrumentToken: instrumentToken(other, instrumentId), accountId: null });
    expect(foreign.transactions).toEqual([]);
  });

  it("finds a selected event older than the newest rows listed, under the signed-in user only", async () => {
    const oldest = ids[0];
    const view = await loadTransactionsView(prisma, owner, { instrumentToken: null, accountId: null }, oldest);
    expect(view.transactions).toHaveLength(TRANSACTIONS_PAGE_LIMIT);
    expect(view.event?.id).toBe(oldest);
    expect(view.eventListed).toBe(false);
    expect(view.eventMissing).toBe(false);
    const foreign = await loadTransactionsView(prisma, other, { instrumentToken: null, accountId: null }, oldest);
    expect(foreign.event).toBeNull();
    expect(foreign.eventMissing).toBe(true);
    const listed = await loadTransactionsView(prisma, owner, { instrumentToken: null, accountId: null }, ids[ids.length - 4]);
    expect(listed.eventListed).toBe(true);
  });
});
