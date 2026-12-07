/**
 * The statement upload flow against Postgres (src/lib/import/statements.ts and the commit and
 * rollback in src/lib/ledger/ingestion.ts): preview, commit, re-upload, an overlapping later
 * statement, conflicts, rollback, the evidence rule, and reconciliation from a statement's own
 * evidence. Every statement is synthetic (tests/fixtures/statements).
 */
import fs from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { ImportBatchStatus, PrismaClient, RawPayloadKind, ReplayStatus, TransactionSource, TransactionType } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Decimal } from "@/lib/decimal";
import { getFormat } from "@/lib/import/formats";
import { readStatementSummary, STATEMENT_SUMMARY_VERSION, type StatementSummary } from "@/lib/import/statement-summary";
import { previewStatementUpload, replayStoredUpload, type StatementUpload } from "@/lib/import/statements";
import { inflateUpload } from "@/lib/import/upload";
import { getLedgerHoldings } from "@/lib/ledger/holdings";
import { commitImportBatch, createImportPreview, deleteUnimportedUpload, discardStagedImportBatch, rollbackImportBatch } from "@/lib/ledger/ingestion";
import { loadImportsPageData } from "@/lib/import/imports-page";
import { runReconciliation } from "@/lib/ledger/reconciliation";
import { storeBrokerSnapshots, storeStatementEvidence } from "@/lib/ledger/snapshots";
import { storeRawPayload } from "@/lib/raw-payloads";
import type { VaultContext } from "@/lib/vault/context";
import { findAccountByKey, listAccounts } from "@/lib/vault/repos/accounts";
import { listSnapshotSets } from "@/lib/vault/repos/broker-evidence";
import { getImportBatch, getImportBatchWithRows, markImportCommitted } from "@/lib/vault/repos/import-batches";
import type { JsonValue } from "@/lib/vault/repos/json";
import { getRawPayloadWithContent } from "@/lib/vault/repos/raw-payloads";
import { listReconciliationRuns } from "@/lib/vault/repos/reconciliation-runs";
import { countTransactions, listLedger } from "@/lib/vault/repos/transactions";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl || new URL(testDatabaseUrl).pathname.replace(/^\//, "") !== "portfolytics_test") {
  throw new Error("TEST_DATABASE_URL must point to the portfolytics_test database");
}
const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

const fixture = (name: string) => fs.readFileSync(path.join(process.cwd(), "tests/fixtures/statements", name), "utf8");
const Q1 = fixture("ibkr-2025-q1.csv");
const FEB_JUN = fixture("ibkr-2025-feb-jun.csv");
const T212 = fixture("trading212-2025.csv");
const GENERIC = fixture("generic-2025.csv");
const T212_SMALL = fs.readFileSync(path.join(process.cwd(), "tests/fixtures/trading212.csv"), "utf8");
const ACCOUNT_KEY = "ibkr:num:U9000001";
const EMAIL_PREFIX = "statement-upload-";
const SYMBOLS = ["XMPL", "SMPL", "GNRC", "VWRP", "ZZPROBE", "ZZMIXED", "ZZOWNED", "ZZLINEA", "ZZLINEB", "ZZSPLITA", "ZZSPLITB", "ZZOVLAPA", "ZZOVLAPB", "ZZKEEPA", "ZZKEEPB", "ZZKEEPX", "ZZSIBA", "ZZSIBB", "ZZSIBX", "ZZFIXA", "ZZFIXB", "ZZFIXX", "ZZMIXA", "ZZMIXB"];

let vault: VaultContext;
let userCounter = 0;

async function freshUser(): Promise<VaultContext> {
  userCounter += 1;
  return (await createVaultUser(prisma, { email: `${EMAIL_PREFIX}${userCounter}-${Date.now()}@example.test` })).vault;
}

async function cleanUp() {
  await prisma.user.deleteMany({ where: { email: { startsWith: EMAIL_PREFIX } } });
  await prisma.instrument.deleteMany({ where: { symbol: { in: SYMBOLS } } });
}

const upload = (content: string, fileName: string, extra: Partial<StatementUpload> = {}) => previewStatementUpload(prisma, vault, { content, fileName, ...extra });

async function summaryOf(batchId: string): Promise<StatementSummary> {
  return readStatementSummary((await getImportBatch(prisma, vault, batchId))!.statement)!;
}

beforeAll(cleanUp);
beforeEach(async () => {
  vault = await freshUser();
});
afterAll(async () => {
  await cleanUp();
  await prisma.$disconnect();
});

describe("uploading an activity statement", () => {
  it("stores the file verbatim before staging, and previews rows, held-out rows, the self-check, and evidence", async () => {
    const preview = await upload(inflateUpload(gzipSync(Buffer.from(Q1, "utf8"))), "q1.csv", { accountType: "GIA" });

    expect(preview.format).toMatchObject({ id: "ibkr-activity-statement", label: "Interactive Brokers activity statement (CSV)" });
    expect(preview.period).toEqual({ from: "2025-01-01", to: "2025-03-31" });
    expect(preview.accounts).toEqual([{ name: "Interactive Brokers U9000001", institution: "ibkr", accountType: "GIA", currency: "GBP", status: "new", accountId: null }]);
    expect(preview.counts).toEqual({ rows: 13, new: 13, duplicate: 0, conflict: 0, invalid: 0, heldOut: 1 });
    expect(preview.heldOut).toEqual([{ location: "Broker Notices, row 1", reason: 'The section "Broker Notices" is not understood by this importer.', text: "Synthetic notice about a change of terms" }]);
    expect(preview.selfCheck?.passed).toBe(true);
    expect(preview.selfCheck?.figures.map((f) => [f.label, f.computed, f.reported, f.difference])).toEqual([
      ["GBP", "2993.2", "2993.2", "0"],
      ["USD", "2056.5", "2056.5", "0"],
      ["SMPL", "100", "100", "0"],
      ["XMPL", "15", "15", "0"]
    ]);
    expect(preview.evidence).toEqual([
      {
        account: "Interactive Brokers U9000001",
        asOf: "2025-04-01T03:59:59.000Z",
        positions: 2,
        cash: [
          { currency: "GBP", balance: "2993.2" },
          { currency: "USD", balance: "2056.5" }
        ],
        disposition: "NEW",
        note: null,
        reason: null
      }
    ]);
    // Values cross the API as exact decimal strings.
    expect(preview.rows.find((row) => row.type === "BUY" && row.currency === "USD")).toMatchObject({ quantity: "20", price: "200", amount: "-4001", instrument: "XMPL" });

    const batch = (await getImportBatch(prisma, vault, preview.id))!;
    expect(batch).toMatchObject({ status: ImportBatchStatus.STAGED, source: TransactionSource.CSV, heldOutCount: 1, filename: "q1.csv" });
    const raw = (await getRawPayloadWithContent(prisma, vault, batch.rawPayloadId))!;
    expect(raw).toMatchObject({ kind: RawPayloadKind.CSV_TEXT, provider: "ibkr-statement", replayStatus: ReplayStatus.PARSED, sourceRef: "q1.csv" });
    expect(raw.content).toBe(Q1);
    expect(await countTransactions(prisma, vault)).toBe(0);
    expect(await listSnapshotSets(prisma, vault)).toEqual([]);
  });

  it("commits the rows and stores the statement's evidence with the batch, so reconciliation matches from the statement alone", async () => {
    const preview = await upload(Q1, "q1.csv");
    const committed = await commitImportBatch(prisma, vault, preview.id);
    expect(committed).toMatchObject({ status: ImportBatchStatus.COMMITTED, insertedCount: 13, duplicateCount: 0, conflictCount: 0 });

    const [set] = await listSnapshotSets(prisma, vault);
    expect(set).toMatchObject({ rawPayloadId: committed.rawPayloadId, source: TransactionSource.CSV, positionsComplete: true, cashComplete: true });
    expect(set.asOf.toISOString()).toBe("2025-04-01T03:59:59.000Z");
    expect(set.cashBalances.map((c) => [c.currency, c.balance.toFixed()])).toEqual([["GBP", "2993.2"], ["USD", "2056.5"]]);
    expect((await summaryOf(preview.id)).evidence[0].result).toEqual({ disposition: "STORED", setId: set.id });

    const account = (await findAccountByKey(prisma, vault, ACCOUNT_KEY))!;
    expect(account).toMatchObject({ name: "Interactive Brokers U9000001", currency: "GBP", institutionSlug: "ibkr", brokerAccountRef: "U9000001" });
    const holdings = await getLedgerHoldings(prisma, vault);
    expect(holdings.cash.map((c) => [c.currency, c.balance.toFixed()]).sort()).toEqual([["GBP", "2993.2"], ["USD", "2056.5"]]);

    const run = await runReconciliation(prisma, vault);
    expect(run.status).toBe("MATCHED");
    expect(run.items.map((item) => [item.kind, item.instrument?.symbol ?? item.currency, item.status, item.brokerSnapshotSetId])).toEqual(
      expect.arrayContaining([
        ["POSITION", "XMPL", "MATCHED", set.id],
        ["POSITION", "SMPL", "MATCHED", set.id],
        ["CASH", "GBP", "MATCHED", set.id],
        ["CASH", "USD", "MATCHED", set.id]
      ])
    );
    expect(run.items).toHaveLength(4);
  });

  it("adds nothing when the same file is uploaded again, and says so", async () => {
    await commitImportBatch(prisma, vault, (await upload(Q1, "q1.csv")).id);
    const again = await upload(Q1, "q1-again.csv");
    expect(again.counts).toMatchObject({ new: 0, duplicate: 13, conflict: 0 });
    expect(again.accounts[0].status).toBe("existing");
    expect(again.evidence[0].disposition).toBe("DUPLICATE");
    expect(again.warnings[0]).toMatch(/^You uploaded this exact file before \(once, last on \d{4}-\d{2}-\d{2}\)/);

    const committed = await commitImportBatch(prisma, vault, again.id);
    expect(committed.insertedCount).toBe(0);
    expect(await countTransactions(prisma, vault)).toBe(13);
    const sets = await listSnapshotSets(prisma, vault);
    expect(sets).toHaveLength(1);
    expect((await summaryOf(again.id)).evidence[0].result).toEqual({ disposition: "DUPLICATE", setId: sets[0].id });
  });

  it("adds only the new rows of an overlapping later statement, holds out its overlapping period total, and matches the broker", async () => {
    await commitImportBatch(prisma, vault, (await upload(Q1, "q1.csv")).id);
    const later = await upload(FEB_JUN, "feb-jun.csv");
    expect(later.counts).toMatchObject({ rows: 11, new: 5, duplicate: 6, conflict: 0, heldOut: 1 });
    // The later statement's Sales Tax total covers February to June and includes the March charge
    // already imported with the first statement's total: it is held out, not counted twice.
    expect(later.heldOut).toEqual([
      {
        location: "Cash Report (a total for the whole period)",
        reason:
          "This total covers 2025-02-01 to 2025-06-30, which overlaps a statement already imported for this account (2025-01-01 to 2025-03-31). A total cannot be split by date, so it is held out rather than counted twice; the self-check shows the difference.",
        text: "Sales Tax for 2025-02-01 to 2025-06-30 (the statement gives a total only, so it is dated at the period end): -1 GBP"
      }
    ]);
    // The self-check runs on the staged rows, so it names exactly that difference.
    expect(later.selfCheck?.passed).toBe(false);
    expect(later.selfCheck?.figures.filter((f) => !f.ok).map((f) => [f.label, f.computed, f.reported, f.difference])).toEqual([["GBP", "3997.3", "3996.3", "1"]]);
    expect(later.evidence[0]).toMatchObject({ asOf: "2025-07-01T03:59:59.000Z", disposition: "NEW" });

    await expect(commitImportBatch(prisma, vault, later.id)).rejects.toMatchObject({ status: 409, code: "SELF_CHECK_FAILED" });
    expect(await countTransactions(prisma, vault)).toBe(13);
    expect(await listSnapshotSets(prisma, vault)).toHaveLength(1);

    const committed = await commitImportBatch(prisma, vault, later.id, { acceptSelfCheckFailure: true });
    expect(committed.insertedCount).toBe(5);
    expect(committed.heldOutCount).toBe(1);
    expect(await countTransactions(prisma, vault)).toBe(18);
    expect(await listSnapshotSets(prisma, vault)).toHaveLength(2);

    const holdings = await getLedgerHoldings(prisma, vault);
    expect(holdings.cash.map((c) => [c.currency, c.balance.toFixed()]).sort()).toEqual([["GBP", "3996.3"], ["USD", "1111.875"]]);
    const run = await runReconciliation(prisma, vault);
    expect(run.status).toBe("MATCHED");
    const laterSet = (await listSnapshotSets(prisma, vault)).find((set) => set.asOf.toISOString() === "2025-07-01T03:59:59.000Z")!;
    expect(new Set(run.items.map((item) => item.brokerSnapshotSetId))).toEqual(new Set([laterSet.id]));
  });

  it("imports a statement's period total when no other statement overlaps it, and warns that it opens with balances", async () => {
    const alone = await upload(FEB_JUN, "feb-jun.csv");
    expect(alone.counts).toMatchObject({ rows: 12, new: 12, heldOut: 0 });
    expect(alone.selfCheck?.passed).toBe(true);
    expect(alone.warnings).toContain('"Interactive Brokers U9000001" is new to your ledger, but this statement opens with existing cash and positions. Upload the earlier statements too, or the ledger will not match the broker.');
  });
  it("keeps an economic difference as a reviewable conflict, never an overwrite, and differing evidence is not stored", async () => {
    await commitImportBatch(prisma, vault, (await upload(Q1, "q1.csv")).id);
    const changed = Q1.replace('Trades,Data,Order,Stocks,USD,XMPL,"2025-01-08, 10:30:00",20,200,201,-4000,-1,', 'Trades,Data,Order,Stocks,USD,XMPL,"2025-01-08, 10:30:00",20,200,201,-4000,-2,')
      .replace("Cash Report,Data,Ending Cash,USD,2056.5,2056.5,0", "Cash Report,Data,Ending Cash,USD,2055.5,2055.5,0");
    const preview = await upload(changed, "q1-corrected.csv");
    expect(preview.counts).toMatchObject({ new: 0, duplicate: 12, conflict: 1 });
    const conflict = preview.rows.find((row) => row.disposition === "CONFLICT")!;
    expect(conflict.messages).toEqual(["amount: the ledger has -4001, the file has -4002", "fees: the ledger has 1, the file has 2"]);
    expect(preview.evidence[0]).toMatchObject({ disposition: "CONFLICT", reason: "Evidence for this account at this time is already stored and differs; it is not replaced." });

    const committed = await commitImportBatch(prisma, vault, preview.id);
    expect(committed.conflictCount).toBe(1);
    const sets = await listSnapshotSets(prisma, vault);
    expect(sets).toHaveLength(1);
    expect(sets[0].cashBalances.find((c) => c.currency === "USD")?.balance.toFixed()).toBe("2056.5");
    const holdings = await getLedgerHoldings(prisma, vault);
    expect(holdings.cash.find((c) => c.currency === "USD")?.balance.toFixed()).toBe("2056.5");
    expect((await summaryOf(preview.id)).evidence[0].result?.disposition).toBe("CONFLICT");
  });

  it("rolls back exactly what a batch added: its rows, its evidence, and the reconciliation runs that used it", async () => {
    const first = await upload(Q1, "q1.csv");
    await commitImportBatch(prisma, vault, first.id);
    const later = await upload(FEB_JUN, "feb-jun.csv");
    await commitImportBatch(prisma, vault, later.id, { acceptSelfCheckFailure: true });
    await runReconciliation(prisma, vault);
    const [q1Set, laterSet] = await listSnapshotSets(prisma, vault);

    const rolledBack = await rollbackImportBatch(prisma, vault, later.id);
    expect(rolledBack.status).toBe(ImportBatchStatus.ROLLED_BACK);
    expect(await countTransactions(prisma, vault)).toBe(13);
    expect((await listSnapshotSets(prisma, vault)).map((set) => set.id)).toEqual([q1Set.id]);
    expect(await listReconciliationRuns(prisma, vault)).toEqual([]);
    expect(laterSet.rawPayloadId).toBe((await getImportBatch(prisma, vault, later.id))!.rawPayloadId);

    // Reconciliation now uses the first statement's evidence again.
    const run = await runReconciliation(prisma, vault);
    expect(run.status).toBe("MATCHED");
    expect(new Set(run.items.map((item) => item.brokerSnapshotSetId))).toEqual(new Set([q1Set.id]));
  });

  it("refuses to roll back evidence another committed upload confirms", async () => {
    const first = await upload(Q1, "q1.csv");
    await commitImportBatch(prisma, vault, first.id);
    // The same ending positions and cash, with no rows: its evidence matches the first's.
    const lines = Q1.split("\n").filter((line) => /^(Statement|Account Information|Cash Report|Open Positions|Financial Instrument Information),/.test(line) && !line.includes("Sales Tax"));
    const positionsOnly = lines.join("\n").replace("Cash Report,Data,Starting Cash,GBP,0,0,0", "Cash Report,Data,Starting Cash,GBP,2993.2,2993.2,0").replace("Cash Report,Data,Starting Cash,USD,0,0,0", "Cash Report,Data,Starting Cash,USD,2056.5,2056.5,0");
    const second = await upload(positionsOnly, "positions.csv");
    expect(second.counts.rows).toBe(0);
    expect(second.evidence[0].disposition).toBe("DUPLICATE");
    await commitImportBatch(prisma, vault, second.id, { acceptSelfCheckFailure: true });

    await expect(rollbackImportBatch(prisma, vault, first.id)).rejects.toMatchObject({ status: 409 });
    expect(await listSnapshotSets(prisma, vault)).toHaveLength(1);
    await rollbackImportBatch(prisma, vault, second.id);
    await rollbackImportBatch(prisma, vault, first.id);
    expect(await listSnapshotSets(prisma, vault)).toEqual([]);
    expect(await countTransactions(prisma, vault)).toBe(0);
  });

  it("reads the statement's times in the zone chosen, states it, records it for replay, and warns when the account's earlier statements used another", async () => {
    const eastern = await upload(Q1, "q1.csv");
    expect(eastern.timeZone).toBe("America/New_York");
    expect((await summaryOf(eastern.id)).options.timeZone).toBe("America/New_York");
    await commitImportBatch(prisma, vault, eastern.id);

    const london = await upload(Q1, "q1-london.csv", { timeZone: "Europe/London" });
    expect(london.timeZone).toBe("Europe/London");
    expect(london.warnings).toContain(
      "This statement's times are read in Europe/London, but earlier statements of this account were read in America/New_York. A trade read in two zones can fall on different days and show as a conflict; use the zone the account's statements are written in."
    );
    // Same identities (built from the statement's text), different instants: the trades are conflicts, not new rows.
    expect(london.counts).toMatchObject({ new: 0 });
    expect(london.counts.conflict).toBeGreaterThan(0);
    const batch = (await getImportBatchWithRows(prisma, vault, london.id))!;
    const raw = (await getRawPayloadWithContent(prisma, vault, batch.rawPayloadId))!;
    expect(replayStoredUpload(raw.content, (await summaryOf(london.id)), batch.rows.map((row) => row.canonical as JsonValue)).matches).toBe(true);

    await expect(upload(Q1, "q1.csv", { timeZone: "Nowhere/Special" })).rejects.toMatchObject({ status: 400 });
  });

  it("replays a stored upload from its raw payload to exactly the staged rows", async () => {
    await commitImportBatch(prisma, vault, (await upload(Q1, "q1.csv")).id);
    const later = await upload(FEB_JUN, "later.csv");
    for (const id of [later.id]) {
      const batch = (await getImportBatchWithRows(prisma, vault, id))!;
      const raw = (await getRawPayloadWithContent(prisma, vault, batch.rawPayloadId))!;
      expect(replayStoredUpload(raw.content, readStatementSummary(batch.statement)!, batch.rows.map((row) => row.canonical))).toEqual({ matches: true, rows: 11 });
      const tampered = batch.rows.map((row, index) => (index === 0 ? ({ ...(row.canonical as object), amount: "999" } as JsonValue) : row.canonical));
      expect(replayStoredUpload(raw.content, readStatementSummary(batch.statement)!, tampered).matches).toBe(false);
    }
  });

  it("refuses a file it cannot read after storing it, and marks the stored file FAILED", async () => {
    const broken = Q1.replace('Statement,Data,Period,"January 1, 2025 - March 31, 2025"', "Statement,Data,Period,sometime - later");
    await expect(upload(broken, "broken.csv")).rejects.toMatchObject({ status: 400, message: 'Statement period: "sometime" is not a date' });
    const raws = await prisma.rawPayload.findMany({ where: { userId: vault.userId }, select: { replayStatus: true } });
    expect(raws).toEqual([{ replayStatus: ReplayStatus.FAILED }]);
    expect(await prisma.importBatch.count({ where: { userId: vault.userId } })).toBe(0);
  });
});

describe("uploading a file that does not name its account", () => {
  it("creates the chosen new account, then finds it again when chosen by id", async () => {
    const first = await upload(T212, "t212.csv", { account: { mode: "new", name: "My ISA", currency: "GBP", accountType: "ISA" } });
    expect(first.format.id).toBe("trading212-csv");
    expect(first.accounts).toMatchObject([{ name: "My ISA", institution: "trading212", status: "new" }]);
    expect(first.counts).toMatchObject({ rows: 7, new: 7, heldOut: 2 });
    expect(first.selfCheck).toBeNull();
    expect(first.evidence).toEqual([]);
    await commitImportBatch(prisma, vault, first.id);
    const [account] = await listAccounts(prisma, vault);
    expect(account).toMatchObject({ name: "My ISA", institutionSlug: "trading212", accountType: "ISA", currency: "GBP" });
    expect(account.durableKey).toMatch(/^trading212:upload:[0-9a-f-]{36}$/);

    const again = await upload(T212, "t212-again.csv", { account: { mode: "existing", accountId: account.id } });
    expect(again.accounts).toMatchObject([{ status: "existing", accountId: account.id }]);
    expect(again.counts).toMatchObject({ new: 0, duplicate: 7 });
  });

  it("warns when the file's rows already sit in another account, so a wrong choice never doubles the ledger silently", async () => {
    await commitImportBatch(prisma, vault, (await upload(T212, "t212.csv", { account: { mode: "new", name: "My ISA", currency: "GBP" } })).id);
    const elsewhere = await upload(T212, "t212.csv", { account: { mode: "new", name: "Second ISA", currency: "GBP" } });
    expect(elsewhere.counts.new).toBe(7);
    expect(elsewhere.warnings).toContain('6 of this file\'s rows are already in your account "My ISA". If the file belongs to that account, choose it instead; importing here would count those rows twice.');
  });

  it("matches a new account with an account number to the account already holding that number", async () => {
    const generic = "Date,Action,Amount,Currency,Reference\n2025-01-02,Deposit,100,GBP,R-1\n";
    await commitImportBatch(prisma, vault, (await upload(generic, "a.csv", { account: { mode: "new", institutionSlug: "manual", name: "Cash", currency: "GBP", accountNumber: "ACC-77" } })).id);
    const second = await upload("Date,Action,Amount,Currency,Reference\n2025-01-03,Deposit,50,GBP,R-2\n", "b.csv", { account: { mode: "new", institutionSlug: "manual", name: "Cash", currency: "GBP", accountNumber: "ACC-77" } });
    expect(second.accounts).toMatchObject([{ status: "existing" }]);
    await commitImportBatch(prisma, vault, second.id);
    expect(await listAccounts(prisma, vault)).toHaveLength(1);
  });

  it("refuses a Trading 212 export for an account at another broker, and a file without an account choice, before storing anything", async () => {
    await commitImportBatch(prisma, vault, (await upload("Date,Action,Amount,Currency\n2025-01-02,Deposit,100,GBP\n", "a.csv", { account: { mode: "new", institutionSlug: "manual", name: "Cash", currency: "GBP" } })).id);
    const [other] = await listAccounts(prisma, vault);
    await expect(upload(T212, "t212.csv", { account: { mode: "existing", accountId: other.id } })).rejects.toMatchObject({ status: 400 });
    await expect(upload(T212, "t212.csv")).rejects.toMatchObject({ status: 400, message: "Choose the account this file belongs to." });
    await expect(upload("just some text", "notes.txt", { account: { mode: "existing", accountId: other.id } })).rejects.toMatchObject({ status: 400 });
    expect(await prisma.rawPayload.count({ where: { userId: vault.userId } })).toBe(1);
  });
});

describe("bounding a file's lines and rows before it is stored (review 2, finding 1)", () => {
  const account = { mode: "new" as const, institutionSlug: "manual", name: "Bounded", currency: "GBP" };

  it("refuses 16 MiB of two-byte lines quickly, without exhausting memory, storing nothing", async () => {
    const content = inflateUpload(gzipSync(Buffer.from("Date,Action,Amount\n" + "x\n".repeat(8 * 1024 * 1024 - 10), "utf8")));
    const heap = process.memoryUsage().heapUsed;
    const started = performance.now();
    await expect(upload(content, "lines.csv", { account })).rejects.toMatchObject({ status: 413, message: expect.stringContaining("more than 200,000 lines") });
    expect(performance.now() - started).toBeLessThan(2000);
    expect(process.memoryUsage().heapUsed - heap).toBeLessThan(64 * 1024 * 1024);
    expect(await prisma.rawPayload.count({ where: { userId: vault.userId } })).toBe(0);
  });

  it("refuses a file over the row limit before storing it", async () => {
    const lines = ["Date,Action,Amount,Currency"];
    for (let i = 0; i <= 20_000; i += 1) lines.push(`2025-01-01,Deposit,${i + 1},GBP`);
    await expect(upload(lines.join("\n"), "rows.csv", { account })).rejects.toMatchObject({ status: 413, message: "The file has more than 20,000 rows. Export a shorter period and upload each file separately." });
    expect(await prisma.rawPayload.count({ where: { userId: vault.userId } })).toBe(0);
  });
});

describe("one ticker, two identifiers, two users: the shared catalogue (review 2, finding 2)", () => {
  const generic = (isin: string | null) =>
    ["Date,Action,Symbol,ISIN,Quantity,Price,Amount,Currency,Reference", `2025-01-03,Buy,ZZPROBE,${isin ?? ""},2,10,20.00,GBP,Z-1`].join("\n");
  const account = { mode: "new" as const, institutionSlug: "manual", name: "Probe", currency: "GBP" };

  it("creates a second instrument for an identifier the catalogue does not know, and leaves the symbol with the first", async () => {
    const userA = vault;
    await commitImportBatch(prisma, userA, (await upload(generic("XS0ZZPROBE11"), "a.csv", { account })).id);

    vault = await freshUser();
    const preview = await upload(generic("XS0ZZPROBE29"), "b.csv", { account });
    expect(preview.counts).toMatchObject({ new: 1, conflict: 0 });
    const committed = await commitImportBatch(prisma, vault, preview.id);
    expect(committed.insertedCount).toBe(1);

    const instruments = await prisma.instrument.findMany({ where: { symbol: "ZZPROBE" }, include: { aliases: true }, orderBy: { isin: "asc" } });
    expect(instruments.map((i) => i.isin)).toEqual(["XS0ZZPROBE11", "XS0ZZPROBE29"]);
    const symbolAlias = (i: (typeof instruments)[number]) => i.aliases.some((a) => a.source === "canonical" && a.aliasType === "symbol" && a.aliasValue === "ZZPROBE");
    expect(instruments.map(symbolAlias)).toEqual([true, false]);

    // A symbol-only file cannot say which of the two it means: its commit is refused, naming the
    // ticker and asking for the ISIN, rather than given to the symbol's first holder (review finding 1).
    vault = await freshUser();
    const symbolOnly = await upload(generic(null), "c.csv", { account });
    await expect(commitImportBatch(prisma, vault, symbolOnly.id)).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/ticker ZZPROBE .*needs its ISIN/)
    });
    expect(await prisma.instrument.count({ where: { symbol: "ZZPROBE" } })).toBe(2);
    expect(await listLedger(prisma, vault)).toEqual([]);
  });

  it("refuses one file that names a ticker alone and also teaches the catalogue that the ticker is shared", async () => {
    const first = ["Date,Action,Symbol,ISIN,Quantity,Price,Amount,Currency,Reference", "2025-01-03,Buy,ZZMIXED,XS0ZZMIXED12,2,10,20.00,GBP,Z-1"].join("\n");
    await commitImportBatch(prisma, vault, (await upload(first, "a.csv", { account })).id);

    // The second row's security is resolved first (a commit resolves its trades' lines by ISIN
    // before its rows), which makes the ticker shared; the rows that name the ticker alone then
    // cannot say which of the two they mean, and this user's ledger holds neither.
    vault = await freshUser();
    const mixed = [
      "Date,Action,Symbol,ISIN,Quantity,Price,Amount,Currency,Reference",
      "2025-02-03,Buy,ZZMIXED,,1,10,10.00,GBP,M-1",
      "2025-02-04,Buy,ZZMIXED,XS0ZZMIXED20,1,10,10.00,GBP,M-2",
      "2025-02-05,Buy,ZZMIXED,,1,10,10.00,GBP,M-3"
    ].join("\n");
    const preview = await upload(mixed, "mixed.csv", { account });
    await expect(commitImportBatch(prisma, vault, preview.id)).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/ticker ZZMIXED .*needs its ISIN/)
    });
    // Nothing of the file was written: no row, no second instrument, no marker for the ticker.
    expect(await listLedger(prisma, vault)).toEqual([]);
    expect(await prisma.instrument.count({ where: { symbol: "ZZMIXED" } })).toBe(1);
    expect(await prisma.instrumentAlias.count({ where: { aliasType: "symbol-shared", aliasValue: { startsWith: "ZZMIXED" } } })).toBe(0);
  });

  it("keeps a user's ticker-only rows on the instrument their own ledger holds, whatever another user imports later", async () => {
    const row = (isin: string | null, reference: string, date = "2025-01-03") =>
      ["Date,Action,Symbol,ISIN,Quantity,Price,Amount,Currency,Reference", `${date},Buy,ZZOWNED,${isin ?? ""},1,10,10.00,GBP,${reference}`].join("\n");
    const commit = async (who: VaultContext, content: string, name: string) => {
      vault = who;
      const preview = await upload(content, `${name}.csv`, { account: { ...account, name } });
      return commitImportBatch(prisma, who, preview.id);
    };
    const instrumentsOf = async (who: VaultContext) => [...new Set((await listLedger(prisma, who)).map((tx) => tx.instrumentId))];

    // The first user knows the share by its ticker alone; the second names another security by the same ticker.
    const first = vault;
    await commit(first, row(null, "A-1"), "First");
    const [firstInstrument] = await instrumentsOf(first);
    const second = await freshUser();
    await commit(second, row("XS0ZZOWNED14", "B-1"), "Second");
    const [secondInstrument] = await instrumentsOf(second);
    expect(secondInstrument).not.toBe(firstInstrument);
    expect(await prisma.instrumentAlias.count({ where: { aliasType: "symbol-shared", aliasValue: { startsWith: "ZZOWNED|" } } })).toBe(1);

    // Each user's later ticker-only file goes where that user's ledger already is; a preview says the same.
    vault = first;
    const again = await upload(row(null, "A-2", "2025-02-03"), "first-again.csv", { account: { ...account, name: "First again" } });
    expect(again.counts).toMatchObject({ new: 1, conflict: 0 });
    expect((await commitImportBatch(prisma, first, again.id)).insertedCount).toBe(1);
    expect(await instrumentsOf(first)).toEqual([firstInstrument]);
    expect((await commit(second, row(null, "B-2", "2025-02-03"), "Second again")).insertedCount).toBe(1);
    expect(await instrumentsOf(second)).toEqual([secondInstrument]);
    // The ticker stays with its first holder, and nothing more was marked.
    expect(await prisma.instrumentAlias.count({ where: { aliasType: "symbol", aliasValue: "ZZOWNED" } })).toBe(1);
    expect(await prisma.instrumentAlias.count({ where: { aliasType: "symbol-shared", aliasValue: { startsWith: "ZZOWNED|" } } })).toBe(1);

    // A file that names the user's own instrument by its ISIN and by the ticker alone commits whole:
    // the ticker was shared before it, and the ledger still holds one of its instruments afterwards.
    const paired = ["Date,Action,Symbol,ISIN,Quantity,Price,Amount,Currency,Reference", "2025-02-10,Buy,ZZOWNED,XS0ZZOWNED14,1,10,10.00,GBP,B-3", "2025-02-11,Buy,ZZOWNED,,1,10,10.00,GBP,B-4"].join("\n");
    expect((await commit(second, paired, "Second paired")).insertedCount).toBe(2);
    expect(await instrumentsOf(second)).toEqual([secondInstrument]);

    // A user who holds neither cannot say which is meant, and neither can one who holds both.
    const third = await freshUser();
    await expect(commit(third, row(null, "C-1"), "Third")).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/ticker ZZOWNED .*needs its ISIN/) });
    expect(await listLedger(prisma, third)).toEqual([]);
    await commit(first, row("XS0ZZOWNED14", "A-3", "2025-03-03"), "First both");
    expect((await instrumentsOf(first)).sort()).toEqual([firstInstrument, secondInstrument].sort());
    await expect(commit(first, row(null, "A-4", "2025-04-03"), "First refused")).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/ticker ZZOWNED .*needs its ISIN/) });
    expect(await instrumentsOf(first)).toHaveLength(2);
    // The rows already stored are still the same rows: the first file again is a duplicate, not a conflict.
    const firstRow = (await listLedger(prisma, first)).find((tx) => tx.tradeDate.toISOString().startsWith("2025-01-03"))!;
    const replay = await upload(row(null, "A-1"), "first-replay.csv", { account: { mode: "existing", accountId: firstRow.accountId } });
    expect(replay.counts).toMatchObject({ new: 0, duplicate: 1, conflict: 0 });
    expect(await commitImportBatch(prisma, first, replay.id)).toMatchObject({ insertedCount: 0, duplicateCount: 1, conflictCount: 0 });
  });

  it("refuses the file that makes a ticker shared and names it alone, even from a user whose ledger already holds the ticker's instrument", async () => {
    const header = "Date,Action,Symbol,ISIN,Quantity,Price,Amount,Currency,Reference";
    // The user's ledger knows the share by its ticker alone.
    await commitImportBatch(prisma, vault, (await upload([header, "2025-01-03,Buy,ZZMIXED,,2,10,20.00,GBP,H-1"].join("\n"), "held.csv", { account })).id);
    const [held] = [...new Set((await listLedger(prisma, vault)).map((tx) => tx.instrumentId))];

    // One file that names the ticker alone and also gives it to a second security: once committed
    // the ledger would hold both, and the ticker-only rows could not be told apart again.
    const mixed = [header, "2025-02-03,Buy,ZZMIXED,,1,10,10.00,GBP,H-2", "2025-02-04,Buy,ZZMIXED,XS0ZZMIXED20,1,10,10.00,GBP,H-3"].join("\n");
    const preview = await upload(mixed, "mixed.csv", { account });
    await expect(commitImportBatch(prisma, vault, preview.id)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/ticker ZZMIXED .*needs its ISIN/) });
    expect((await listLedger(prisma, vault)).map((tx) => tx.instrumentId)).toEqual([held]);
    expect(await prisma.instrument.count({ where: { symbol: "ZZMIXED" } })).toBe(1);
    expect(await prisma.instrumentAlias.count({ where: { aliasType: "symbol-shared", aliasValue: { startsWith: "ZZMIXED" } } })).toBe(0);

    // The two apart are fine: the second security by its ISIN, and then the ticker alone is refused.
    await commitImportBatch(prisma, vault, (await upload([header, "2025-02-04,Buy,ZZMIXED,XS0ZZMIXED20,1,10,10.00,GBP,H-3"].join("\n"), "second.csv", { account })).id);
    expect(new Set((await listLedger(prisma, vault)).map((tx) => tx.instrumentId)).size).toBe(2);
  });

  it("puts a dividend that comes before its line's first trade in the file on that line, not on the line of the ISIN the user already holds", async () => {
    const header = "Date,Action,Symbol,ISIN,Quantity,Price,Amount,Currency,Reference";
    // The user's ledger holds the dollar line of the security.
    await commitImportBatch(prisma, vault, (await upload([header, "2025-01-03,Buy,ZZLINEB,XS0ZZLINES18,1,10,10.00,USD,L-1"].join("\n"), "dollar.csv", { account })).id);
    const [{ instrumentId: dollarLine, accountId }] = await listLedger(prisma, vault);
    const existing = { account: { mode: "existing" as const, accountId } };

    // The same user's next file: a distribution of the sterling line paid in dollars, then the
    // purchase that says the line trades in pounds. The ticker names the line, not what the user holds.
    const file = [header, "2025-02-03,Dividend,ZZLINEA,XS0ZZLINES18,,,1.00,USD,L-2", "2025-02-04,Buy,ZZLINEA,XS0ZZLINES18,1,10,10.00,GBP,L-3"].join("\n");
    const committed = await commitImportBatch(prisma, vault, (await upload(file, "sterling.csv", existing)).id);
    expect(committed).toMatchObject({ insertedCount: 2, conflictCount: 0 });
    const byReference = new Map((await listLedger(prisma, vault)).map((tx) => [tx.tradeDate.toISOString().slice(0, 10), tx.instrumentId]));
    expect(byReference.get("2025-01-03")).toBe(dollarLine);
    expect(byReference.get("2025-02-03")).toBe(byReference.get("2025-02-04"));
    expect(byReference.get("2025-02-04")).not.toBe(dollarLine);
    expect(await prisma.instrument.findMany({ where: { isin: "XS0ZZLINES18" }, select: { symbol: true, currency: true }, orderBy: { symbol: "asc" } })).toEqual([
      { symbol: "ZZLINEA", currency: "GBP" },
      { symbol: "ZZLINEB", currency: "USD" }
    ]);
    // The same file again adds nothing, in the preview and at commit, now that the ledger holds both lines.
    const again = await upload(file, "sterling-again.csv", existing);
    expect(again.counts).toMatchObject({ new: 0, duplicate: 2, conflict: 0 });
    expect(await commitImportBatch(prisma, vault, again.id)).toMatchObject({ insertedCount: 0, duplicateCount: 2, conflictCount: 0 });
    // So does a file of the dollar line's own distribution.
    const dollarFile = [header, "2025-03-03,Dividend,ZZLINEB,XS0ZZLINES18,,,1.00,USD,L-4"].join("\n");
    await commitImportBatch(prisma, vault, (await upload(dollarFile, "dollar-dividend.csv", existing)).id);
    expect((await listLedger(prisma, vault)).find((tx) => tx.tradeDate.toISOString().startsWith("2025-03-03"))?.instrumentId).toBe(dollarLine);
  });

  it("refuses a file that names a ticker with an ISIN for one instrument and alone for another, which would split one holding in two", async () => {
    const header = "Date,Action,Symbol,ISIN,Quantity,Price,Amount,Currency,Reference";
    // Another user's ledger knows the security under another ticker.
    await commitImportBatch(prisma, vault, (await upload([header, "2025-01-03,Buy,ZZSPLITB,XS0ZZSPLIT19,1,10,10.00,USD,S-1"].join("\n"), "known.csv", { account })).id);

    // A distribution under a new ticker with the ISIN goes to the security's one line by default
    // and attaches nothing; the sale under that ticker alone would then make a new instrument.
    vault = await freshUser();
    const split = [header, "2025-02-03,Dividend,ZZSPLITA,XS0ZZSPLIT19,,,1.00,USD,S-2", "2025-02-04,Sell,ZZSPLITA,,1,10,10.00,USD,S-3"].join("\n");
    await expect(commitImportBatch(prisma, vault, (await upload(split, "split.csv", { account })).id)).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/ticker ZZSPLITA is named in this import with an identifier.*need their ISIN/)
    });
    expect(await listLedger(prisma, vault)).toEqual([]);
    expect(await prisma.instrument.count({ where: { symbol: "ZZSPLITA" } })).toBe(0);
    // With the ISIN on both rows the file commits, on one instrument.
    const whole = [header, "2025-02-03,Dividend,ZZSPLITA,XS0ZZSPLIT19,,,1.00,USD,S-2", "2025-02-04,Sell,ZZSPLITA,XS0ZZSPLIT19,1,10,10.00,USD,S-3"].join("\n");
    expect(await commitImportBatch(prisma, vault, (await upload(whole, "whole.csv", { account })).id)).toMatchObject({ insertedCount: 2 });
    expect(new Set((await listLedger(prisma, vault)).map((tx) => tx.instrumentId)).size).toBe(1);
  });

  it("refuses the split when the row that names the ticker with its ISIN is already in the ledger and the file repeats it", async () => {
    const header = "Date,Action,Symbol,ISIN,Quantity,Price,Amount,Currency,Reference";
    // Another user's ledger knows the security under another ticker.
    await commitImportBatch(prisma, vault, (await upload([header, "2025-01-03,Buy,ZZOVLAPB,XS0ZZOVLAP17,1,10,10.00,USD,O-1"].join("\n"), "known.csv", { account })).id);

    // This user's first export: a distribution under a new ticker, with the ISIN.
    vault = await freshUser();
    const dividend = "2025-02-03,Dividend,ZZOVLAPA,XS0ZZOVLAP17,,,1.00,USD,O-2";
    await commitImportBatch(prisma, vault, (await upload([header, dividend].join("\n"), "first.csv", { account })).id);
    const [{ accountId, instrumentId }] = await listLedger(prisma, vault);
    const existing = { account: { mode: "existing" as const, accountId } };

    // The next export repeats that row and adds a sale under the ticker alone: the sale would make
    // a second instrument for the one holding, although the file itself gives the ticker its ISIN.
    const cumulative = [header, dividend, "2025-02-04,Sell,ZZOVLAPA,,1,10,10.00,USD,O-3"].join("\n");
    await expect(commitImportBatch(prisma, vault, (await upload(cumulative, "cumulative.csv", existing)).id)).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/ticker ZZOVLAPA is named in this import with an identifier.*need their ISIN/)
    });
    expect((await listLedger(prisma, vault)).map((tx) => tx.instrumentId)).toEqual([instrumentId]);
    expect(await prisma.instrument.count({ where: { symbol: "ZZOVLAPA" } })).toBe(0);
  });

  it("keeps a distribution on the line its user holds when another user's import attaches its ticker to a sibling line", async () => {
    const header = "Date,Action,Symbol,ISIN,Quantity,Price,Amount,Currency,Reference";
    const isin = "XS0ZZKEEPS11";
    // Another user trades the dollar line.
    const other = vault;
    await commitImportBatch(prisma, other, (await upload([header, `2025-01-03,Buy,ZZKEEPA,${isin},1,10,10.00,USD,K-1`].join("\n"), "dollar.csv", { account })).id);
    const [{ instrumentId: dollarLine, accountId: otherAccount }] = await listLedger(prisma, other);

    // This user holds only the sterling line, and is paid a distribution under a ticker no line is known by.
    vault = await freshUser();
    await commitImportBatch(prisma, vault, (await upload([header, `2025-01-06,Buy,ZZKEEPB,${isin},1,10,10.00,GBP,K-2`].join("\n"), "sterling.csv", { account })).id);
    const [{ instrumentId: sterlingLine, accountId }] = await listLedger(prisma, vault);
    expect(sterlingLine).not.toBe(dollarLine);
    const existing = { account: { mode: "existing" as const, accountId } };
    const paid = [header, `2025-02-03,Dividend,ZZKEEPX,${isin},,,1.00,USD,K-3`].join("\n");
    await commitImportBatch(prisma, vault, (await upload(paid, "paid.csv", existing)).id);
    const lineOn = async (day: string) => (await listLedger(prisma, vault)).find((tx) => tx.tradeDate.toISOString().startsWith(day))?.instrumentId;
    expect(await lineOn("2025-02-03")).toBe(sterlingLine);

    // The other user then trades the dollar line under that ticker, which attaches it there.
    const mine = vault;
    vault = other;
    await commitImportBatch(prisma, other, (await upload([header, `2025-02-10,Buy,ZZKEEPX,${isin},1,10,10.00,USD,K-4`].join("\n"), "dollar-again.csv", { account: { mode: "existing", accountId: otherAccount } })).id);
    vault = mine;
    expect(await prisma.instrumentAlias.count({ where: { instrumentId: dollarLine as string, source: "canonical", aliasType: "symbol", aliasValue: "ZZKEEPX" } })).toBe(1);

    // Nothing changed for this user: the same file is the same row, and the next distribution goes where the last did.
    const again = await upload(paid, "paid-again.csv", existing);
    expect(again.counts).toMatchObject({ new: 0, duplicate: 1, conflict: 0 });
    expect(await commitImportBatch(prisma, vault, again.id)).toMatchObject({ insertedCount: 0, duplicateCount: 1, conflictCount: 0 });
    await commitImportBatch(prisma, vault, (await upload([header, `2025-03-03,Dividend,ZZKEEPX,${isin},,,1.00,USD,K-5`].join("\n"), "next.csv", existing)).id);
    expect(await lineOn("2025-03-03")).toBe(sterlingLine);
  });

  it("stores a distribution of a security the user holds one line of, in a file that buys its older line, where the same file finds it again", async () => {
    const header = "Date,Action,Symbol,ISIN,Quantity,Price,Amount,Currency,Reference";
    const isin = "XS0ZZSIBLG10";
    // The older, dollar line is another user's.
    await commitImportBatch(prisma, vault, (await upload([header, `2025-01-03,Buy,ZZSIBA,${isin},1,10,10.00,USD,G-1`].join("\n"), "older.csv", { account })).id);
    // This user holds only the newer, sterling line.
    vault = await freshUser();
    await commitImportBatch(prisma, vault, (await upload([header, `2025-01-06,Buy,ZZSIBB,${isin},1,10,10.00,GBP,G-2`].join("\n"), "newer.csv", { account })).id);
    const [{ accountId }] = await listLedger(prisma, vault);
    const existing = { account: { mode: "existing" as const, accountId } };

    // A distribution under a ticker of neither line, and the user's first purchase of the older line.
    const file = [header, `2025-02-03,Dividend,ZZSIBX,${isin},,,1.00,USD,G-3`, `2025-02-04,Buy,ZZSIBA,${isin},1,10,10.00,USD,G-4`].join("\n");
    expect(await commitImportBatch(prisma, vault, (await upload(file, "both.csv", existing)).id)).toMatchObject({ insertedCount: 2, conflictCount: 0 });
    const before = (await listLedger(prisma, vault)).map((tx) => [tx.externalId, tx.instrumentId]);
    // The ledger now holds both lines; the file must still be the rows it stored.
    const again = await upload(file, "both-again.csv", existing);
    expect(again.counts).toMatchObject({ new: 0, duplicate: 2, conflict: 0 });
    expect(await commitImportBatch(prisma, vault, again.id)).toMatchObject({ insertedCount: 0, duplicateCount: 2, conflictCount: 0 });
    expect((await listLedger(prisma, vault)).map((tx) => [tx.externalId, tx.instrumentId])).toEqual(before);
  });

  it("takes an unchanged row for the stored one after the user's holdings changed, shows a corrected ticker as a conflict, and still refuses a split", async () => {
    const header = "Date,Action,Symbol,ISIN,Quantity,Price,Amount,Currency,Reference";
    const isin = "XS0ZZFIXED11";
    // The older, dollar line is another user's.
    await commitImportBatch(prisma, vault, (await upload([header, `2025-01-03,Buy,ZZFIXA,${isin},1,10,10.00,USD,F-1`].join("\n"), "older.csv", { account })).id);
    // This user holds only the newer, sterling line, and is paid under a ticker no line is known by.
    vault = await freshUser();
    await commitImportBatch(prisma, vault, (await upload([header, `2025-01-06,Buy,ZZFIXB,${isin},1,10,10.00,GBP,F-2`].join("\n"), "newer.csv", { account })).id);
    const [{ accountId, instrumentId: sterlingLine }] = await listLedger(prisma, vault);
    const existing = { account: { mode: "existing" as const, accountId } };
    const paid = `2025-02-03,Dividend,ZZFIXX,${isin},,,1.00,USD,F-3`;
    await commitImportBatch(prisma, vault, (await upload([header, paid].join("\n"), "paid.csv", existing)).id);
    const lineOf = async (reference: string) => (await listLedger(prisma, vault)).find((tx) => tx.externalId === reference)?.instrumentId;
    expect(await lineOf("F-3")).toBe(sterlingLine);

    // A cumulative export: the same distribution, the user's first purchase of the older line,
    // and a sale under the distribution's ticker alone. The catalogue would now put the
    // distribution on the older line (the user holds both), but the file states what it stated,
    // so it is the stored row; and the sale would make a third instrument for the holding.
    const buysOlder = `2025-02-10,Buy,ZZFIXA,${isin},1,10,10.00,USD,F-4`;
    const split = [header, paid, buysOlder, "2025-02-11,Sell,ZZFIXX,,1,10,10.00,USD,F-5"].join("\n");
    await expect(commitImportBatch(prisma, vault, (await upload(split, "split.csv", existing)).id)).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/ticker ZZFIXX is named in this import with an identifier.*need their ISIN/)
    });
    expect(await prisma.instrument.count({ where: { symbol: "ZZFIXX" } })).toBe(0);
    // Without the sale it commits: the distribution is a duplicate where it was stored.
    const cumulative = await upload([header, paid, buysOlder].join("\n"), "cumulative.csv", existing);
    expect(cumulative.counts).toMatchObject({ new: 1, duplicate: 1, conflict: 0 });
    expect(await commitImportBatch(prisma, vault, cumulative.id)).toMatchObject({ insertedCount: 1, duplicateCount: 1, conflictCount: 0 });
    expect(await lineOf("F-3")).toBe(sterlingLine);
    const olderLine = await lineOf("F-4");
    expect(olderLine).not.toBe(sterlingLine);

    // A corrected export gives the distribution the older line's ticker: the file changed, so
    // this is a conflict to review, never silently the stored row.
    const corrected = await upload([header, `2025-02-03,Dividend,ZZFIXA,${isin},,,1.00,USD,F-3`].join("\n"), "corrected.csv", existing);
    expect(corrected.counts).toMatchObject({ new: 0, duplicate: 0, conflict: 1 });
    expect(await commitImportBatch(prisma, vault, corrected.id)).toMatchObject({ insertedCount: 0, duplicateCount: 0, conflictCount: 1 });
    expect(await lineOf("F-3")).toBe(sterlingLine);
  });

  it("commits a file that names a sibling line's ticker with the ISIN on one row and alone on another", async () => {
    const header = "Date,Action,Symbol,ISIN,Quantity,Price,Amount,Currency,Reference";
    const isin = "XS0ZZMIXID18";
    // Another user's ledger gives the security a second, dollar line under its own ticker.
    await commitImportBatch(prisma, vault, (await upload([header, `2025-01-03,Buy,ZZMIXB,${isin},1,10,10.00,USD,M-1`].join("\n"), "dollar.csv", { account })).id);
    const [{ instrumentId: dollarLine }] = await listLedger(prisma, vault);
    // This user holds the sterling line.
    vault = await freshUser();
    await commitImportBatch(prisma, vault, (await upload([header, `2025-01-06,Buy,ZZMIXA,${isin},1,10,10.00,GBP,M-2`].join("\n"), "sterling.csv", { account })).id);
    const [{ accountId, instrumentId: sterlingLine }] = await listLedger(prisma, vault);
    const existing = { account: { mode: "existing" as const, accountId } };

    // A distribution under the dollar line's ticker with the ISIN, and a purchase under that
    // ticker alone: the distribution stays on the line the user holds, the purchase is the
    // ticker's line, and both are lines of one security, so nothing is split or refused.
    const file = [header, `2025-02-03,Dividend,ZZMIXB,${isin},,,1.00,USD,M-3`, "2025-02-04,Buy,ZZMIXB,,1,10,10.00,USD,M-4"].join("\n");
    expect(await commitImportBatch(prisma, vault, (await upload(file, "mixed.csv", existing)).id)).toMatchObject({ insertedCount: 2, conflictCount: 0 });
    const stored = new Map((await listLedger(prisma, vault)).map((tx) => [tx.externalId, tx.instrumentId]));
    expect(stored.get("M-3")).toBe(sterlingLine);
    expect(stored.get("M-4")).toBe(dollarLine);
    const again = await upload(file, "mixed-again.csv", existing);
    expect(again.counts).toMatchObject({ new: 0, duplicate: 2, conflict: 0 });
    expect(await commitImportBatch(prisma, vault, again.id)).toMatchObject({ insertedCount: 0, duplicateCount: 2, conflictCount: 0 });
  });

});

describe("the evidence rule", () => {
  /** A staged batch on a fresh CSV payload, with the given summary's evidence. */
  async function stage(evidence: StatementSummary["evidence"], content = "synthetic statement") {
    const raw = await storeRawPayload({ prisma, vault, kind: RawPayloadKind.CSV_TEXT, provider: "rule-test", content });
    const summary: StatementSummary = {
      version: STATEMENT_SUMMARY_VERSION,
      format: "generic-csv",
      options: { account: null, accountType: null },
      period: null,
      accounts: [],
      heldOut: [],
      notes: [],
      warnings: [],
      selfCheck: null,
      evidence
    };
    const batch = await createImportPreview({ prisma, vault, rawPayloadId: raw.id, provider: "rule-test", source: TransactionSource.CSV, transactions: [], statement: summary as unknown as JsonValue });
    return { raw, batch };
  }
  const evidenceFor = (durableKey: string, asOf: string, balance: string): StatementSummary["evidence"][number] => ({
    accountKey: `rule-broker:${durableKey}`,
    account: { institutionSlug: "rule-broker", durableKey, name: `Rule ${durableKey}`, currency: "GBP" },
    asOf,
    positions: [],
    cash: [{ currency: "GBP", balance }],
    preview: { disposition: "NEW" }
  });

  it("lets one statement payload back its one batch and one snapshot set per account and as-of time", async () => {
    const { raw, batch } = await stage([
      evidenceFor("A", "2025-03-31T23:00:00.000Z", "10"),
      evidenceFor("A", "2025-06-30T23:00:00.000Z", "20"),
      evidenceFor("B", "2025-06-30T23:00:00.000Z", "30")
    ]);
    await commitImportBatch(prisma, vault, batch.id);
    const sets = await listSnapshotSets(prisma, vault);
    expect(sets).toHaveLength(3);
    expect(new Set(sets.map((set) => set.rawPayloadId))).toEqual(new Set([raw.id]));
    expect(sets.map((set) => [set.asOf.toISOString(), set.cashBalances[0].balance.toFixed()])).toEqual([
      ["2025-03-31T23:00:00.000Z", "10"],
      ["2025-06-30T23:00:00.000Z", "20"],
      ["2025-06-30T23:00:00.000Z", "30"]
    ]);
    expect(new Set(sets.map((set) => set.accountId)).size).toBe(2);
    expect(await prisma.importBatch.count({ where: { rawPayloadId: raw.id } })).toBe(1);

    await rollbackImportBatch(prisma, vault, batch.id);
    expect(await listSnapshotSets(prisma, vault)).toEqual([]);
  });

  it("still refuses a statement payload as manual evidence, while staged and after its commit", async () => {
    const first = await stage([evidenceFor("A", "2025-03-31T23:00:00.000Z", "10")]);
    await commitImportBatch(prisma, vault, first.batch.id);
    const accountId = (await findAccountByKey(prisma, vault, "rule-broker:A"))!.id;
    const manual = (rawPayloadId: string) =>
      storeBrokerSnapshots({ prisma, vault, rawPayloadId, provider: "rule-test", source: TransactionSource.CSV, accountId, asOf: new Date("2025-04-01T00:00:00Z"), positionsComplete: false, cashComplete: true, positions: [], cashBalances: [{ currency: "GBP", balance: "1" }] });
    const second = await stage([evidenceFor("A", "2025-06-30T23:00:00.000Z", "20")], "a later synthetic statement");
    await expect(manual(second.raw.id)).rejects.toMatchObject({ status: 409, message: "Import payloads cannot be used as broker snapshots" });
    await commitImportBatch(prisma, vault, second.batch.id);
    await expect(manual(second.raw.id)).rejects.toMatchObject({ status: 409, message: "Import payloads cannot be used as broker snapshots" });
    await expect(manual(first.raw.id)).rejects.toMatchObject({ status: 409, message: "Import payloads cannot be used as broker snapshots" });
    expect(await listSnapshotSets(prisma, vault)).toHaveLength(2);
  });

  it("refuses statement evidence outside its batch's commit, from another batch's payload, or from a manual payload", async () => {
    const { raw, batch } = await stage([evidenceFor("A", "2025-03-31T23:00:00.000Z", "10")]);
    await commitImportBatch(prisma, vault, batch.id);
    const accountId = (await findAccountByKey(prisma, vault, "rule-broker:A"))!.id;
    const write = (params: { importBatchId: string; rawPayloadId: string; source?: TransactionSource; asOf?: string }) =>
      prisma.$transaction((tx) =>
        storeStatementEvidence(tx, vault, {
          importBatchId: params.importBatchId,
          rawPayloadId: params.rawPayloadId,
          source: params.source ?? TransactionSource.CSV,
          accountId,
          asOf: new Date(params.asOf ?? "2025-09-30T23:00:00Z"),
          positionsComplete: false,
          cashComplete: true,
          positions: [],
          cashBalances: [{ currency: "GBP", balance: "1" }]
        })
      );
    // After commit: the batch is no longer staged.
    await expect(write({ importBatchId: batch.id, rawPayloadId: raw.id })).rejects.toMatchObject({ status: 409, message: "Statement evidence is stored only while its batch is committed" });
    // Another staged batch's id with this payload.
    const other = await stage([], "another synthetic statement");
    await expect(write({ importBatchId: other.batch.id, rawPayloadId: raw.id })).rejects.toMatchObject({ status: 409, message: "Statement evidence must come from the payload of the batch being committed" });
    // A manual-evidence payload backs only evidence: it has no batch.
    const manualRaw = await storeRawPayload({ prisma, vault, kind: RawPayloadKind.MANUAL_JSON, provider: "manual", content: "{}" });
    await expect(write({ importBatchId: other.batch.id, rawPayloadId: manualRaw.id, source: TransactionSource.MANUAL })).rejects.toMatchObject({ status: 409 });
    // A manual payload cannot back an import batch once it has been processed as evidence.
    await storeBrokerSnapshots({ prisma, vault, rawPayloadId: manualRaw.id, provider: "manual", source: TransactionSource.MANUAL, accountId, asOf: new Date("2025-04-02T00:00:00Z"), positionsComplete: false, cashComplete: true, positions: [], cashBalances: [{ currency: "GBP", balance: "1" }] });
    await expect(createImportPreview({ prisma, vault, rawPayloadId: manualRaw.id, provider: "manual", source: TransactionSource.MANUAL, transactions: [] })).rejects.toMatchObject({ status: 409 });
    expect(await listSnapshotSets(prisma, vault)).toHaveLength(2);
  });

  it("refuses a second set for the same account and as-of time from one statement", async () => {
    const { batch } = await stage([evidenceFor("A", "2025-03-31T23:00:00.000Z", "10"), evidenceFor("A", "2025-03-31T23:00:00.000Z", "11")]);
    await expect(commitImportBatch(prisma, vault, batch.id)).resolves.toBeDefined();
    // The second staged set meets the first at commit and is a conflict, not a second row.
    const summary = await summaryOf(batch.id);
    expect(summary.evidence.map((ev) => ev.result?.disposition)).toEqual(["STORED", "CONFLICT"]);
    expect(await listSnapshotSets(prisma, vault)).toHaveLength(1);
  });

  it("stores evidence for an account that has no rows in the file", async () => {
    const { batch } = await stage([evidenceFor("Z", "2025-03-31T23:00:00.000Z", "5")]);
    await commitImportBatch(prisma, vault, batch.id);
    expect(await findAccountByKey(prisma, vault, "rule-broker:Z")).not.toBeNull();
    const [set] = await listSnapshotSets(prisma, vault);
    expect(set.cashBalances[0].balance.toFixed()).toBe("5");
    expect(await prisma.transaction.count({ where: { userId: vault.userId, type: TransactionType.DEPOSIT } })).toBe(0);
  });
});

describe("the commit at scale", () => {
  it("classifies a repeated identity within one batch against the row the batch just inserted", async () => {
    const raw = await storeRawPayload({ prisma, vault, kind: RawPayloadKind.CSV_TEXT, provider: "scale-test", content: "repeated identities" });
    const account = { institutionSlug: "scale-broker", durableKey: "num:R-1", name: "Repeated", currency: "GBP" };
    const row = (amount: string, externalId: string) => ({ source: TransactionSource.CSV, account, type: TransactionType.DEPOSIT, tradeDate: new Date("2025-01-02T00:00:00Z"), currency: "GBP", amount, externalId });
    const batch = await createImportPreview({ prisma, vault, rawPayloadId: raw.id, provider: "scale-test", source: TransactionSource.CSV, transactions: [row("10", "X-1"), row("11", "X-2"), row("10", "X-1"), row("12", "X-1"), row("11", "X-2")] });
    // The preview classifies a repeated identity within the batch as the commit will (review 2, finding 4).
    expect(batch.rows.map((r) => r.disposition)).toEqual(["NEW", "NEW", "DUPLICATE", "CONFLICT", "DUPLICATE"]);
    expect(batch.rows.slice(2).map((r) => r.transactionId)).toEqual([null, null, null]);
    const committed = await commitImportBatch(prisma, vault, batch.id);
    expect(committed).toMatchObject({ insertedCount: 2, duplicateCount: 2, conflictCount: 1 });
    const rows = committed.rows;
    expect(rows.map((r) => r.disposition)).toEqual(["NEW", "NEW", "DUPLICATE", "CONFLICT", "DUPLICATE"]);
    expect(rows[2].transactionId).toBe(rows[0].transactionId);
    expect(rows[3].transactionId).toBe(rows[0].transactionId);
    expect(rows[3].errors).toEqual(["amount"]);
    expect(rows[4].transactionId).toBe(rows[1].transactionId);
    expect(await countTransactions(prisma, vault)).toBe(2);
  });

  it("commits a batch larger than one insert chunk, linking every import row to its transaction", async () => {
    const lines = ["Date,Action,Amount,Currency,Reference"];
    for (let i = 0; i < 2600; i += 1) lines.push(`2024-${String((i % 12) + 1).padStart(2, "0")}-01,Deposit,${(i % 50) + 1}.5,GBP,S-${i}`);
    const content = lines.join("\n");
    const preview = await upload(content, "scale.csv", { account: { mode: "new", institutionSlug: "manual", name: "Scale", currency: "GBP" } });
    expect(preview.counts).toMatchObject({ rows: 2600, new: 2600 });
    expect(preview.rows).toHaveLength(500);
    const committed = await commitImportBatch(prisma, vault, preview.id);
    expect(committed.insertedCount).toBe(2600);
    expect(new Set(committed.rows.map((r) => r.transactionId)).size).toBe(2600);
    expect(committed.rows.every((r) => r.disposition === "NEW" && r.transactionId !== null)).toBe(true);
    const linked = await prisma.transaction.count({ where: { userId: vault.userId, importBatchId: preview.id } });
    expect(linked).toBe(2600);
    const holdings = await getLedgerHoldings(prisma, vault);
    const expected = Array.from({ length: 2600 }, (_, i) => new Decimal(`${(i % 50) + 1}.5`)).reduce((a, b) => a.plus(b), new Decimal(0));
    expect(holdings.cash[0].balance.toFixed()).toBe(expected.toFixed());

    const again = await upload(content, "scale-again.csv", { account: { mode: "existing", accountId: (await listAccounts(prisma, vault))[0].id } });
    expect(again.counts).toMatchObject({ new: 0, duplicate: 2600 });
    expect((await commitImportBatch(prisma, vault, again.id)).duplicateCount).toBe(2600);
    expect(await countTransactions(prisma, vault)).toBe(2600);
  }, 60_000);
});

describe("a preview promises exactly what its commit does (review 2, finding 4)", () => {
  const t212Account = { mode: "new" as const, name: "T212", currency: "GBP" };
  const genericAccount = { mode: "new" as const, institutionSlug: "manual", name: "Generic", currency: "GBP" };
  const FIXTURES: Array<{ name: string; content: string; extra: Partial<StatementUpload> }> = [
    { name: "ibkr-2025-q1.csv", content: Q1, extra: {} },
    { name: "ibkr-2025-feb-jun.csv", content: FEB_JUN, extra: {} },
    { name: "trading212-2025.csv", content: T212, extra: { account: t212Account } },
    { name: "trading212.csv", content: T212_SMALL, extra: { account: t212Account } },
    { name: "generic-2025.csv", content: GENERIC, extra: { account: genericAccount } }
  ];
  const committedCounts = (batch: { insertedCount: number; duplicateCount: number; conflictCount: number; errorCount: number }) => ({
    new: batch.insertedCount,
    duplicate: batch.duplicateCount,
    conflict: batch.conflictCount,
    invalid: batch.errorCount
  });
  const previewCounts = (preview: Awaited<ReturnType<typeof upload>>) => ({
    new: preview.counts.new,
    duplicate: preview.counts.duplicate,
    conflict: preview.counts.conflict,
    invalid: preview.counts.invalid
  });

  for (const { name, content, extra } of FIXTURES) {
    it(`commits the counts its preview gave, first time and again: ${name}`, async () => {
      const first = await upload(content, name, extra);
      const committed = await commitImportBatch(prisma, vault, first.id, { acceptSelfCheckFailure: true });
      expect(committedCounts(committed)).toEqual(previewCounts(first));
      expect(await countTransactions(prisma, vault)).toBe(first.counts.new);

      const account = (await listAccounts(prisma, vault))[0];
      const again = await upload(content, `again-${name}`, extra.account ? { account: { mode: "existing", accountId: account.id } } : {});
      expect(again.counts).toMatchObject({ new: 0, conflict: 0, duplicate: first.counts.new + first.counts.duplicate });
      expect(committedCounts(await commitImportBatch(prisma, vault, again.id, { acceptSelfCheckFailure: true }))).toEqual(previewCounts(again));
    });
  }

  it("keeps two equal deposits on one day at different times as two rows", async () => {
    const preview = await upload(GENERIC, "generic.csv", { account: genericAccount });
    expect(preview.counts).toMatchObject({ rows: 9, new: 9, conflict: 0, heldOut: 0 });
    await commitImportBatch(prisma, vault, preview.id);
    const holdings = await getLedgerHoldings(prisma, vault);
    // 200 deposited, 80 paid, 2.40 of dividends, 4 of fees, 45 received, 0.15 of interest.
    expect(holdings.cash.map((c) => [c.currency, c.balance.toFixed()])).toEqual([["GBP", "163.55"]]);
  });

  it("refuses a file for an account holding an import staged under the earlier identity rules, until it is rolled back", async () => {
    const first = await upload(GENERIC, "generic.csv", { account: genericAccount });
    await commitImportBatch(prisma, vault, first.id);
    const account = (await listAccounts(prisma, vault))[0];
    // A batch committed under summary version 1, as an import made before WP10 would be.
    const raw = await storeRawPayload({ prisma, vault, kind: RawPayloadKind.CSV_TEXT, provider: "generic-csv", content: "an older upload" });
    const summary = { ...(await summaryOf(first.id)), version: 1 as const, evidence: [] };
    const old = await createImportPreview({ prisma, vault, filename: "old.csv", rawPayloadId: raw.id, provider: "generic-csv", source: TransactionSource.CSV, transactions: [], statement: summary as unknown as JsonValue });
    // Committed by the earlier code: today's commit refuses a batch staged under earlier rules.
    await markImportCommitted(prisma, vault, old.id, { insertedCount: 0, duplicateCount: 0, conflictCount: 0, errorCount: 0 });

    const payloads = await prisma.rawPayload.count({ where: { userId: vault.userId } });
    await expect(upload(GENERIC, "again.csv", { account: { mode: "existing", accountId: account.id } })).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("Roll it back on the Imports page and import that file again first")
    });
    expect(await prisma.rawPayload.count({ where: { userId: vault.userId } })).toBe(payloads);
    // Another account is unaffected.
    await expect(upload(GENERIC, "other.csv", { account: genericAccount })).resolves.toMatchObject({ counts: { new: 9 } });

    await rollbackImportBatch(prisma, vault, old.id);
    await expect(upload(GENERIC, "again.csv", { account: { mode: "existing", accountId: account.id } })).resolves.toMatchObject({ counts: { new: 0, duplicate: 9 } });
  });

  it("classifies a repeated identity within one file at preview as the commit will", async () => {
    // A file whose own ids collide once numbered: A, A (numbered A#2), a literal A#2 with another
    // amount, A again (A#3), and a literal A#3 equal to it.
    const content = ["Date,Action,Amount,Currency,Reference", "2025-01-04,Fee,1,GBP,A", "2025-01-04,Fee,1,GBP,A", "2025-01-04,Fee,3,GBP,A#2", "2025-01-04,Fee,1,GBP,A", "2025-01-04,Fee,1,GBP,A#3"].join("\n");
    const preview = await upload(content, "ids.csv", { account: genericAccount });
    expect(preview.counts).toMatchObject({ rows: 5, new: 3, duplicate: 1, conflict: 1 });
    expect(preview.rows.find((r) => r.disposition === "CONFLICT")?.messages).toEqual(["amount differs from an earlier row of this file with the same identity"]);
    const committed = await commitImportBatch(prisma, vault, preview.id);
    expect(committedCounts(committed)).toEqual(previewCounts(preview));
    expect(committed.rows.map((r) => r.disposition)).toEqual(preview.rows.map((r) => r.disposition));
  });
});

describe("every upload can be removed, and storage is bounded (review 2, finding 8)", () => {
  const account = { mode: "new" as const, institutionSlug: "manual", name: "Bounded", currency: "GBP" };
  const deposit = (n: number) => `Date,Action,Amount,Currency\n2025-01-${String((n % 28) + 1).padStart(2, "0")},Deposit,${n + 1},GBP\n`;

  it("refuses to roll back a preview that was never committed; it stays staged and can be discarded", async () => {
    const preview = await upload(deposit(1), "staged.csv", { account });
    await expect(rollbackImportBatch(prisma, vault, preview.id)).rejects.toMatchObject({ status: 409 });
    expect((await getImportBatch(prisma, vault, preview.id))?.status).toBe(ImportBatchStatus.STAGED);
    await expect(discardStagedImportBatch(prisma, vault, preview.id)).resolves.toMatchObject({ rawPayloadDeleted: true });
  });

  it("lists every staged preview whatever its age, and every upload no import uses, each removable", async () => {
    for (let i = 0; i < 22; i += 1) await upload(deposit(i), `staged-${i}.csv`, { account });
    // An upload whose staging never finished (PENDING, old), and one still being staged (PENDING, new).
    const unfinished = await storeRawPayload({ prisma, vault, kind: RawPayloadKind.CSV_TEXT, provider: "generic-csv", sourceRef: "unfinished.csv", content: "Date,Action,Amount\n" });
    await prisma.rawPayload.update({ where: { id: unfinished.id }, data: { createdAt: new Date(Date.now() - 60 * 60_000) } });
    const fresh = await storeRawPayload({ prisma, vault, kind: RawPayloadKind.CSV_TEXT, provider: "generic-csv", sourceRef: "fresh.csv", content: "Date,Action,Amount\n" });

    const data = await loadImportsPageData(prisma, vault);
    expect(data.recent).toHaveLength(20);
    expect(data.staged).toHaveLength(22);
    expect(data.unimported.map((u) => u.sourceRef).sort()).toEqual(["unfinished.csv"]);
    expect(data.storage).toMatchObject({ staged: 22, maxStaged: 25 });

    // The oldest staged preview, beyond the twenty most recent, is discarded like any other.
    const oldest = data.staged.at(-1)!;
    expect(data.recent.some((batch) => batch.id === oldest.id)).toBe(false);
    await expect(discardStagedImportBatch(prisma, vault, oldest.id)).resolves.toMatchObject({ status: "DISCARDED" });

    await expect(deleteUnimportedUpload(prisma, vault, unfinished.id)).resolves.toEqual({ id: unfinished.id, status: "DELETED" });
    await expect(deleteUnimportedUpload(prisma, vault, fresh.id)).rejects.toMatchObject({ status: 409 });
    await expect(deleteUnimportedUpload(prisma, vault, data.staged[0].rawPayloadId)).rejects.toMatchObject({ status: 409 });
    const otherUser = await freshUser();
    await expect(deleteUnimportedUpload(prisma, otherUser, fresh.id)).rejects.toMatchObject({ status: 404 });
  }, 60_000);

  it("lists and deletes a file that failed to parse", async () => {
    await expect(upload("Statement,Header,Field Name,Field Value\nStatement,Data,Title,Activity Statement\n", "failed.csv")).rejects.toMatchObject({ status: 400 });
    const [failed] = (await loadImportsPageData(prisma, vault)).unimported;
    expect(failed).toMatchObject({ sourceRef: "failed.csv", replayStatus: ReplayStatus.FAILED });
    expect(failed.errorMessage).toBeTruthy();
    await deleteUnimportedUpload(prisma, vault, failed.id);
    expect(await prisma.rawPayload.count({ where: { userId: vault.userId } })).toBe(0);
  });

  it("refuses an upload beyond the staged-preview cap or the stored-bytes cap, saying what to delete, and stores nothing", async () => {
    for (let i = 0; i < 25; i += 1) await upload(deposit(i), `cap-${i}.csv`, { account });
    const payloads = await prisma.rawPayload.count({ where: { userId: vault.userId } });
    await expect(upload(deposit(30), "one-too-many.csv", { account })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("Commit or discard some of them") });
    expect(await prisma.rawPayload.count({ where: { userId: vault.userId } })).toBe(payloads);

    vault = await freshUser();
    const big = await storeRawPayload({ prisma, vault, kind: RawPayloadKind.CSV_TEXT, provider: "generic-csv", content: "x" });
    await prisma.rawPayload.update({ where: { id: big.id }, data: { sizeBytes: 512 * 1024 * 1024 } });
    await expect(upload(deposit(1), "full.csv", { account })).rejects.toMatchObject({ status: 413, message: expect.stringContaining("Delete uploads that were not imported") });
    expect(await prisma.rawPayload.count({ where: { userId: vault.userId } })).toBe(1);
  }, 60_000);
});

describe("discarding a staged upload (WP9)", () => {
  it("deletes the batch, its rows, its staged evidence, and the uploaded file, and nothing else", async () => {
    const kept = await upload(T212, "kept.csv", { account: { mode: "new", name: "My ISA", currency: "GBP", accountType: "ISA" } });
    await commitImportBatch(prisma, vault, kept.id);
    const before = await countTransactions(prisma, vault);
    const staged = await upload(Q1, "staged.csv", { accountType: "GIA" });
    const batch = (await getImportBatch(prisma, vault, staged.id))!;
    expect(batch.status).toBe(ImportBatchStatus.STAGED);
    expect(await prisma.importRow.count({ where: { importBatchId: staged.id } })).toBeGreaterThan(0);

    const result = await discardStagedImportBatch(prisma, vault, staged.id);
    expect(result).toEqual({ id: staged.id, status: "DISCARDED", rawPayloadDeleted: true });
    expect(await getImportBatch(prisma, vault, staged.id)).toBeNull();
    expect(await prisma.importRow.count({ where: { importBatchId: staged.id } })).toBe(0);
    expect(await getRawPayloadWithContent(prisma, vault, batch.rawPayloadId)).toBeNull();
    // The committed import and the ledger are untouched; the discarded batch cannot be committed.
    expect((await getImportBatch(prisma, vault, kept.id))!.status).toBe(ImportBatchStatus.COMMITTED);
    expect(await countTransactions(prisma, vault)).toBe(before);
    await expect(commitImportBatch(prisma, vault, staged.id)).rejects.toMatchObject({ status: 404 });
    // The same file can be uploaded again afterwards.
    expect((await upload(Q1, "staged-again.csv", { accountType: "GIA" })).counts.new).toBeGreaterThan(0);
  });

  it("refuses a committed or rolled-back batch (rollback is the operation for those) and another user's", async () => {
    const committed = await upload(T212, "committed.csv", { account: { mode: "new", name: "My ISA", currency: "GBP", accountType: "ISA" } });
    await commitImportBatch(prisma, vault, committed.id);
    await expect(discardStagedImportBatch(prisma, vault, committed.id)).rejects.toMatchObject({ status: 409, message: "A committed import is removed by rolling it back." });
    await rollbackImportBatch(prisma, vault, committed.id);
    await expect(discardStagedImportBatch(prisma, vault, committed.id)).rejects.toMatchObject({ status: 409 });
    expect(await getImportBatch(prisma, vault, committed.id)).not.toBeNull();

    const staged = await upload(Q1, "mine.csv", { accountType: "GIA" });
    const stranger = await freshUser();
    await expect(discardStagedImportBatch(prisma, stranger, staged.id)).rejects.toMatchObject({ status: 404 });
    expect((await getImportBatch(prisma, vault, staged.id))!.status).toBe(ImportBatchStatus.STAGED);
  });
});

describe("a commit checks again what its preview decided against the other imports", () => {
  const salesTaxRows = async () => (await listLedger(prisma, vault)).filter((tx) => tx.description?.startsWith("Sales Tax")).length;
  const stale = { status: 409, code: "PREVIEW_STALE" };

  it("refuses a period total when a statement for an overlapping period committed after its preview, and writes nothing", async () => {
    // Both previews are staged before either commits: neither sees the other, so both stage their total.
    const first = await upload(Q1, "q1.csv");
    const later = await upload(FEB_JUN, "feb-jun.csv");
    expect(later.counts.heldOut).toBe(0);
    expect((await summaryOf(later.id)).stagedPeriodTotals).toBe(1);
    await commitImportBatch(prisma, vault, first.id);
    const rows = await countTransactions(prisma, vault);

    await expect(commitImportBatch(prisma, vault, later.id, { acceptSelfCheckFailure: true })).rejects.toMatchObject({
      ...stale,
      message: expect.stringContaining("a statement of this account for an overlapping period was committed (2025-01-01 to 2025-03-31)")
    });
    expect(await countTransactions(prisma, vault)).toBe(rows);
    expect((await getImportBatch(prisma, vault, later.id))?.status).toBe(ImportBatchStatus.STAGED);
    expect(await listSnapshotSets(prisma, vault)).toHaveLength(1);

    // A fresh preview holds the total out, and commits.
    await discardStagedImportBatch(prisma, vault, later.id);
    const fresh = await upload(FEB_JUN, "feb-jun.csv");
    expect(fresh.counts.heldOut).toBe(1);
    await commitImportBatch(prisma, vault, fresh.id, { acceptSelfCheckFailure: true });
    expect(await salesTaxRows()).toBe(1);
  });

  it("lets only one of two overlapping previews committed at once count its period total", async () => {
    const first = await upload(Q1, "q1.csv");
    const later = await upload(FEB_JUN, "feb-jun.csv");
    const outcomes = await Promise.allSettled([commitImportBatch(prisma, vault, first.id), commitImportBatch(prisma, vault, later.id)]);

    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const [refused] = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
    expect(refused.reason).toMatchObject(stale);
    expect(await salesTaxRows()).toBe(1);
  });

  it("refuses a preview that held its total out once the overlapping statement has been rolled back", async () => {
    const first = await upload(Q1, "q1.csv");
    await commitImportBatch(prisma, vault, first.id);
    const later = await upload(FEB_JUN, "feb-jun.csv");
    expect(later.counts.heldOut).toBe(1);
    await rollbackImportBatch(prisma, vault, first.id);

    await expect(commitImportBatch(prisma, vault, later.id, { acceptSelfCheckFailure: true })).rejects.toMatchObject({
      ...stale,
      message: expect.stringContaining("was rolled back")
    });
    expect(await countTransactions(prisma, vault)).toBe(0);
  });

  it("counts the period totals a batch staged before the summary recorded them by the rows the reader marked", async () => {
    const first = await upload(Q1, "q1.csv");
    const preview = await upload(FEB_JUN, "feb-jun.csv");
    const { stagedPeriodTotals: _recorded, ...summary } = { ...(await summaryOf(preview.id)), evidence: [] };
    await discardStagedImportBatch(prisma, vault, preview.id);
    const parsed = getFormat("ibkr-activity-statement")!.parse(FEB_JUN, {});
    const raw = await storeRawPayload({ prisma, vault, kind: RawPayloadKind.CSV_TEXT, provider: "ibkr-statement", content: "a statement staged by the earlier code" });
    const older = await createImportPreview({ prisma, vault, filename: "feb-jun.csv", rawPayloadId: raw.id, provider: "ibkr-statement", source: TransactionSource.CSV, transactions: parsed.transactions, statement: summary as unknown as JsonValue });
    await commitImportBatch(prisma, vault, first.id);

    await expect(commitImportBatch(prisma, vault, older.id, { acceptSelfCheckFailure: true })).rejects.toMatchObject(stale);
    expect(await salesTaxRows()).toBe(1);
  });

  it("refuses a preview staged under earlier identity rules, and a preview whose account gained an import made under them", async () => {
    const current = await upload(Q1, "q1.csv");
    const summary = await summaryOf(current.id);
    const staleRaw = await storeRawPayload({ prisma, vault, kind: RawPayloadKind.CSV_TEXT, provider: "ibkr-statement", content: "a statement staged under the earlier rules" });
    const earlier = await createImportPreview({
      prisma,
      vault,
      filename: "old.csv",
      rawPayloadId: staleRaw.id,
      provider: "ibkr-statement",
      source: TransactionSource.CSV,
      transactions: [],
      statement: { ...summary, version: 2, evidence: [] } as unknown as JsonValue
    });

    // A batch staged under the earlier rules does not commit today.
    await expect(commitImportBatch(prisma, vault, earlier.id)).rejects.toMatchObject({ ...stale, message: expect.stringContaining("before the importer changed how it identifies rows") });

    // Committed by the earlier code after the current preview was staged: the current one is refused until it is rolled back.
    await markImportCommitted(prisma, vault, earlier.id, { insertedCount: 0, duplicateCount: 0, conflictCount: 0, errorCount: 0 });
    await expect(commitImportBatch(prisma, vault, current.id)).rejects.toMatchObject({ ...stale, message: expect.stringContaining("(old.csv)") });
    expect(await countTransactions(prisma, vault)).toBe(0);
    await rollbackImportBatch(prisma, vault, earlier.id);
    await expect(commitImportBatch(prisma, vault, current.id)).resolves.toMatchObject({ insertedCount: 13 });
  });
});

describe("the order of a date-only day (docs/simplification/IMPLEMENTATION.md R1)", () => {
  const symbol = "ZZNEWEST";
  afterAll(() => prisma.instrument.deleteMany({ where: { symbol } }));

  it("replays a newest-first file's purchase before the sale listed above it on the same day: the remaining cost is 65, not 80", async () => {
    // Held 10 at a book cost of 50; on one later day a purchase of 10 at 8 and a sale of 10,
    // which the file (newest first, dates only) lists first.
    const file = [
      "Date,Action,Symbol,ISIN,Name,Quantity,Price,Amount,Currency",
      `2026-02-10,Sell,${symbol},XS0NEWESTF03,Newest First Example plc,10,9,90.00,GBP`,
      `2026-02-10,Buy,${symbol},XS0NEWESTF03,Newest First Example plc,10,8,80.00,GBP`,
      `2026-02-03,Buy,${symbol},XS0NEWESTF03,Newest First Example plc,10,5,50.00,GBP`
    ].join("\n");
    const preview = await upload(file, "newest-first.csv", { formatId: "generic-csv", account: { mode: "new", institutionSlug: "manual", name: "Newest first", currency: "GBP" } });
    expect(preview.counts).toMatchObject({ rows: 3, new: 3, heldOut: 0 });
    await commitImportBatch(prisma, vault, preview.id);

    const holdings = await getLedgerHoldings(prisma, vault);
    expect(holdings.holdings.map((h) => [h.symbol, h.quantity.toFixed(), h.bookCost.toFixed()])).toEqual([[symbol, "10", "65"]]);
  });
});
