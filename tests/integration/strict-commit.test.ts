/**
 * Strict commits against Postgres: a caller that decided from its own reading of the ledger states
 * what every row must be at commit (`expect`), and a ledger changed in between refuses the commit
 * with nothing written; several batches commit in one transaction or not at all; and the loaders'
 * `stageAndCommit` discards what it staged when the commit is refused. Every row is synthetic.
 */
import { AccountType, ImportBatchStatus, PrismaClient, RawPayloadKind, TransactionSource, TransactionType } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import { LoaderCommitRefused, planLoaderBatches, stageAndCommit, type LoaderBatch } from "@/lib/import/loader-commit";
import { commitImportBatch, commitImportBatches, CommitRefused, createImportPreview, discardStagedImportBatch, rollbackImportBatch } from "@/lib/ledger/ingestion";
import { resolveInstrument } from "@/lib/ledger/instruments";
import type { CanonicalTransaction } from "@/lib/ledger/types";
import { storeRawPayload } from "@/lib/raw-payloads";
import type { VaultContext } from "@/lib/vault/context";
import { getImportBatch, listImportBatches } from "@/lib/vault/repos/import-batches";
import { listRawPayloadIds } from "@/lib/vault/repos/raw-payloads";
import { listLedger } from "@/lib/vault/repos/transactions";
import { racingClient } from "./helpers/race";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
if (!isTestDatabase(new URL(testDatabaseUrl).pathname.replace(/^\//, ""))) {
  throw new Error("Refusing to run integration tests against a database not named portfolytics_test");
}

const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

const ACCOUNT = { institutionSlug: "trading212", name: "Strict commit test", accountType: AccountType.ISA, currency: "GBP", durableKey: "strict-test" };

function deposit(externalId: string, amount: string, day = 1): CanonicalTransaction {
  return { source: TransactionSource.CSV, account: ACCOUNT, type: TransactionType.DEPOSIT, tradeDate: new Date(Date.UTC(2024, 0, day, 12)), currency: "GBP", amount, externalId };
}

async function stage(vault: VaultContext, rows: CanonicalTransaction[], filename = "strict.csv") {
  const raw = await storeRawPayload({ prisma, vault, kind: RawPayloadKind.CSV_TEXT, provider: "trading212", sourceRef: filename, content: `synthetic ${filename} ${Math.random()}`, metadata: { filename } });
  return createImportPreview({ prisma, vault, filename, rawPayloadId: raw.id, provider: "trading212", source: TransactionSource.CSV, transactions: rows });
}

/** Another import committed meanwhile. */
async function commitElsewhere(vault: VaultContext, rows: CanonicalTransaction[]) {
  const batch = await stage(vault, rows, "elsewhere.csv");
  return commitImportBatch(prisma, vault, batch.id);
}

async function ledgerFigures(vault: VaultContext) {
  return (await listLedger(prisma, vault)).map((tx) => [tx.externalId, tx.amount.toFixed()]).sort();
}

function loaderBatch(filename: string, rows: CanonicalTransaction[]): LoaderBatch {
  return { filename, provider: "trading212", kind: RawPayloadKind.CSV_TEXT, source: TransactionSource.CSV, content: `synthetic ${filename}`, metadata: {}, transactions: rows };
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

describe.sequential("strict commits", () => {
  it("without an expectation, commits a row the ledger gained since staging as a conflict beside the rest", async () => {
    const { vault } = await createVaultUser(prisma, { email: "strict-plain@example.com" });
    const staged = await stage(vault, [deposit("a", "100"), deposit("b", "200")]);
    await commitElsewhere(vault, [deposit("a", "150")]);

    const committed = await commitImportBatch(prisma, vault, staged.id);
    expect(committed).toMatchObject({ status: ImportBatchStatus.COMMITTED, insertedCount: 1, conflictCount: 1 });
    expect(await ledgerFigures(vault)).toEqual([["a", "150"], ["b", "200"]]);
  });

  it("refuses with NEW_OR_DUPLICATE when a row conflicts at commit, writing nothing and leaving the batch staged", async () => {
    const { vault } = await createVaultUser(prisma, { email: "strict-conflict@example.com" });
    const staged = await stage(vault, [deposit("a", "100"), deposit("b", "200")]);
    expect(staged.rows.map((row) => row.disposition)).toEqual(["NEW", "NEW"]);
    await commitElsewhere(vault, [deposit("a", "150")]);

    const refusal = await commitImportBatch(prisma, vault, staged.id, { expect: "NEW_OR_DUPLICATE" }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(CommitRefused);
    expect((refusal as CommitRefused).problems).toEqual(["row 1 is CONFLICT (amount) at commit, where every row must be new or an exact duplicate"]);
    expect((refusal as CommitRefused).message).not.toMatch(/150|100/);
    expect(await ledgerFigures(vault)).toEqual([["a", "150"]]);
    expect((await getImportBatch(prisma, vault, staged.id))?.status).toBe(ImportBatchStatus.STAGED);
  });

  it("accepts with NEW_OR_DUPLICATE a row that became an exact duplicate, and refuses it with ALL_NEW", async () => {
    const { vault } = await createVaultUser(prisma, { email: "strict-duplicate@example.com" });
    const strict = await stage(vault, [deposit("a", "100"), deposit("b", "200")]);
    const lenient = await stage(vault, [deposit("a", "100"), deposit("c", "300")], "lenient.csv");
    await commitElsewhere(vault, [deposit("a", "100")]);

    await expect(commitImportBatch(prisma, vault, strict.id, { expect: "ALL_NEW" })).rejects.toMatchObject({
      problems: ["row 1 is DUPLICATE at commit, where every row must be new"]
    });
    expect(await ledgerFigures(vault)).toEqual([["a", "100"]]);

    const committed = await commitImportBatch(prisma, vault, lenient.id, { expect: "NEW_OR_DUPLICATE" });
    expect(committed).toMatchObject({ insertedCount: 1, duplicateCount: 1, conflictCount: 0 });
    expect(await ledgerFigures(vault)).toEqual([["a", "100"], ["c", "300"]]);
  });

  it("refuses a staged invalid row under an expectation", async () => {
    const { vault } = await createVaultUser(prisma, { email: "strict-invalid@example.com" });
    const staged = await stage(vault, [deposit("a", "100"), { ...deposit("b", "1"), amount: null }]);
    expect(staged.rows.map((row) => row.disposition)).toEqual(["NEW", "INVALID"]);
    await expect(commitImportBatch(prisma, vault, staged.id, { expect: "NEW_OR_DUPLICATE" })).rejects.toMatchObject({
      problems: ["row 2 is INVALID at commit, where every row must be new or an exact duplicate"]
    });
    expect(await ledgerFigures(vault)).toEqual([]);
  });

  it("commits several batches all or none, and refuses on the caller's checks before or after the rows", async () => {
    const { vault } = await createVaultUser(prisma, { email: "strict-many@example.com" });
    const first = await stage(vault, [deposit("a", "100")], "first.csv");
    const second = await stage(vault, [deposit("b", "200")], "second.csv");
    await commitElsewhere(vault, [deposit("b", "999")]);

    await expect(commitImportBatches(prisma, vault, [first.id, second.id], { expect: "NEW_OR_DUPLICATE" })).rejects.toBeInstanceOf(CommitRefused);
    expect(await ledgerFigures(vault)).toEqual([["b", "999"]]);
    for (const id of [first.id, second.id]) expect((await getImportBatch(prisma, vault, id))?.status).toBe(ImportBatchStatus.STAGED);

    await expect(commitImportBatches(prisma, vault, [first.id], { expect: "ALL_NEW", before: async () => ["the account changed"] })).rejects.toMatchObject({
      problems: ["the account changed"]
    });
    let afterSaw: string[] = [];
    await expect(
      commitImportBatches(prisma, vault, [first.id], {
        expect: "ALL_NEW",
        after: async (tx) => {
          afterSaw = (await listLedger(tx, vault)).map((row) => row.externalId ?? "");
          return ["a later check failed"];
        }
      })
    ).rejects.toMatchObject({ problems: ["a later check failed"] });
    // The check after the rows saw them; the refusal rolled them back.
    expect(afterSaw.sort()).toEqual(["a", "b"]);
    expect(await ledgerFigures(vault)).toEqual([["b", "999"]]);

    const [done] = await commitImportBatches(prisma, vault, [first.id], { expect: "ALL_NEW" });
    expect(done).toMatchObject({ status: ImportBatchStatus.COMMITTED, insertedCount: 1 });
  });
});

describe.sequential("several batches in one commit and the catalogue's ties", () => {
  it("never settles a tie in one file by a row another file of the same commit has just written", async () => {
    const { vault } = await createVaultUser(prisma, { email: "strict-lines@example.com" });
    const isin = "XS0ZZGROUP16";
    const conid = (value: string) => [{ source: "ibkr", aliasType: "conid", aliasValue: value }];
    // Two lines of one ISIN that trade in dollars, the older first.
    const older = await prisma.$transaction(async (tx) => (await resolveInstrument(tx, { symbol: "GRPA", name: "Synthetic Group Fund", isin, currency: "USD", aliases: conid("940001") }))!.id);
    const newer = await prisma.$transaction(async (tx) => (await resolveInstrument(tx, { symbol: "GRPB", name: "Synthetic Group Fund", isin, currency: "USD", aliases: conid("940002") }))!.id);
    const buy = (externalId: string, instrument: CanonicalTransaction["instrument"]): CanonicalTransaction => ({
      source: TransactionSource.CSV,
      account: ACCOUNT,
      type: TransactionType.BUY,
      tradeDate: new Date(Date.UTC(2024, 0, 2, 12)),
      currency: "USD",
      amount: "-10",
      quantity: "1",
      price: "10",
      externalId,
      instrument
    });
    // The first file buys the newer line by its contract id; the second names the security by its ISIN alone.
    const first = await stage(vault, [buy("named", { symbol: "GRPB", name: "Synthetic Group Fund", isin, currency: "USD", aliases: conid("940002") })], "first.csv");
    const second = await stage(vault, [buy("by-isin", { name: "Synthetic Group Fund", isin, currency: "USD" })], "second.csv");
    await commitImportBatches(prisma, vault, [first.id, second.id], { expect: "ALL_NEW" });

    // As the second file would be read on its own before the first: the older line, not the one the first file bought.
    const stored = new Map((await listLedger(prisma, vault)).map((tx) => [tx.externalId, tx.instrumentId]));
    expect(stored.get("named")).toBe(newer);
    expect(stored.get("by-isin")).toBe(older);
  });
});

describe.sequential("the loaders' stageAndCommit", () => {
  it("commits every file in one transaction, and on a conflict raced in at the second file writes nothing and discards what it staged", async () => {
    const { vault } = await createVaultUser(prisma, { email: "loader-race@example.com" });
    const racing = racingClient(prisma);
    racing.beforeNextCommit(async () => {
      await commitElsewhere(vault, [deposit("b", "999")]);
    });

    const refusal = await stageAndCommit(racing.client, vault, {
      batches: [loaderBatch("first.csv", [deposit("a", "100")]), loaderBatch("second.csv", [deposit("b", "200")])],
      expect: "NEW_OR_DUPLICATE"
    }).catch((error: unknown) => error);
    expect(racing.fired).toBe(1);
    expect(refusal).toBeInstanceOf(LoaderCommitRefused);
    expect((refusal as Error).message).toBe(
      "Nothing was committed: row 1 is CONFLICT (amount) at commit, where every row must be new or an exact duplicate. The ledger is as it was; the staged batches and their stored files were discarded."
    );
    // Only the other import is there: the first file's row was not committed either.
    expect(await ledgerFigures(vault)).toEqual([["b", "999"]]);
    const batches = await listImportBatches(prisma, vault);
    expect(batches.map((batch) => [batch.filename, batch.status])).toEqual([["elsewhere.csv", ImportBatchStatus.COMMITTED]]);
    expect(await listRawPayloadIds(prisma, vault)).toEqual([batches[0].rawPayloadId]);

    // With the ledger as it is now, the same files commit together.
    const committed = await stageAndCommit(prisma, vault, {
      batches: [loaderBatch("first.csv", [deposit("a", "100")]), loaderBatch("second.csv", [deposit("c", "300")])],
      expect: "NEW_OR_DUPLICATE"
    });
    expect(committed.map((batch) => [batch.filename, batch.inserted])).toEqual([["first.csv", 1], ["second.csv", 1]]);
  });

  it("refuses when a row it found already stored is gone at commit, so nothing new means every row is in the ledger", async () => {
    const { vault } = await createVaultUser(prisma, { email: "loader-stored@example.com" });
    const earlier = await commitElsewhere(vault, [deposit("a", "100")]);
    const plan = await planLoaderBatches(prisma, vault, [loaderBatch("old.csv", [deposit("a", "100")]), loaderBatch("new.csv", [deposit("b", "200")])]);
    expect(plan.nothingNew).toEqual(["old.csv"]);
    expect(plan.toStage.map((batch) => batch.filename)).toEqual(["new.csv"]);

    const racing = racingClient(prisma);
    racing.beforeNextCommit(async () => {
      await rollbackImportBatch(prisma, vault, earlier.id);
    });
    await expect(stageAndCommit(racing.client, vault, { batches: plan.toStage, expect: "NEW_OR_DUPLICATE", alreadyStored: plan.alreadyStored })).rejects.toMatchObject({
      problems: ["a row found already in the ledger (a) is NEW at commit"]
    });
    expect(await ledgerFigures(vault)).toEqual([]);
  });

  it("stages batches that commit only together: the single-batch commit refuses one, and the run then commits all of them", async () => {
    const { vault } = await createVaultUser(prisma, { email: "loader-group@example.com" });
    const racing = racingClient(prisma);
    const refusals: unknown[] = [];
    racing.beforeNextCommit(async () => {
      // Between staging and the run's own commit, as the Imports page's commit button would.
      const staged = await listImportBatches(prisma, vault, { status: ImportBatchStatus.STAGED });
      expect(staged.map((batch) => batch.filename).sort()).toEqual(["first.csv", "second.csv"]);
      for (const batch of staged) refusals.push(await commitImportBatch(prisma, vault, batch.id).catch((error: unknown) => error));
      // Nor can another group commit, with no run or another run, take them.
      refusals.push(await commitImportBatches(prisma, vault, [staged[0].id], { expect: "NEW_OR_DUPLICATE" }).catch((error: unknown) => error));
      refusals.push(await commitImportBatches(prisma, vault, [staged[0].id], { expect: "NEW_OR_DUPLICATE", loaderGroup: "another run" }).catch((error: unknown) => error));
    });

    const committed = await stageAndCommit(racing.client, vault, {
      batches: [loaderBatch("first.csv", [deposit("a", "100")]), loaderBatch("second.csv", [deposit("b", "200")])],
      expect: "NEW_OR_DUPLICATE"
    });
    expect(racing.fired).toBe(1);
    expect(refusals).toHaveLength(4);
    for (const refusal of refusals) expect(refusal).toMatchObject({ status: 409, code: "LOADER_GROUP" });
    expect((refusals[0] as Error).message).toBe(
      "This import was staged by a command-line loader run and commits only together with the rest of that run. Discard it, or run the loader again."
    );
    expect(committed.map((batch) => [batch.filename, batch.inserted])).toEqual([["first.csv", 1], ["second.csv", 1]]);
    expect(await ledgerFigures(vault)).toEqual([["a", "100"], ["b", "200"]]);
  });

  it("names an unexpected failure inside the commit by its class only, and stays a refusal the operator can read", async () => {
    const { vault } = await createVaultUser(prisma, { email: "loader-unexpected@example.com" });
    const refusal = await stageAndCommit(prisma, vault, {
      batches: [loaderBatch("only.csv", [deposit("a", "100")])],
      expect: "NEW_OR_DUPLICATE",
      recheck: async () => {
        throw new TypeError("value 1234.56 of a synthetic account");
      }
    }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(LoaderCommitRefused);
    expect(refusal).toMatchObject({ status: 409, problems: ["the commit failed unexpectedly (TypeError; its message is not shown)"] });
    expect((refusal as Error).message).not.toContain("1234.56");
    expect(await ledgerFigures(vault)).toEqual([]);
  });

  it("lets a batch a loader run staged be discarded, after which the run commits nothing", async () => {
    const { vault } = await createVaultUser(prisma, { email: "loader-group-discard@example.com" });
    const racing = racingClient(prisma);
    racing.beforeNextCommit(async () => {
      const [staged] = await listImportBatches(prisma, vault, { status: ImportBatchStatus.STAGED });
      expect(await discardStagedImportBatch(prisma, vault, staged.id)).toMatchObject({ status: "DISCARDED", rawPayloadDeleted: true });
    });
    await expect(
      stageAndCommit(racing.client, vault, { batches: [loaderBatch("only.csv", [deposit("a", "100")])], expect: "NEW_OR_DUPLICATE" })
    ).rejects.toBeInstanceOf(LoaderCommitRefused);
    expect(await ledgerFigures(vault)).toEqual([]);
    expect(await listImportBatches(prisma, vault)).toEqual([]);
    expect(await listRawPayloadIds(prisma, vault)).toEqual([]);
  });

  it("refuses on its own a command-line loader's batch staged before runs were recorded, which names no run", async () => {
    const { vault } = await createVaultUser(prisma, { email: "loader-group-unmarked@example.com" });
    // As a loader staged a batch before it named its run in the stored input's metadata.
    const raw = await storeRawPayload({ prisma, vault, kind: RawPayloadKind.CSV_TEXT, provider: "schwab-export", sourceRef: "old.csv", content: "synthetic old.csv", metadata: { filename: "old.csv" } });
    const staged = await createImportPreview({ prisma, vault, filename: "old.csv", rawPayloadId: raw.id, provider: "schwab-export", source: TransactionSource.CSV, transactions: [deposit("a", "100")] });

    const refusal = await commitImportBatch(prisma, vault, staged.id).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ status: 409, code: "LOADER_GROUP" });
    expect((refusal as Error).message).toBe("This import was staged by a command-line loader and commits only through that loader. Discard it, then run the loader again.");
    expect(await ledgerFigures(vault)).toEqual([]);
    expect((await getImportBatch(prisma, vault, staged.id))?.status).toBe(ImportBatchStatus.STAGED);
    // Discarding it still works.
    expect(await discardStagedImportBatch(prisma, vault, staged.id)).toMatchObject({ status: "DISCARDED" });
  });

  it("still commits an ordinary staged batch on its own", async () => {
    const { vault } = await createVaultUser(prisma, { email: "loader-group-ordinary@example.com" });
    const staged = await stage(vault, [deposit("a", "100")]);
    await expect(commitImportBatch(prisma, vault, staged.id)).resolves.toMatchObject({ status: ImportBatchStatus.COMMITTED, insertedCount: 1 });
  });

  it("calls a file nothing new only when every row is an exact duplicate, and refuses a conflicting row before storing anything", async () => {
    const { vault } = await createVaultUser(prisma, { email: "loader-plan@example.com" });
    await commitElsewhere(vault, [deposit("a", "100"), deposit("b", "200")]);
    const before = await listRawPayloadIds(prisma, vault);

    await expect(planLoaderBatches(prisma, vault, [loaderBatch("mixed.csv", [deposit("a", "100"), deposit("b", "250")])])).rejects.toMatchObject({
      problems: ["b: CONFLICT"],
      message: "Nothing was committed: b: CONFLICT. The ledger is as it was; nothing was stored."
    });
    expect(await listRawPayloadIds(prisma, vault)).toEqual(before);

    // A row that repeats an earlier file's row is that row's duplicate.
    const plan = await planLoaderBatches(prisma, vault, [loaderBatch("one.csv", [deposit("c", "300")]), loaderBatch("two.csv", [deposit("a", "100"), deposit("c", "300")])]);
    expect(plan.toStage.map((batch) => batch.filename)).toEqual(["one.csv"]);
    expect(plan.nothingNew).toEqual(["two.csv"]);
  });
});
