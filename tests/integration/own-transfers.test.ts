/**
 * Transfers between the user's own accounts, through the real pipeline: imported ledger rows,
 * the user's decisions (`recordTransferDecisions`), `rebuildValuation`, the stored snapshot, and
 * the page services. Synthetic data only.
 *
 * Valuation date 2024-01-10, pounds only, two GIA accounts at one broker:
 *   "From": 2024-01-02 DEPOSIT 1000; 2024-01-03 WITHDRAWAL 400.
 *   "To":   2024-01-05 DEPOSIT 400 (the same money, two days later).
 * Unlinked, both accounts: deposits 1400, withdrawals 400, and the value dips to 600 on the 3rd.
 * Linked, both accounts: deposits 1000, withdrawals 0, value 1000 throughout.
 * Either account alone is the same linked or not.
 */
import { AccountType, PrismaClient, RawPayloadKind, TransactionSource, TransactionType, TransferDecisionKind } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isTestDatabase } from "./helpers/test-database";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
const databaseName = new URL(testDatabaseUrl).pathname.replace(/^\//, "");
if (!isTestDatabase(databaseName)) throw new Error(`Refusing to run integration tests against database '${databaseName}'`);

vi.mock("@/lib/prisma", async () => {
  const { PrismaClient: Client } = await import("@prisma/client");
  return { prisma: new Client({ datasourceUrl: process.env.TEST_DATABASE_URL }) };
});

import { getDiversification, getHoldings, getOverview, getPerformance, getTrustSummary } from "@/lib/analytics/services";
import { resetAnalyticsDeps, setAnalyticsDeps } from "@/lib/analytics/services/deps";
import { streamUserExport } from "@/lib/export/user-export";
import { parseTransactionsCsv } from "@/lib/import/csv";
import { commitImportBatch, createImportPreview, rollbackImportBatch } from "@/lib/ledger/ingestion";
import { cashRowsOf, linkPreferredTransfers, MAX_TRANSFER_DECISIONS_PER_REQUEST, recordTransferDecisions } from "@/lib/ledger/transfer-links";
import { loadTransferSection, TRANSFER_SECTION_MAX_ROWS } from "@/lib/ledger/transfer-section";
import { loadTransferDecisions } from "@/lib/ledger/loader";
import { loadTransactions } from "@/lib/ledger/loader";
import { storeRawPayload } from "@/lib/raw-payloads";
import { computeValuationInputsHash } from "@/lib/valuation/fingerprint";
import { getValuationState, rebuildValuation } from "@/lib/valuation/persist";
import { decodeSummary } from "@/lib/valuation/snapshot";
import { readSnapshotBlobs, readSnapshotState, readStoredTransferSummary, transfersToReviewAfter } from "@/lib/valuation/snapshot-store";
import type { VaultContext } from "@/lib/vault/context";
import { deleteAccountIfEmpty, listAccounts } from "@/lib/vault/repos/accounts";
import { getTransferLink, insertTransferDismissals, insertTransferLinks, listTransferDecisions } from "@/lib/vault/repos/transfer-decisions";
import { resetReferenceData } from "./helpers/reference-data";
import { seedAccount, seedTransaction } from "./helpers/ledger-seed";
import { createVaultUser } from "./helpers/vault-user";

const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });
const NOW = new Date("2024-01-10T12:00:00.000Z");
const BROKER = "transfer-broker";
const HEADER = "Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),Total,Currency (Total),ID";

const row = (action: string, date: string, total: string, id: string) => `${action},${date}T12:00:00Z,,,,,,GBP,${total},GBP,${id}`;
const FROM_CSV = [HEADER, row("Deposit", "2024-01-02", "1000", "tr-paid-in"), row("Withdrawal", "2024-01-03", "400", "tr-sent")].join("\n");
const TO_CSV = [HEADER, row("Deposit", "2024-01-05", "400", "tr-arrived")].join("\n");

async function resetDatabase() {
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
  await prisma.institution.deleteMany();
  await resetReferenceData(prisma);
}

let files = 0;
async function importCsv(vault: VaultContext, account: { name: string; key: string; type?: AccountType }, csv: string) {
  files += 1;
  const filename = `transfers-${files}.csv`;
  const raw = await storeRawPayload({ prisma, vault, kind: RawPayloadKind.CSV_TEXT, provider: BROKER, sourceRef: filename, content: csv, metadata: { filename } });
  const transactions = parseTransactionsCsv(csv, { institutionSlug: BROKER, accountName: account.name, accountType: account.type ?? AccountType.GIA, accountCurrency: "GBP", durableAccountKey: account.key });
  const preview = await createImportPreview({ prisma, vault, filename, rawPayloadId: raw.id, provider: BROKER, source: TransactionSource.CSV, transactions });
  return commitImportBatch(prisma, vault, preview.id);
}

type Seeded = { vault: VaultContext; from: string; to: string; toBatch: string };

async function seed(email = "transfers-a@example.test", toCsv = TO_CSV): Promise<Seeded> {
  const { vault } = await createVaultUser(prisma, { email });
  await prisma.institution.upsert({ where: { slug: BROKER }, create: { slug: BROKER, name: "Transfer Broker" }, update: {} });
  await importCsv(vault, { name: "From", key: `${email}:from` }, FROM_CSV);
  const toBatch = await importCsv(vault, { name: "To", key: `${email}:to` }, toCsv);
  const accounts = await listAccounts(prisma, vault);
  const id = (name: string) => accounts.find((a) => a.name === name)!.id;
  return { vault, from: id("From"), to: id("To"), toBatch: toBatch.id };
}

const rebuild = (vault: VaultContext) => rebuildValuation(prisma, vault, { now: NOW });

async function section(vault: VaultContext, opts: { linkLimit?: number; suggestionLimit?: number } = {}) {
  return loadTransferSection(prisma, vault, await loadTransactions(prisma, vault), await listAccounts(prisma, vault), opts);
}

async function cashRows(vault: VaultContext) {
  const accounts = await listAccounts(prisma, vault);
  return cashRowsOf(await loadTransactions(prisma, vault), "Europe/London", new Map(accounts.map((a) => [a.id, a])));
}

/** Approves the section's preferred suggestions, as the page's "Approve selected" does. */
async function approveSuggested(vault: VaultContext) {
  const { suggestions } = await section(vault);
  const approve = suggestions.filter((s) => s.preferred).map((s) => ({ outTransactionId: s.outTransactionId, inTransactionId: s.inTransactionId }));
  return recordTransferDecisions(prisma, vault, { approve, dismiss: [], unlink: [] });
}

async function storedTransfers(vault: VaultContext) {
  const { snapshot } = await readSnapshotState(prisma, vault);
  const blobs = await readSnapshotBlobs(prisma, vault, snapshot!.id);
  return decodeSummary(blobs!.summary);
}

const flows = (o: Awaited<ReturnType<typeof getOverview>>) => o.growth.flows.map((f) => [f.date, f.kind, f.amountBase]);

beforeAll(async () => {
  await prisma.$connect();
  const [database] = await prisma.$queryRaw<Array<{ name: string }>>`SELECT current_database() AS name`;
  if (!isTestDatabase(database?.name)) throw new Error(`Refusing to run integration tests against database '${database?.name}'`);
  setAnalyticsDeps({
    prisma,
    now: () => NOW,
    // The build is made for NOW, not for the real clock, so treat a stored build as current.
    getValuationState: async (db, vault) => {
      const { snapshot } = await readSnapshotState(db, vault);
      return { snapshot, currentHash: snapshot?.inputsHash ?? "", isCurrent: snapshot !== null, running: false, lastFailedAt: null };
    },
    loadBaseCurrencySeries: async () => []
  });
});

beforeEach(resetDatabase);

afterAll(async () => {
  resetAnalyticsDeps();
  await resetDatabase();
  await prisma.$disconnect();
});

describe.sequential("transfers between the user's own accounts, against Postgres", () => {
  it("suggests the pair at the build, and a link changes the fingerprint and stores the legs without changing any account's days", async () => {
    const s = await seed();
    const first = await rebuild(s.vault);
    expect(first.status).toBe("BUILT");
    expect(await readStoredTransferSummary(prisma, s.vault)).toMatchObject({ recorded: 0, applied: 0, notApplied: [], toReview: 1 });
    const before = await storedTransfers(s.vault);
    expect(before.transfers).toEqual([]);
    const listed = await section(s.vault);
    expect(listed.suggestions.map((x) => [x.out.account, x.out.date, x.in.account, x.in.date, x.amount, x.currency, x.daysApart])).toEqual([["From", "2024-01-03", "To", "2024-01-05", "400.00", "GBP", 2]]);
    expect((await getTrustSummary(s.vault)).transfers).toEqual({ toReview: 1, notApplied: 0 });
    const hashBefore = await computeValuationInputsHash(prisma, s.vault.userId, "2024-01-10");
    const daysBefore = (await readSnapshotBlobs(prisma, s.vault, first.runId!))!.accountDays;

    expect(await approveSuggested(s.vault)).toEqual({ linked: 1, dismissed: 0, unlinked: 0, undismissed: 0 });
    expect(await computeValuationInputsHash(prisma, s.vault.userId, "2024-01-10")).not.toBe(hashBefore);
    const second = await rebuild(s.vault);
    expect(second.status).toBe("BUILT");
    expect((await rebuild(s.vault)).status).toBe("SKIPPED_UNCHANGED");
    const after = await storedTransfers(s.vault);
    const [link] = await listTransferDecisions(prisma, s.vault, TransferDecisionKind.LINK);
    expect(after.transfers.map((t) => [t.linkId, t.outAccountId, t.outDate, t.outValue.toFixed(2), t.inAccountId, t.inDate, t.inValue.toFixed(2)])).toEqual([
      [link.id, s.from, "2024-01-03", "400.00", s.to, "2024-01-05", "400.00"]
    ]);
    expect(after.stats.transferLinks).toEqual({ recorded: 1, applied: 1 });
    expect(after.transferSummary).toMatchObject({ recorded: 1, applied: 1, notApplied: [], toReview: 0, suggestions: [] });
    // The accounts' own days are exactly as before.
    expect((await readSnapshotBlobs(prisma, s.vault, second.runId!))!.accountDays.equals(daysBefore)).toBe(true);
    expect((await getTrustSummary(s.vault)).transfers).toBeUndefined();

    // Unlinking restores the fingerprint.
    expect(await recordTransferDecisions(prisma, s.vault, { approve: [], dismiss: [], unlink: [link.id] })).toEqual({ linked: 0, dismissed: 0, unlinked: 1, undismissed: 0 });
    expect(await computeValuationInputsHash(prisma, s.vault.userId, "2024-01-10")).toBe(hashBefore);
  });

  it("the pages drop the pair when both accounts are in scope and keep it for either alone", async () => {
    const s = await seed();
    await rebuild(s.vault);
    const unlinked = await getOverview(s.vault, {});
    expect(unlinked.headline).toMatchObject({ value: "1000.00", grossDeposits: "1400.00", grossWithdrawals: "400.00", netInvested: "1000.00" });
    expect(unlinked.headline.ownTransfers).toBeUndefined();
    expect(flows(unlinked)).toEqual([
      ["2024-01-02", "DEPOSIT", "1000.00"],
      ["2024-01-03", "WITHDRAWAL", "400.00"],
      ["2024-01-05", "DEPOSIT", "400.00"]
    ]);
    expect(unlinked.growth.points.find((p) => p.date === "2024-01-04")?.value).toBe(600);

    await approveSuggested(s.vault);
    await rebuild(s.vault);
    const both = await getOverview(s.vault, {});
    expect(both.headline).toMatchObject({
      value: "1000.00",
      grossDeposits: "1000.00",
      grossWithdrawals: "0.00",
      netFlows: "1000.00",
      netInvested: "1000.00",
      lifetimeDeposits: "1000.00",
      lifetimeWithdrawals: "0.00",
      periodGain: "0.00",
      ownTransfers: "400.00",
      lifetimeOwnTransfers: "400.00"
    });
    expect(flows(both)).toEqual([["2024-01-02", "DEPOSIT", "1000.00"]]);
    // The money is still the user's while it travels.
    expect(both.growth.points.filter((p) => p.date >= "2024-01-02").map((p) => p.value)).toEqual(Array(9).fill(1000));
    expect(both.headline.twr.value).toBeCloseTo(0, 12);

    const performance = await getPerformance(s.vault, {});
    expect(performance.contributions.ownTransfers).toBe("400.00");

    const from = await getOverview(s.vault, { accounts: { accountIds: [s.from] } });
    expect(from.headline).toMatchObject({ value: "600.00", grossDeposits: "1000.00", grossWithdrawals: "400.00" });
    expect(from.headline.ownTransfers).toBeUndefined();
    const to = await getOverview(s.vault, { accounts: { accountIds: [s.to] } });
    expect(to.headline).toMatchObject({ value: "400.00", grossDeposits: "400.00", grossWithdrawals: "0.00" });
    expect(flows(to)).toEqual([["2024-01-05", "DEPOSIT", "400.00"]]);

    // Unlinking restores the figures.
    const [link] = await listTransferDecisions(prisma, s.vault, TransferDecisionKind.LINK);
    await recordTransferDecisions(prisma, s.vault, { approve: [], dismiss: [], unlink: [link.id] });
    await rebuild(s.vault);
    expect((await getOverview(s.vault, {})).headline).toMatchObject({ grossDeposits: "1400.00", grossWithdrawals: "400.00" });
  });

  it("a group scope that holds both accounts drops the pair; one that holds neither or one is unchanged", async () => {
    const s = await seed();
    await importCsv(s.vault, { name: "Other", key: "transfers-a@example.test:other", type: AccountType.ISA }, [HEADER, row("Deposit", "2024-01-04", "50", "tr-other")].join("\n"));
    await approveSuggested(s.vault);
    await rebuild(s.vault);
    const gia = await getOverview(s.vault, { accounts: { wrapper: AccountType.GIA } });
    expect(gia.headline).toMatchObject({ grossDeposits: "1000.00", grossWithdrawals: "0.00", ownTransfers: "400.00" });
    const isa = await getOverview(s.vault, { accounts: { wrapper: AccountType.ISA } });
    expect(isa.headline).toMatchObject({ grossDeposits: "50.00", grossWithdrawals: "0.00" });
    expect(isa.headline.ownTransfers).toBeUndefined();
    const all = await getOverview(s.vault, {});
    expect(all.headline).toMatchObject({ grossDeposits: "1050.00", grossWithdrawals: "0.00", ownTransfers: "400.00" });
    const fromAndOther = await getOverview(s.vault, { accounts: { accountIds: [s.from, (await listAccounts(prisma, s.vault)).find((a) => a.name === "Other")!.id] } });
    expect(fromAndOther.headline).toMatchObject({ grossDeposits: "1050.00", grossWithdrawals: "400.00" });
    expect(fromAndOther.headline.ownTransfers).toBeUndefined();
  });

  it("when the broker dates the arrival first, the money is not counted twice on the days between", async () => {
    // The arrival is dated the 3rd and the withdrawal the 5th: not suggested, but the user may link it.
    const { vault } = await createVaultUser(prisma, { email: "transfers-early@example.test" });
    await prisma.institution.upsert({ where: { slug: BROKER }, create: { slug: BROKER, name: "Transfer Broker" }, update: {} });
    await importCsv(vault, { name: "From", key: "early:from" }, [HEADER, row("Deposit", "2024-01-02", "1000", "te-paid-in"), row("Withdrawal", "2024-01-05", "400", "te-sent")].join("\n"));
    await importCsv(vault, { name: "To", key: "early:to" }, [HEADER, row("Deposit", "2024-01-03", "400", "te-arrived")].join("\n"));
    await rebuild(vault);
    expect((await section(vault)).suggestions).toEqual([]);
    const plain = await getOverview(vault, {});
    expect(plain.growth.points.find((p) => p.date === "2024-01-04")?.value).toBe(1400);
    const ledger = await loadTransactions(prisma, vault);
    const sent = ledger.find((t) => t.type === "WITHDRAWAL")!;
    const arrived = ledger.find((t) => t.type === "DEPOSIT" && t.amount.eq(400))!;
    await recordTransferDecisions(prisma, vault, { approve: [{ outTransactionId: sent.id, inTransactionId: arrived.id }], dismiss: [], unlink: [] });
    await rebuild(vault);
    const linked = await getOverview(vault, {});
    expect(linked.growth.points.filter((p) => p.date >= "2024-01-02").map((p) => p.value)).toEqual(Array(9).fill(1000));
    expect(linked.headline).toMatchObject({ grossDeposits: "1000.00", grossWithdrawals: "0.00", ownTransfers: "400.00" });
  });

  it("every combined breakdown holds money in transit once, as its own line, when the period ends while it travels", async () => {
    const sum = (values: string[]) => values.reduce((acc, v) => acc + Number(v), 0);
    const check = async (vault: VaultContext, expected: { value: string; transit: string }) => {
      const q = { period: "CUSTOM" as const, from: "2024-01-02", to: "2024-01-04" };
      const overview = await getOverview(vault, q);
      expect(overview.headline.value).toBe(expected.value);
      // Overview's allocations add up to the headline, the money in transit within cash.
      expect(sum(overview.allocation.map((slice) => slice.value))).toBeCloseTo(Number(expected.value), 2);
      expect(sum(overview.instrumentTypes.map((slice) => slice.value))).toBeCloseTo(Number(expected.value), 2);
      // Diversification's total, and its account breakdown with the money in transit as a line.
      const diversification = await getDiversification(vault, { ...q, dimension: "account" });
      expect(diversification.total).toBe(expected.value);
      expect(diversification.cashValue).toBe(expected.value);
      const accounts = diversification.breakdowns.account;
      expect(sum(accounts.map((slice) => slice.value))).toBeCloseTo(Number(expected.value), 2);
      expect(accounts.find((slice) => slice.bucket === "IN_TRANSIT")).toMatchObject({ label: "Moving between your accounts", value: expected.transit, isCash: true });
      expect(diversification.overTime.points.at(-1)?.total).toBe(expected.value);
      // Holdings: the cash lines add up to the cash headline, with one line for the money in transit.
      const holdings = await getHoldings(vault, q);
      expect(holdings.summary.cashValue).toBe(expected.value);
      expect(sum(holdings.summary.cash.map((c) => c.value ?? "0"))).toBeCloseTo(Number(expected.value), 2);
      expect(holdings.summary.cash.find((c) => c.accountId === "in-transit")).toMatchObject({ accountName: "Moving between your accounts", currency: "GBP", balance: expected.transit, value: expected.transit });
    };

    // Left on the 3rd, lands on the 5th: on the 4th neither account holds the 400.
    const s = await seed();
    await approveSuggested(s.vault);
    await rebuild(s.vault);
    await check(s.vault, { value: "1000.00", transit: "400.00" });

    // Dated as arriving on the 3rd and leaving on the 5th: on the 4th both accounts hold it.
    const { vault } = await createVaultUser(prisma, { email: "transfers-early-breakdowns@example.test" });
    await importCsv(vault, { name: "From", key: "early-b:from" }, [HEADER, row("Deposit", "2024-01-02", "1000", "tb-paid-in"), row("Withdrawal", "2024-01-05", "400", "tb-sent")].join("\n"));
    await importCsv(vault, { name: "To", key: "early-b:to" }, [HEADER, row("Deposit", "2024-01-03", "400", "tb-arrived")].join("\n"));
    const ledger = await loadTransactions(prisma, vault);
    await recordTransferDecisions(prisma, vault, {
      approve: [{ outTransactionId: ledger.find((t) => t.type === "WITHDRAWAL")!.id, inTransactionId: ledger.find((t) => t.type === "DEPOSIT" && t.amount.eq(400))!.id }],
      dismiss: [],
      unlink: []
    });
    await rebuild(vault);
    await check(vault, { value: "1000.00", transit: "-400.00" });
  });

  it("a link survives a rollback and re-import of its row, and is ignored, with the reason, while the row is gone", async () => {
    const s = await seed();
    await approveSuggested(s.vault);
    await rebuild(s.vault);
    expect((await storedTransfers(s.vault)).transfers).toHaveLength(1);

    await rollbackImportBatch(prisma, s.vault, s.toBatch);
    await rebuild(s.vault);
    const gone = await storedTransfers(s.vault);
    expect(gone.transfers).toEqual([]);
    expect(gone.stats.transferLinks).toEqual({ recorded: 1, applied: 0 });
    expect(gone.transferSummary?.notApplied.map((n) => n.problem)).toEqual(["IN_ROW_MISSING"]);
    const listed = await section(s.vault);
    expect(listed.links.map((l) => [l.in.account, l.in.date, l.amount, l.problem])).toEqual([["To", "2024-01-05", "400.00", expect.stringMatching(/no longer in the ledger/i)]]);
    expect((await getTrustSummary(s.vault)).transfers).toEqual({ toReview: 0, notApplied: 1 });

    // The same row comes back in another file, with a new row id and the same dedupe key.
    await importCsv(s.vault, { name: "To", key: "transfers-a@example.test:to" }, `${TO_CSV}\n`);
    await rebuild(s.vault);
    expect((await storedTransfers(s.vault)).transfers).toHaveLength(1);
    expect((await section(s.vault)).links.map((l) => l.problem)).toEqual([null]);
  });

  it("a link is ignored once its row's amount changes, and the pair counts as money out and in again", async () => {
    const s = await seed();
    await approveSuggested(s.vault);
    await rebuild(s.vault);
    await rollbackImportBatch(prisma, s.vault, s.toBatch);
    // Re-imported corrected to 450 under the same broker id, so the same dedupe key.
    await importCsv(s.vault, { name: "To", key: "transfers-a@example.test:to" }, [HEADER, row("Deposit", "2024-01-05", "450", "tr-arrived")].join("\n"));
    await rebuild(s.vault);
    const stored = await storedTransfers(s.vault);
    expect(stored.transfers).toEqual([]);
    expect(stored.transferSummary?.notApplied.map((n) => n.problem)).toEqual(["AMOUNTS_DIFFER"]);
    expect((await section(s.vault)).links[0].problem).toMatch(/amounts no longer match/);
    const both = await getOverview(s.vault, {});
    expect(both.headline).toMatchObject({ grossDeposits: "1450.00", grossWithdrawals: "400.00" });
    expect(both.headline.ownTransfers).toBeUndefined();
  });

  it("a linked arrival beside a deposit from outside on one day leaves one marker for the outside money", async () => {
    const s = await seed();
    await importCsv(s.vault, { name: "To", key: "transfers-a@example.test:to" }, [HEADER, row("Deposit", "2024-01-05", "90", "tr-outside")].join("\n"));
    await approveSuggested(s.vault);
    await rebuild(s.vault);
    const both = await getOverview(s.vault, {});
    expect(both.growth.flows.map((f) => [f.date, f.kind, f.amountBase, f.count])).toEqual([
      ["2024-01-02", "DEPOSIT", "1000.00", 1],
      ["2024-01-05", "DEPOSIT", "90.00", 1]
    ]);
    expect(both.headline).toMatchObject({ grossDeposits: "1090.00", grossWithdrawals: "0.00", ownTransfers: "400.00" });
    // A period that starts while the money travels: the arrival is not a deposit, and is named.
    const late = await getOverview(s.vault, { period: "CUSTOM", from: "2024-01-04", to: "2024-01-10" });
    expect(late.headline).toMatchObject({ opening: "1000.00", grossDeposits: "90.00", grossWithdrawals: "0.00", ownTransfers: "400.00", value: "1090.00" });
  });

  it("lists every candidate when amounts repeat; approving one removes the others, and a dismissed pair is not suggested again", async () => {
    // A second deposit of 400 into a third account the next day: two candidates for one withdrawal.
    const s = await seed();
    await importCsv(s.vault, { name: "Third", key: "transfers-a@example.test:third" }, [HEADER, row("Deposit", "2024-01-06", "400", "tr-third")].join("\n"));
    await rebuild(s.vault);
    const both = await section(s.vault);
    expect(both.suggestions.map((x) => [x.in.account, x.preferred, x.alternatives])).toEqual([
      ["To", true, 1],
      ["Third", false, 1]
    ]);
    expect(both.toReview).toBe(1);
    expect((await readStoredTransferSummary(prisma, s.vault))?.toReview).toBe(1);

    // "Not a transfer" on the preferred pair: the other is now the one to review.
    const [toPair, thirdPair] = both.suggestions.map((x) => ({ outTransactionId: x.outTransactionId, inTransactionId: x.inTransactionId }));
    await recordTransferDecisions(prisma, s.vault, { approve: [], dismiss: [toPair], unlink: [] });
    await rebuild(s.vault);
    expect((await section(s.vault)).suggestions.map((x) => [x.in.account, x.preferred])).toEqual([["Third", true]]);
    // Dismissing again is a no-op; dismissing does not stop the rows being linked elsewhere.
    expect(await recordTransferDecisions(prisma, s.vault, { approve: [], dismiss: [toPair], unlink: [] })).toEqual({ linked: 0, dismissed: 0, unlinked: 0, undismissed: 0 });
    await recordTransferDecisions(prisma, s.vault, { approve: [thirdPair], dismiss: [], unlink: [] });
    await rebuild(s.vault);
    const after = await section(s.vault);
    expect(after.suggestions).toEqual([]);
    expect(after.links.map((l) => [l.in.account, l.problem])).toEqual([["Third", null]]);
    expect(after.dismissed).toBe(1);
    // The dismissed pair can even be linked: the user's later decision stands.
    const [link] = await listTransferDecisions(prisma, s.vault, TransferDecisionKind.LINK);
    await recordTransferDecisions(prisma, s.vault, { approve: [toPair], dismiss: [], unlink: [link.id] });
    expect((await section(s.vault)).links.map((l) => l.in.account)).toEqual(["To"]);
  });

  it("refuses a row already linked, a pair that is not one movement, and another user's rows", async () => {
    const s = await seed();
    await importCsv(s.vault, { name: "Third", key: "transfers-a@example.test:third" }, [HEADER, row("Deposit", "2024-01-06", "400", "tr-third")].join("\n"));
    const ledger = await loadTransactions(prisma, s.vault);
    const id = (dedupHint: (t: (typeof ledger)[number]) => boolean) => ledger.find(dedupHint)!.id;
    const sent = id((t) => t.type === "WITHDRAWAL");
    const arrived = id((t) => t.accountId === s.to);
    const third = id((t) => t.type === "DEPOSIT" && t.amount.eq(400) && t.accountId !== s.to);
    const paidIn = id((t) => t.type === "DEPOSIT" && t.amount.eq(1000));
    const record = (approve: Array<[string, string]>, dismiss: Array<[string, string]> = []) =>
      recordTransferDecisions(prisma, s.vault, {
        approve: approve.map(([o, i]) => ({ outTransactionId: o, inTransactionId: i })),
        dismiss: dismiss.map(([o, i]) => ({ outTransactionId: o, inTransactionId: i })),
        unlink: []
      });

    await record([[sent, arrived]]);
    // The database's unique index refuses the withdrawal as an end of a second link.
    await expect(record([[sent, third]])).rejects.toMatchObject({ status: 409 });
    // One request naming a row twice, or approving and dismissing one pair, is refused before any write.
    await expect(record([[sent, arrived], [sent, third]])).rejects.toMatchObject({ status: 409 });
    await expect(record([[sent, third]], [[sent, third]])).rejects.toMatchObject({ status: 400 });
    await expect(record([[arrived, sent]])).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/not one transfer/) });
    await expect(record([[sent, paidIn]])).rejects.toMatchObject({ status: 409 });
    await expect(recordTransferDecisions(prisma, s.vault, { approve: [], dismiss: [], unlink: ["no-such-link"] })).rejects.toMatchObject({ status: 404 });

    // Another user's rows are not found, and one user's decisions are never read for another.
    const other = await seed("transfers-b@example.test");
    const theirs = await loadTransactions(prisma, other.vault);
    const theirSent = theirs.find((t) => t.type === "WITHDRAWAL")!.id;
    const theirArrived = theirs.find((t) => t.accountId === other.to)!.id;
    await expect(record([[theirSent, theirArrived]])).rejects.toMatchObject({ status: 404 });
    await expect(record([[sent, theirArrived]])).rejects.toMatchObject({ status: 404 });
    const [mine] = await listTransferDecisions(prisma, s.vault);
    await expect(recordTransferDecisions(prisma, other.vault, { approve: [], dismiss: [], unlink: [mine.id] })).rejects.toMatchObject({ status: 404 });
    expect(await listTransferDecisions(prisma, other.vault)).toEqual([]);
    expect(await listTransferDecisions(prisma, s.vault)).toHaveLength(1);
    await rebuild(other.vault);
    expect((await storedTransfers(other.vault)).transfers).toEqual([]);

    // Deleting the other user removes only their decisions.
    await recordTransferDecisions(prisma, other.vault, { approve: [{ outTransactionId: theirSent, inTransactionId: theirArrived }], dismiss: [], unlink: [] });
    await prisma.user.delete({ where: { id: other.vault.userId } });
    expect(await prisma.transferDecision.count()).toBe(1);
  });

  it("deleting an emptied account removes the decisions that name it, and the export holds the user's decisions", async () => {
    const s = await seed();
    await approveSuggested(s.vault);
    let text = "";
    for await (const piece of streamUserExport(prisma, s.vault)) text += piece;
    const exported = JSON.parse(text);
    expect(exported.transferDecisions).toEqual([
      {
        id: expect.any(String),
        kind: "LINK",
        createdAt: expect.any(String),
        out: { accountId: s.from, dedupKey: expect.stringMatching(/^e:/), tradeDate: "2024-01-03T12:00:00.000Z", currency: "GBP", amount: "-400" },
        in: { accountId: s.to, dedupKey: expect.stringMatching(/^e:/), tradeDate: "2024-01-05T12:00:00.000Z", currency: "GBP", amount: "400" }
      }
    ]);
    await rollbackImportBatch(prisma, s.vault, s.toBatch);
    expect(await deleteAccountIfEmpty(prisma, s.vault, s.to)).toBe(true);
    expect(await listTransferDecisions(prisma, s.vault)).toEqual([]);
  });
});

describe.sequential("transfer decisions under change and concurrency, against Postgres", () => {
  const pairIds = async (vault: VaultContext, to: string) => {
    const ledger = await loadTransactions(prisma, vault);
    return { outTransactionId: ledger.find((t) => t.type === "WITHDRAWAL")!.id, inTransactionId: ledger.find((t) => t.accountId === to)!.id };
  };

  it("a build reads its decisions with its fingerprint, so one recorded and deleted while it ran is in neither", async () => {
    const s = await seed();
    const pair = await pairIds(s.vault, s.to);
    await rebuild(s.vault);
    let linkId = "";
    const built = await rebuildValuation(prisma, s.vault, {
      now: NOW,
      force: true,
      hooks: {
        // Recorded after the fingerprint is read and before the inputs are: the inputs come from
        // the fingerprint's own read of the database, so the build does not see it.
        afterFingerprint: async () => {
          await recordTransferDecisions(prisma, s.vault, { approve: [pair], dismiss: [], unlink: [] });
          linkId = (await listTransferDecisions(prisma, s.vault, TransferDecisionKind.LINK))[0].id;
        },
        // Deleted before the build is stored: the decisions are back where the fingerprint began.
        beforeStore: async () => {
          await recordTransferDecisions(prisma, s.vault, { approve: [], dismiss: [], unlink: [linkId] });
        }
      }
    });
    expect(built.status).toBe("BUILT");
    expect(linkId).not.toBe("");
    // The build applied no link, and its fingerprint names no decision: it is current, as the
    // decisions are back where it read them.
    expect((await storedTransfers(s.vault)).transfers).toEqual([]);
    expect((await storedTransfers(s.vault)).transferSummary).toMatchObject({ recorded: 0, applied: 0 });
    expect((await getValuationState(prisma, s.vault, { now: NOW })).isCurrent).toBe(true);
    expect((await rebuild(s.vault)).status).toBe("SKIPPED_UNCHANGED");
  });

  /** A user whose "From" withdrawal is linked to the "To" deposit, then rolled back and re-imported as a deposit under the same name. */
  async function flippedLink(email: string) {
    const { vault } = await createVaultUser(prisma, { email });
    await prisma.institution.upsert({ where: { slug: BROKER }, create: { slug: BROKER, name: "Transfer Broker" }, update: {} });
    const fromBatch = await importCsv(vault, { name: "From", key: `${email}:from` }, FROM_CSV);
    await importCsv(vault, { name: "To", key: `${email}:to` }, TO_CSV);
    await importCsv(vault, { name: "Third", key: `${email}:third` }, [HEADER, row("Withdrawal", "2024-01-02", "400", "tr-third-out")].join("\n"));
    const accounts = new Map((await listAccounts(prisma, vault)).map((a) => [a.name, a.id]));
    const first = await loadTransactions(prisma, vault);
    await recordTransferDecisions(prisma, vault, {
      approve: [{ outTransactionId: first.find((t) => t.accountId === accounts.get("From") && t.type === "WITHDRAWAL")!.id, inTransactionId: first.find((t) => t.accountId === accounts.get("To"))!.id }],
      dismiss: [],
      unlink: []
    });
    const [link] = await listTransferDecisions(prisma, vault, TransferDecisionKind.LINK);
    await rollbackImportBatch(prisma, vault, fromBatch.id);
    await importCsv(vault, { name: "From", key: `${email}:from` }, [HEADER, row("Deposit", "2024-01-02", "1000", "tr-paid-in"), row("Deposit", "2024-01-03", "400", "tr-sent")].join("\n"));
    const second = await loadTransactions(prisma, vault);
    return {
      vault,
      link,
      corrected: second.find((t) => t.accountId === accounts.get("From") && t.amount.eq(400))!,
      thirdOut: second.find((t) => t.accountId === accounts.get("Third"))!
    };
  }
  const endsOf = async (decisionId: string) => prisma.transferLinkEnd.count({ where: { decisionId } });

  it("reserves the rows of a link stored without end rows before relying on them, so another link cannot take one in the other role", async () => {
    const s = await flippedLink("transfers-legacy-ends@example.test");
    // As a release that predates the end rows leaves a link it records.
    await prisma.transferLinkEnd.deleteMany({ where: { userId: s.vault.userId } });
    await expect(
      recordTransferDecisions(prisma, s.vault, { approve: [{ outTransactionId: s.thirdOut.id, inTransactionId: s.corrected.id }], dismiss: [], unlink: [] })
    ).rejects.toMatchObject({ status: 409 });
    expect(await listTransferDecisions(prisma, s.vault, TransferDecisionKind.LINK)).toHaveLength(1);
    // Any request that records something brings the end rows up to date and keeps them.
    await recordTransferDecisions(prisma, s.vault, { approve: [], dismiss: [], unlink: [] });
    expect(await endsOf(s.link.id)).toBe(2);
  });

  it("gives a row two stored links share to the older, and to the other once the older is unlinked", async () => {
    const s = await flippedLink("transfers-legacy-shared@example.test");
    // A second link that names the corrected row in the other role, stored as a release without
    // end rows could store it.
    await prisma.transferLinkEnd.deleteMany({ where: { userId: s.vault.userId } });
    const [newer] = await insertTransferLinks(prisma, s.vault, [
      {
        out: { accountId: s.thirdOut.accountId, dedupKey: s.thirdOut.dedupKey, tradeDate: s.thirdOut.tradeDate, currency: s.thirdOut.currency, amount: s.thirdOut.amount },
        in: { accountId: s.corrected.accountId, dedupKey: s.corrected.dedupKey, tradeDate: s.corrected.tradeDate, currency: s.corrected.currency, amount: s.corrected.amount }
      }
    ]);
    await prisma.transferLinkEnd.deleteMany({ where: { userId: s.vault.userId } });

    await recordTransferDecisions(prisma, s.vault, { approve: [], dismiss: [], unlink: [] });
    // The older link holds the shared row; the newer only its other row, and is not applied.
    expect([await endsOf(s.link.id), await endsOf(newer)]).toEqual([2, 1]);
    const shared = await section(s.vault);
    expect(shared.links.find((l) => l.id === newer)).toMatchObject({ status: "NOT_APPLIED", problem: expect.stringMatching(/another recorded transfer/) });

    // Unlinking the older passes the row to the newer, which now applies.
    await recordTransferDecisions(prisma, s.vault, { approve: [], dismiss: [], unlink: [s.link.id] });
    expect(await endsOf(newer)).toBe(2);
    expect((await section(s.vault)).links.map((l) => [l.id, l.problem])).toEqual([[newer, null]]);
  });

  it("reports a pair stored with both a link and a dismissal, and the valuation does not apply it", async () => {
    const s = await seed("transfers-link-and-dismissal@example.test");
    const pair = await pairIds(s.vault, s.to);
    await recordTransferDecisions(prisma, s.vault, { approve: [pair], dismiss: [], unlink: [] });
    const [link] = await listTransferDecisions(prisma, s.vault, TransferDecisionKind.LINK);
    // A dismissal of the same pair, as code without the one-decision rule could store it.
    await insertTransferDismissals(prisma, s.vault, [{ out: link.out, in: link.in }]);
    expect((await rebuild(s.vault)).status).toBe("BUILT");
    expect((await storedTransfers(s.vault)).transfers).toEqual([]);
    expect((await section(s.vault)).links).toEqual([expect.objectContaining({ id: link.id, status: "NOT_APPLIED", problem: expect.stringMatching(/marked as not a transfer/) })]);
  });

  it("refuses a pair whose rows state the same money but settled different cash", async () => {
    const email = "transfers-settled@example.test";
    const { vault } = await createVaultUser(prisma, { email });
    await prisma.institution.upsert({ where: { slug: "trading212" }, create: { slug: "trading212", name: "Trading 212" }, update: {} });
    await prisma.institution.upsert({ where: { slug: BROKER }, create: { slug: BROKER, name: "Transfer Broker" }, update: {} });
    const converted = await seedAccount(prisma, vault, { institutionSlug: "trading212", name: "Converted", accountType: AccountType.GIA, currency: "GBP", durableKey: "trading212:settled" });
    const dollars = await seedAccount(prisma, vault, { institutionSlug: BROKER, name: "Dollars", accountType: AccountType.GIA, currency: "USD", durableKey: `${BROKER}:settled` });
    // 640 dollars out at 1.25 dollars a pound: 512 pounds left the account.
    const out = await seedTransaction(prisma, vault, { accountId: converted.id, type: TransactionType.WITHDRAWAL, tradeDate: new Date("2024-01-03T12:00:00.000Z"), currency: "USD", amount: "-640", fxRate: "1.25", dedupKey: "settled-out" });
    const arrived = await seedTransaction(prisma, vault, { accountId: dollars.id, type: TransactionType.DEPOSIT, tradeDate: new Date("2024-01-04T12:00:00.000Z"), currency: "USD", amount: "640", dedupKey: "settled-in" });
    await expect(
      recordTransferDecisions(prisma, vault, { approve: [{ outTransactionId: out.id, inTransactionId: arrived.id }], dismiss: [], unlink: [] })
    ).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/converted at a broker's rate/) });
    expect((await section(vault)).suggestionCount).toBe(0);
  });

  it("refuses a row as the withdrawal of one link and the deposit of another (an identity re-imported with the other sign)", async () => {
    const email = "transfers-roles@example.test";
    const { vault } = await createVaultUser(prisma, { email });
    await prisma.institution.upsert({ where: { slug: BROKER }, create: { slug: BROKER, name: "Transfer Broker" }, update: {} });
    const fromBatch = await importCsv(vault, { name: "From", key: `${email}:from` }, FROM_CSV);
    await importCsv(vault, { name: "To", key: `${email}:to` }, TO_CSV);
    await importCsv(vault, { name: "Third", key: `${email}:third` }, [HEADER, row("Withdrawal", "2024-01-02", "400", "tr-third-out")].join("\n"));
    const accounts = new Map((await listAccounts(prisma, vault)).map((a) => [a.name, a.id]));
    const first = await loadTransactions(prisma, vault);
    await recordTransferDecisions(prisma, vault, {
      approve: [{ outTransactionId: first.find((t) => t.accountId === accounts.get("From") && t.type === "WITHDRAWAL")!.id, inTransactionId: first.find((t) => t.accountId === accounts.get("To"))!.id }],
      dismiss: [],
      unlink: []
    });
    // The withdrawal's file is rolled back and corrected: the same file id, now a deposit.
    await rollbackImportBatch(prisma, vault, fromBatch.id);
    await importCsv(vault, { name: "From", key: `${email}:from` }, [HEADER, row("Deposit", "2024-01-02", "1000", "tr-paid-in"), row("Deposit", "2024-01-03", "400", "tr-sent")].join("\n"));
    const second = await loadTransactions(prisma, vault);
    const corrected = second.find((t) => t.accountId === accounts.get("From") && t.amount.eq(400))!;
    expect(corrected.dedupKey).toBe(first.find((t) => t.accountId === accounts.get("From") && t.type === "WITHDRAWAL")!.dedupKey);
    const thirdOut = second.find((t) => t.accountId === accounts.get("Third"))!;
    // The corrected deposit is still the out end of the first link, so it cannot be the in end of another.
    await expect(
      recordTransferDecisions(prisma, vault, { approve: [{ outTransactionId: thirdOut.id, inTransactionId: corrected.id }], dismiss: [], unlink: [] })
    ).rejects.toMatchObject({ status: 409 });
    expect(await listTransferDecisions(prisma, vault, TransferDecisionKind.LINK)).toHaveLength(1);
    expect(await prisma.transferLinkEnd.count({ where: { userId: vault.userId } })).toBe(2);
    // Once the stale link is unlinked, its ends are free.
    const [stale] = await listTransferDecisions(prisma, vault, TransferDecisionKind.LINK);
    expect(await recordTransferDecisions(prisma, vault, { approve: [{ outTransactionId: thirdOut.id, inTransactionId: corrected.id }], dismiss: [], unlink: [stale.id] })).toMatchObject({ linked: 1, unlinked: 1 });
    expect(await prisma.transferLinkEnd.count({ where: { userId: vault.userId } })).toBe(2);
  });

  it("keeps one decision per pair: approving a dismissed pair replaces the dismissal, dismissing a linked pair is refused", async () => {
    const s = await seed();
    const pair = await pairIds(s.vault, s.to);
    await recordTransferDecisions(prisma, s.vault, { approve: [], dismiss: [pair], unlink: [] });
    expect(await recordTransferDecisions(prisma, s.vault, { approve: [pair], dismiss: [], unlink: [] })).toEqual({ linked: 1, dismissed: 0, unlinked: 0, undismissed: 1 });
    expect((await listTransferDecisions(prisma, s.vault)).map((d) => d.kind)).toEqual([TransferDecisionKind.LINK]);
    await expect(recordTransferDecisions(prisma, s.vault, { approve: [], dismiss: [pair], unlink: [] })).rejects.toMatchObject({ status: 409 });
    expect((await listTransferDecisions(prisma, s.vault)).map((d) => d.kind)).toEqual([TransferDecisionKind.LINK]);
    // Unlinking and dismissing in one request: the unlink comes first.
    const [link] = await listTransferDecisions(prisma, s.vault);
    expect(await recordTransferDecisions(prisma, s.vault, { approve: [], dismiss: [pair], unlink: [link.id] })).toEqual({ linked: 0, dismissed: 1, unlinked: 1, undismissed: 0 });
    expect((await listTransferDecisions(prisma, s.vault)).map((d) => d.kind)).toEqual([TransferDecisionKind.DISMISSAL]);
  });

  it("two requests deciding one pair at once leave one decision", async () => {
    for (let round = 0; round < 3; round++) {
      await resetDatabase();
      const s = await seed();
      const pair = await pairIds(s.vault, s.to);
      const results = await Promise.allSettled([
        recordTransferDecisions(prisma, s.vault, { approve: [pair], dismiss: [], unlink: [] }),
        recordTransferDecisions(prisma, s.vault, { approve: [], dismiss: [pair], unlink: [] })
      ]);
      // Whichever ran second either replaced the dismissal (the approval) or was refused (the
      // dismissal): the link stands alone either way.
      expect((await listTransferDecisions(prisma, s.vault)).map((d) => d.kind)).toEqual([TransferDecisionKind.LINK]);
      expect(results[0].status).toBe("fulfilled");
    }
  });

  it("never records a decision for an account deleted while the request ran", async () => {
    // The account is emptied and deleted after the rows are read and before they are locked.
    const s = await seed();
    const pair = await pairIds(s.vault, s.to);
    await expect(
      recordTransferDecisions(prisma, s.vault, { approve: [pair], dismiss: [], unlink: [] }, {
        afterRead: async () => {
          await rollbackImportBatch(prisma, s.vault, s.toBatch);
          expect(await deleteAccountIfEmpty(prisma, s.vault, s.to)).toBe(true);
        }
      })
    ).rejects.toMatchObject({ status: 404 });
    expect(await listTransferDecisions(prisma, s.vault)).toEqual([]);

    // The deletion starts while the request holds the accounts: it waits, then removes the decision.
    await resetDatabase();
    const t = await seed();
    const tPair = await pairIds(t.vault, t.to);
    let deletion: Promise<boolean> | null = null;
    await recordTransferDecisions(prisma, t.vault, { approve: [tPair], dismiss: [], unlink: [] }, {
      afterLock: async () => {
        deletion = rollbackImportBatch(prisma, t.vault, t.toBatch).then(() => deleteAccountIfEmpty(prisma, t.vault, t.to));
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }).catch((error: { status?: number }) => {
      // The rollback may commit before the rows are read again: then the request is refused.
      expect(error.status).toBe(404);
    });
    expect(await deletion).toBe(true);
    expect((await listAccounts(prisma, t.vault)).map((a) => a.id)).not.toContain(t.to);
    expect((await listTransferDecisions(prisma, t.vault)).filter((d) => d.in.accountId === t.to || d.out.accountId === t.to)).toEqual([]);
  });

  it("a recorded link is applied only once a build includes it, and a count to review comes only from the build that followed the change", async () => {
    const s = await seed();
    // No build yet: the figures cannot say.
    await approveSuggested(s.vault);
    expect((await section(s.vault)).links.map((l) => l.status)).toEqual(["UNAVAILABLE"]);
    const first = await rebuild(s.vault);
    expect((await section(s.vault)).links.map((l) => [l.status, l.problem])).toEqual([["APPLIED", null]]);
    expect(await transfersToReviewAfter(prisma, s.vault, first)).toEqual({ count: 0, runId: first.runId });

    // Unlinked and built without it, then linked again: recorded, but not in the stored figures.
    const [link] = await listTransferDecisions(prisma, s.vault, TransferDecisionKind.LINK);
    await recordTransferDecisions(prisma, s.vault, { approve: [], dismiss: [], unlink: [link.id] });
    const without = await rebuild(s.vault);
    await approveSuggested(s.vault);
    const pending = await section(s.vault);
    expect(pending.links.map((l) => l.status)).toEqual(["PENDING"]);
    expect(pending.pending).toBe(1);
    // A rebuild that did not run (busy, failed) gives no count: the stored build predates the change.
    expect((await readStoredTransferSummary(prisma, s.vault))?.toReview).toBe(1);
    expect(await transfersToReviewAfter(prisma, s.vault, { status: "BUSY" })).toBeNull();
    expect(await transfersToReviewAfter(prisma, s.vault, { status: "FAILED" })).toBeNull();
    const after = await rebuild(s.vault);
    expect((await section(s.vault)).links.map((l) => l.status)).toEqual(["APPLIED"]);
    expect(await transfersToReviewAfter(prisma, s.vault, after)).toEqual({ count: 0, runId: after.runId });
    // A build another request replaced is not the answer either.
    expect(await transfersToReviewAfter(prisma, s.vault, without)).toBeNull();
  });

  it("the host script's commands reach every link and every preferred pair, past the page's limit", async () => {
    const count = TRANSFER_SECTION_MAX_ROWS + 10;
    const email = "transfers-many@example.test";
    const amount = (i: number) => (100 + i).toFixed(2);
    const out = [HEADER, ...Array.from({ length: count }, (_, i) => row("Withdrawal", "2024-01-03", amount(i), `many-out-${i}`))].join("\n");
    const arrived = [HEADER, ...Array.from({ length: count }, (_, i) => row("Deposit", "2024-01-05", amount(i), `many-in-${i}`))].join("\n");
    const { vault } = await createVaultUser(prisma, { email });
    await prisma.institution.upsert({ where: { slug: BROKER }, create: { slug: BROKER, name: "Transfer Broker" }, update: {} });
    await importCsv(vault, { name: "From", key: `${email}:from` }, out);
    await importCsv(vault, { name: "To", key: `${email}:to` }, arrived);

    const before = await section(vault);
    expect([before.suggestions.length, before.suggestionCount, before.toReview]).toEqual([TRANSFER_SECTION_MAX_ROWS, count, count]);
    // list: no suggestion is listed, and the counts stay whole.
    const listing = await section(vault, { linkLimit: Number.POSITIVE_INFINITY, suggestionLimit: 0 });
    expect([listing.suggestions.length, listing.suggestionCount, listing.toReview]).toEqual([0, count, count]);
    // suggest --commit: every preferred pair, a request's worth at a time.
    expect(count).toBeGreaterThan(5 * MAX_TRANSFER_DECISIONS_PER_REQUEST);
    const outcome = await linkPreferredTransfers(prisma, vault, await cashRows(vault), await loadTransferDecisions(prisma, vault));
    expect(outcome).toEqual({ linked: count, dismissed: 0, unlinked: 0, undismissed: 0 });

    // The page lists the first 500 links; list reads every one.
    const page = await section(vault);
    expect([page.links.length, page.linkCount, page.toReview]).toEqual([TRANSFER_SECTION_MAX_ROWS, count, 0]);
    const all = await section(vault, { linkLimit: Number.POSITIVE_INFINITY, suggestionLimit: 0 });
    expect(all.links).toHaveLength(count);
    expect(all.suggestions).toEqual([]);
    // unlink finds a link by id whether or not a listing shows it.
    const listed = new Set(page.links.map((l) => l.id));
    const unlisted = all.links.find((l) => !listed.has(l.id))!;
    expect(await getTransferLink(prisma, vault, unlisted.id)).toMatchObject({ id: unlisted.id });
    expect(await recordTransferDecisions(prisma, vault, { approve: [], dismiss: [], unlink: [unlisted.id] })).toMatchObject({ unlinked: 1 });
    // Another user's link is not found.
    const other = await seed();
    expect(await getTransferLink(prisma, other.vault, all.links[0].id)).toBeNull();
  }, 120_000);

  it("runs two unlink-only requests of one user one after the other, never into a deadlock", async () => {
    const { vault } = await createVaultUser(prisma, { email: "transfers-unlink@example.test" });
    const [a, b] = await brokerAccounts(vault, "transfer-broker", ["Unlink A", "Unlink B"], "GBP");
    const ids = await seedCash(vault, [
      [a, "2024-01-03", "-100", "GBP", null],
      [b, "2024-01-04", "100", "GBP", null],
      [a, "2024-01-05", "-200", "GBP", null],
      [b, "2024-01-06", "200", "GBP", null]
    ]);
    await recordTransferDecisions(prisma, vault, {
      approve: [
        { outTransactionId: ids[0], inTransactionId: ids[1] },
        { outTransactionId: ids[2], inTransactionId: ids[3] }
      ],
      dismiss: [],
      unlink: []
    });
    const [first, second] = (await listTransferDecisions(prisma, vault)).map((d) => d.id);
    expect(await prisma.transferLinkEnd.count({ where: { userId: vault.userId } })).toBe(4);

    // The first request has deleted its link and not yet repaired the end rows when the second
    // starts; the first goes on only once the second waits on a lock.
    let other: Promise<unknown> | null = null;
    const one = recordTransferDecisions(prisma, vault, { approve: [], dismiss: [], unlink: [first] }, {
      afterUnlink: async () => {
        other = recordTransferDecisions(prisma, vault, { approve: [], dismiss: [], unlink: [second] });
        other.catch(() => undefined);
        await waitForLockWait();
      }
    });
    const settled = await Promise.allSettled([one, (async () => {
      while (!other) await new Promise((resolve) => setTimeout(resolve, 10));
      return other;
    })()]);
    expect(settled.map((r) => (r.status === "rejected" ? String((r.reason as Error).message).slice(0, 200) : r.status))).toEqual(["fulfilled", "fulfilled"]);
    expect(await listTransferDecisions(prisma, vault)).toEqual([]);
    expect(await prisma.transferLinkEnd.count({ where: { userId: vault.userId } })).toBe(0);
  });

  it("shows a correctly applied link as applied when its settled amount has more places than the snapshot keeps, or a leg is dated after the valuation day", async () => {
    const { vault } = await createVaultUser(prisma, { email: "transfers-exact@example.test" });
    // Trading 212 settles a foreign row in the account's currency at the row's rate.
    const [a, b] = await brokerAccounts(vault, "trading212", ["Exact A", "Exact B"], "GBP");
    const ids = await seedCash(vault, [
      [a, "2024-01-02", "1000", "GBP", null],
      // One dollar at 3 dollars to the pound: a third of a pound leaves and arrives.
      [a, "2024-01-03", "-1", "USD", "3"],
      [b, "2024-01-04", "1", "USD", "3"],
      // Ten pounds leave on the 9th and arrive on the 12th, after the valuation day (the 10th).
      [a, "2024-01-09", "-10", "GBP", null],
      [b, "2024-01-12", "10", "GBP", null]
    ]);
    await recordTransferDecisions(prisma, vault, {
      approve: [
        { outTransactionId: ids[1], inTransactionId: ids[2] },
        { outTransactionId: ids[3], inTransactionId: ids[4] }
      ],
      dismiss: [],
      unlink: []
    });
    expect((await rebuild(vault)).status).toBe("BUILT");
    const stored = await storedTransfers(vault);
    expect(stored.transfers).toHaveLength(2);
    // The snapshot keeps twelve places; the ledger's third has more.
    expect(stored.transfers.find((t) => t.outValue.lt(1))!.amount!.toFixed()).toBe("0.333333333333");
    expect(stored.transfers.find((t) => t.outValue.eq(10))!.inDate).toBe("2024-01-10");
    const view = await section(vault);
    expect(view.links.map((l) => l.status)).toEqual(["APPLIED", "APPLIED"]);
    expect(view.pending).toBe(0);
  });

  it("shows each leg's settled cash beside what the rows state when a link's rows settled differently", async () => {
    const { vault } = await createVaultUser(prisma, { email: "transfers-settled@example.test" });
    const [a, b] = await brokerAccounts(vault, "trading212", ["Settled A", "Settled B"], "GBP");
    // Both rows state USD 640; the deposit was converted at 1.25 dollars to the pound.
    const ids = await seedCash(vault, [
      [a, "2024-01-03", "-640", "USD", null],
      [b, "2024-01-04", "640", "USD", "1.25"]
    ]);
    const rows = await loadTransactions(prisma, vault);
    const endOf = (id: string) => {
      const r = rows.find((row) => row.id === id)!;
      return { accountId: r.accountId, dedupKey: r.dedupKey, tradeDate: r.tradeDate, currency: r.currency, amount: r.amount };
    };
    // Recorded as a code without the settlement check might have recorded it.
    await insertTransferLinks(prisma, vault, [{ out: endOf(ids[0]), in: endOf(ids[1]) }]);
    const [link] = (await section(vault)).links;
    expect(link).toMatchObject({ status: "NOT_APPLIED", amount: null, currency: null });
    expect(link.problem).toMatch(/converted at a broker's rate/);
    expect(link.out).toMatchObject({ amount: "640.00", currency: "USD", settled: { amount: "640.00", currency: "USD" } });
    expect(link.in).toMatchObject({ amount: "640.00", currency: "USD", settled: { amount: "512.00", currency: "GBP" } });
  });
});

/** Accounts at one institution (created if missing), in the order named. */
async function brokerAccounts(vault: VaultContext, slug: string, names: string[], currency: string) {
  await prisma.institution.upsert({ where: { slug }, create: { slug, name: `Institution ${slug}` }, update: {} });
  const accounts = [];
  for (const name of names) accounts.push((await seedAccount(prisma, vault, { institutionSlug: slug, name, currency, accountType: AccountType.GIA, durableKey: `${slug}:${name}` })).id);
  return accounts;
}

let cashSeeds = 0;
/** Cash rows (account, day, signed amount, currency, broker's rate or null); returns their ids. */
async function seedCash(vault: VaultContext, rows: Array<[string, string, string, string, string | null]>) {
  const ids: string[] = [];
  for (const [accountId, day, amount, currency, fxRate] of rows) {
    cashSeeds += 1;
    const created = await seedTransaction(prisma, vault, {
      accountId,
      source: TransactionSource.MANUAL,
      type: amount.startsWith("-") ? TransactionType.WITHDRAWAL : TransactionType.DEPOSIT,
      tradeDate: new Date(`${day}T12:00:00.000Z`),
      currency,
      amount,
      fxRate,
      dedupKey: `cash-${cashSeeds}`
    });
    ids.push(created.id);
  }
  return ids;
}

/** Waits until a session of this database waits on a lock (or gives up after ten seconds). */
async function waitForLockWait() {
  for (let i = 0; i < 200; i++) {
    const [row] = await prisma.$queryRaw<Array<{ waiting: number }>>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (row.waiting > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
