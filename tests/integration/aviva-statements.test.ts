/**
 * The Aviva pension statement loader (src/lib/import/aviva-statement-load.ts) against Postgres
 * with a real vault user: synthetic statements only (tests/fixtures/aviva-statements.ts).
 */
import { ImportBatchStatus, PrismaClient, RawPayloadKind, TransactionSource, TransactionType } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import { avivaProfileSchema, checkAvivaStatements, type AvivaStatementFile } from "@/lib/import/aviva-statement";
import { AvivaImportRefused, checkAvivaStatementsAgainstLedger, commitAvivaStatements } from "@/lib/import/aviva-statement-load";
import { LoaderCommitRefused } from "@/lib/import/loader-commit";
import { commitImportBatch, createImportPreview, rollbackImportBatch } from "@/lib/ledger/ingestion";
import { storeRawPayload } from "@/lib/raw-payloads";
import type { VaultContext } from "@/lib/vault/context";
import { findAccountByKey, listAccounts } from "@/lib/vault/repos/accounts";
import { getImportBatch, listImportBatches } from "@/lib/vault/repos/import-batches";
import { getRawPayloadWithContent, listRawPayloadIds } from "@/lib/vault/repos/raw-payloads";
import { listLedger } from "@/lib/vault/repos/transactions";
import { FIRST, funds, ONE, SECOND, THIRD, THREE, TWO } from "../fixtures/aviva-statements";
import { seedAccount, seedTransaction } from "./helpers/ledger-seed";
import { racingClient } from "./helpers/race";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
if (!isTestDatabase(new URL(testDatabaseUrl).pathname.replace(/^\//, ""))) {
  throw new Error("Refusing to run integration tests against a database not named portfolytics_test");
}

const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

const profile = avivaProfileSchema.parse({
  account: { institutionSlug: "aviva_mymoney", institutionName: "Aviva", durableKey: "main", name: "Pension test", accountType: "PENSION", currency: "GBP" },
  planNumber: "AB1234567",
  funds
});
const ACCOUNT_KEY = "aviva_mymoney:main";

const file = (filename: string, lines: string[]): AvivaStatementFile => ({ filename, text: lines.join("\n"), extraction: { tool: "none (text file)" } });
const first = file("statement-1.txt", FIRST);
const second = file("statement-2.txt", SECOND);
const third = file("statement-3.txt", THIRD);

async function accountRows(vault: VaultContext) {
  const account = await findAccountByKey(prisma, vault, ACCOUNT_KEY);
  return account ? (await listLedger(prisma, vault)).filter((tx) => tx.accountId === account.id) : [];
}

async function resetDatabase() {
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
}

beforeAll(async () => {
  await prisma.$connect();
  const [database] = await prisma.$queryRaw<Array<{ name: string }>>`SELECT current_database() AS name`;
  if (!isTestDatabase(database?.name)) throw new Error(`Refusing to run integration tests against database '${database?.name}'`);
});

beforeEach(resetDatabase);

afterAll(async () => {
  await resetDatabase();
  await prisma.$disconnect();
});

describe.sequential("Aviva pension statements loaded through the vault", () => {
  it("commits every statement in one transaction: a row that conflicts by the time of the commit leaves the ledger as it was", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-race@example.com" });
    const checked = checkAvivaStatements([first, second], profile);
    // Another import writes the second statement's first row with another amount after the check.
    const row = checked.statements[1].parsed.transactions[0];
    const racing = racingClient(prisma);
    racing.beforeNextCommit(async () => {
      const raw = await storeRawPayload({ prisma, vault, kind: RawPayloadKind.CSV_TEXT, provider: "elsewhere", sourceRef: "elsewhere.csv", content: "synthetic", metadata: {} });
      const batch = await createImportPreview({ prisma, vault, filename: "elsewhere.csv", rawPayloadId: raw.id, provider: "elsewhere", source: TransactionSource.CSV, transactions: [{ ...row, amount: "1.23" }] });
      await commitImportBatch(prisma, vault, batch.id);
    });

    const refusal = await commitAvivaStatements(racing.client, vault, checked).catch((error: unknown) => error);
    expect(racing.fired).toBe(1);
    expect(refusal).toBeInstanceOf(LoaderCommitRefused);
    expect((refusal as Error).message).toMatch(/^Nothing was committed: .*The ledger is as it was; the staged batches and their stored files were discarded\.$/);
    // Only the other import's row: none of the first statement's rows were committed.
    expect((await accountRows(vault)).map((tx) => tx.amount.toFixed())).toEqual(["1.23"]);
    expect((await listImportBatches(prisma, vault)).map((batch) => batch.filename)).toEqual(["elsewhere.csv"]);
    expect(await listRawPayloadIds(prisma, vault)).toHaveLength(1);
  });

  it("checks against an empty ledger without writing anything", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-check@example.com" });
    const check = await checkAvivaStatementsAgainstLedger(prisma, vault, checkAvivaStatements([first, second], profile));
    expect(check).toEqual({
      account: "will be created",
      dispositions: { NEW: 18 },
      funds: [
        { isin: ONE, name: "Fund One Managed", status: "new" },
        { isin: TWO, name: "Fund Two Global Equity", status: "new" },
        { isin: THREE, name: "Fund Three World ex UK Index Tracker", status: "new" }
      ],
      problems: []
    });
    expect(await listAccounts(prisma, vault)).toEqual([]);
    expect(await listRawPayloadIds(prisma, vault)).toEqual([]);
    expect(await prisma.instrument.count()).toBe(0);
  });

  it("loads two chained statements, re-runs without adding anything, then adds only a third year's rows", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-load@example.com" });

    // First load: one batch per statement, oldest first, whatever order the files came in.
    const loaded = await commitAvivaStatements(prisma, vault, checkAvivaStatements([second, first], profile));
    expect(loaded.batches.map(({ filename, inserted, duplicate, conflict, error }) => ({ filename, inserted, duplicate, conflict, error }))).toEqual([
      { filename: "statement-1.txt", inserted: 10, duplicate: 0, conflict: 0, error: 0 },
      { filename: "statement-2.txt", inserted: 8, duplicate: 0, conflict: 0, error: 0 }
    ]);
    expect(loaded.differences).toEqual([]);
    expect(loaded.cash.toFixed(2)).toBe("0.00");
    const rows = await accountRows(vault);
    expect(rows).toHaveLength(18);
    const count = (type: TransactionType) => rows.filter((tx) => tx.type === type).length;
    expect([count(TransactionType.DEPOSIT), count(TransactionType.BUY), count(TransactionType.SELL), count(TransactionType.FEE), count(TransactionType.INTEREST)]).toEqual([4, 7, 4, 2, 1]);
    expect(rows.every((tx) => tx.source === TransactionSource.CSV && tx.currency === "GBP")).toBe(true);
    const [account] = await listAccounts(prisma, vault);
    expect(account).toMatchObject({ institutionSlug: "aviva_mymoney", name: "Pension test", accountType: "PENSION", currency: "GBP" });

    // Each statement's exact text is the batch's raw payload, stored before any of its rows.
    for (const [batch, statement] of [[loaded.batches[0], first], [loaded.batches[1], second]] as const) {
      const stored = await getImportBatch(prisma, vault, batch.batchId!);
      expect(stored?.status).toBe(ImportBatchStatus.COMMITTED);
      expect(stored?.rawPayloadId).toBe(batch.rawPayloadId);
      const raw = await getRawPayloadWithContent(prisma, vault, batch.rawPayloadId!);
      expect(raw).toMatchObject({ kind: RawPayloadKind.CSV_TEXT, provider: "aviva-statement", sourceRef: statement.filename, content: statement.text });
      const batchRows = rows.filter((tx) => tx.importBatchId === batch.batchId);
      expect(batchRows).toHaveLength(batch.inserted);
      for (const tx of batchRows) expect(raw!.createdAt.getTime()).toBeLessThanOrEqual(tx.createdAt.getTime());
    }

    // An identical re-run adds nothing and stores nothing.
    const payloads = (await listRawPayloadIds(prisma, vault)).length;
    const again = await commitAvivaStatements(prisma, vault, checkAvivaStatements([first, second], profile));
    expect(again.check.dispositions).toEqual({ DUPLICATE: 18 });
    expect(again.batches.map((batch) => batch.batchId)).toEqual([null, null]);
    expect(again.differences).toEqual([]);
    expect(await accountRows(vault)).toHaveLength(18);
    expect(await listRawPayloadIds(prisma, vault)).toHaveLength(payloads);

    // A third statement adds only its own rows, in one new batch.
    const extended = await commitAvivaStatements(prisma, vault, checkAvivaStatements([first, second, third], profile));
    expect(extended.check.dispositions).toEqual({ DUPLICATE: 18, NEW: 4 });
    expect(extended.batches.map(({ filename, batchId, inserted }) => ({ filename, added: batchId !== null, inserted }))).toEqual([
      { filename: "statement-1.txt", added: false, inserted: 0 },
      { filename: "statement-2.txt", added: false, inserted: 0 },
      { filename: "statement-3.txt", added: true, inserted: 4 }
    ]);
    expect(extended.differences).toEqual([]);
    expect(await accountRows(vault)).toHaveLength(22);
    expect(await listRawPayloadIds(prisma, vault)).toHaveLength(payloads + 1);
  });

  it("rolls back the newest statement's batch, after which a re-run loads it again", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-rollback@example.com" });
    await commitAvivaStatements(prisma, vault, checkAvivaStatements([first, second], profile));
    const extended = await commitAvivaStatements(prisma, vault, checkAvivaStatements([first, second, third], profile));
    const thirdBatch = extended.batches[2].batchId!;

    const rolledBack = await rollbackImportBatch(prisma, vault, thirdBatch);
    expect(rolledBack.status).toBe(ImportBatchStatus.ROLLED_BACK);
    expect(await accountRows(vault)).toHaveLength(18);
    expect((await accountRows(vault)).some((tx) => tx.importBatchId === thirdBatch)).toBe(false);

    const reloaded = await commitAvivaStatements(prisma, vault, checkAvivaStatements([first, second, third], profile));
    expect(reloaded.batches.map((batch) => batch.inserted)).toEqual([0, 0, 4]);
    expect(reloaded.differences).toEqual([]);
    expect(await accountRows(vault)).toHaveLength(22);
    const statuses = (await listImportBatches(prisma, vault, { oldestFirst: true })).map((batch) => batch.status);
    expect(statuses).toEqual([ImportBatchStatus.COMMITTED, ImportBatchStatus.COMMITTED, ImportBatchStatus.ROLLED_BACK, ImportBatchStatus.COMMITTED]);
  });

  it("refuses, writing nothing, a statement that does not follow from the last one", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-gap@example.com" });
    await commitAvivaStatements(prisma, vault, checkAvivaStatements([first, second], profile));
    const payloads = (await listRawPayloadIds(prisma, vault)).length;
    const batches = (await listImportBatches(prisma, vault)).length;

    const reopened = file("statement-3.txt", THIRD.join("\n").replace("1 February 2013                 £2,185.95", "1 February 2013                 £2,190.00").split("\n"));
    const checked = checkAvivaStatements([first, second, reopened], profile);
    expect(checked.problems).toEqual(["2013-01-31 -> 2013-02-01: the plan closes at 2185.95 and reopens at 2190.00"]);
    const refusal = await commitAvivaStatements(prisma, vault, checked).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(AvivaImportRefused);
    expect((refusal as AvivaImportRefused).problems).toEqual(checked.problems);

    // A later year without the years before it does not cover the plan from its opening.
    const alone = checkAvivaStatements([first, third], profile);
    expect(alone.problems).toContain("2012-01-31 -> 2013-02-01: there is a gap between the periods");
    await expect(commitAvivaStatements(prisma, vault, alone)).rejects.toBeInstanceOf(AvivaImportRefused);

    expect(await accountRows(vault)).toHaveLength(18);
    expect(await listRawPayloadIds(prisma, vault)).toHaveLength(payloads);
    expect(await listImportBatches(prisma, vault)).toHaveLength(batches);
  });

  it("refuses a corrected statement while the ledger holds a row of its year that it no longer writes", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-corrected@example.com" });
    const loaded = await commitAvivaStatements(prisma, vault, checkAvivaStatements([first, second], profile));
    const secondBatch = loaded.batches[1].batchId!;
    // The second year with one contribution a day later: a row's identity includes its date, so
    // the corrected row is new, and the statement still adds up.
    const corrected = file(
      "statement-2-corrected.txt",
      SECOND.map((line) => (line.startsWith("10/02/2012                 Employer") ? line.replace("10/02/2012", "11/02/2012") : line))
    );
    const checked = checkAvivaStatements([first, corrected], profile);
    expect(checked.problems).toEqual([]);
    const problem =
      "the ledger holds 1 Aviva statement row(s) of account aviva_mymoney:main in the period these files cover that these files do not write " +
      `(an earlier run of an export or statement since corrected or replaced); roll back batch(es) ${secondBatch} with scripts/rollback-import-batch.ts first, then load again`;
    expect((await checkAvivaStatementsAgainstLedger(prisma, vault, checked)).problems).toEqual([problem]);
    const refusal = await commitAvivaStatements(prisma, vault, checked).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(AvivaImportRefused);
    expect((refusal as AvivaImportRefused).problems).toEqual([problem]);
    expect(await accountRows(vault)).toHaveLength(18);

    // Rolled back, the corrected year loads in its place.
    await rollbackImportBatch(prisma, vault, secondBatch);
    const reloaded = await commitAvivaStatements(prisma, vault, checked);
    expect(reloaded.batches.map((batch) => batch.inserted)).toEqual([0, 8]);
    expect(reloaded.differences).toEqual([]);
  });

  it("runs the same check again inside the commit, so a row of the plan written meanwhile refuses the run", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-stale-race@example.com" });
    await commitAvivaStatements(prisma, vault, checkAvivaStatements([first], profile));
    const account = await findAccountByKey(prisma, vault, ACCOUNT_KEY);
    const racing = racingClient(prisma);
    racing.beforeNextCommit(async () => {
      // A row of the plan in the second year that the second statement does not write.
      await seedTransaction(prisma, vault, {
        accountId: account!.id,
        type: TransactionType.DEPOSIT,
        tradeDate: new Date("2012-03-01T12:00:00Z"),
        currency: "GBP",
        amount: "5.00",
        externalId: "aviva:AB1234567:2012-03-01:CONTRIBUTION:cash::5.00:1",
        dedupKey: "synthetic-stale-1"
      });
    });
    const refusal = await commitAvivaStatements(racing.client, vault, checkAvivaStatements([first, second], profile)).catch((error: unknown) => error);
    expect(racing.fired).toBe(1);
    expect(refusal).toBeInstanceOf(LoaderCommitRefused);
    expect((refusal as LoaderCommitRefused).problems).toEqual([expect.stringMatching(/^the ledger holds 1 Aviva statement row\(s\) of account aviva_mymoney:main in the period these files cover/)]);
    // The first year's rows and the row written meanwhile; nothing of the second statement.
    expect(await accountRows(vault)).toHaveLength(11);
  });

  it("refuses an account that holds rows from another source in the statements' period", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-foreign@example.com" });
    const account = await seedAccount(prisma, vault, { institutionSlug: "aviva_mymoney", durableKey: ACCOUNT_KEY, name: "Pension test", accountType: "PENSION", currency: "GBP" });
    await seedTransaction(prisma, vault, {
      accountId: account.id,
      type: TransactionType.DEPOSIT,
      tradeDate: new Date("2011-06-01T12:00:00Z"),
      currency: "GBP",
      amount: "100",
      externalId: "manual:synthetic-1",
      dedupKey: "synthetic-foreign-1"
    });
    const check = await checkAvivaStatementsAgainstLedger(prisma, vault, checkAvivaStatements([first, second], profile));
    expect(check.account).toBe("exists");
    expect(check.problems).toEqual(["the account already has 1 rows from another source dated on or before 2013-01-31; roll their batch back first"]);
    await expect(commitAvivaStatements(prisma, vault, checkAvivaStatements([first, second], profile))).rejects.toBeInstanceOf(AvivaImportRefused);
    expect(await accountRows(vault)).toHaveLength(1);
    expect(await listRawPayloadIds(prisma, vault)).toEqual([]);
  });
});
