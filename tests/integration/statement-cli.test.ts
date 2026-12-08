/**
 * The statement import CLI's library half (src/lib/import/statement-cli.ts) against Postgres:
 * a commit refused at a later file stops the run and names what was committed before it; the
 * account a new-account request made comes from the commit's own rows; the valuation is rebuilt
 * for committed files however the run ends; a check-only run exits non-zero when a file could not
 * be committed; warnings and conflicting values are withheld without `showFigures`. Every file is
 * synthetic.
 */
import fs from "node:fs";
import path from "node:path";
import { ImportBatchStatus, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import { importStatementFiles, maskFigures, warningKind, type StatementCliOptions } from "@/lib/import/statement-cli";
import { previewStatementUpload, type AccountRequest } from "@/lib/import/statements";
import { commitImportBatch } from "@/lib/ledger/ingestion";
import { getValuationState } from "@/lib/valuation/persist";
import type { VaultContext } from "@/lib/vault/context";
import { listAccounts } from "@/lib/vault/repos/accounts";
import { listImportBatches } from "@/lib/vault/repos/import-batches";
import { listLedger } from "@/lib/vault/repos/transactions";
import { seedAccount } from "./helpers/ledger-seed";
import { racingClient } from "./helpers/race";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
if (!isTestDatabase(new URL(testDatabaseUrl).pathname.replace(/^\//, ""))) {
  throw new Error("Refusing to run integration tests against a database not named portfolytics_test");
}

const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

const csv = (...rows: string[]) => ["Date,Action,Amount,Currency,Reference", ...rows].join("\n") + "\n";
const JANUARY = csv("2025-01-02,Deposit,100,GBP,R-1", "2025-01-03,Deposit,50,GBP,R-2");
const FEBRUARY = csv("2025-02-03,Deposit,70,GBP,R-3");
const MARCH = csv("2025-03-03,Deposit,30,GBP,R-4");
const ibkrFixture = (name: string) => fs.readFileSync(path.join(process.cwd(), "tests/fixtures/statements", name), "utf8");
const IBKR_Q1 = ibkrFixture("ibkr-2025-q1.csv");
const IBKR_FEB_JUN = ibkrFixture("ibkr-2025-feb-jun.csv");
const NEW_ACCOUNT: AccountRequest = { mode: "new", institutionSlug: "manual", name: "Synthetic cash", currency: "GBP", accountNumber: "SYN-1" };

function options(overrides: Partial<StatementCliOptions> = {}): StatementCliOptions {
  return { commit: true, acceptSelfCheckFailure: false, showFigures: false, backfill: false, account: NEW_ACCOUNT, ...overrides };
}

async function run(client: PrismaClient, vault: VaultContext, files: Array<[string, string]>, overrides: Partial<StatementCliOptions> = {}) {
  const lines: string[] = [];
  const result = await importStatementFiles(client, vault, files.map(([name, content]) => ({ name, content })), options(overrides), (line) => lines.push(line));
  return { result, lines };
}

async function amounts(vault: VaultContext) {
  return (await listLedger(prisma, vault)).map((tx) => tx.amount.toFixed());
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

describe("figures in the CLI's output", () => {
  it("names a warning by its kind and masks figures", () => {
    expect(warningKind('This statement does not open where the previous statement of "X" (2024-01-01 to 2024-12-31) ended: GBP cash ended at 10 and opens at 12.')).toBe(
      "the statement does not open where the previous one ended"
    );
    expect(warningKind("Something new.")).toBe("other");
    expect(maskFigures("GBP cash ends at -1,234.50 and reopens at 7")).toBe("GBP cash ends at # and reopens at #");
  });
});

describe.sequential("importing statement files from the command line", () => {
  it("stops at a file whose rows changed in the ledger before its commit, names the files committed before it, and rebuilds for them", async () => {
    const { vault } = await createVaultUser(prisma, { email: "cli-race@example.com" });
    const racing = racingClient(prisma);
    // After the first file's commit, another import writes R-3 with another amount.
    racing.beforeNextCommit(
      async () => {
        await run(prisma, vault, [["other.csv", csv("2025-02-03,Deposit,99,GBP,R-3")]]);
      },
      { skip: 1 }
    );

    const { result, lines } = await run(racing.client, vault, [["jan.csv", JANUARY], ["feb.csv", FEBRUARY], ["mar.csv", MARCH]]);
    expect(racing.fired).toBe(1);
    expect(result.exitCode).toBe(1);
    expect(result.committed.map((entry) => [entry.file, entry.inserted])).toEqual([["jan.csv", 2]]);
    expect(lines.some((line) => line.startsWith("  NOT committed: the ledger changed since the preview, and a row would not go in as previewed (row 1 is CONFLICT (amount) at commit"))).toBe(true);
    expect(lines).toContain(
      `Stopped here. Committed before this file: jan.csv (batch ${result.committed[0].batchId}); they stay in the ledger. This file and the ones after it were not imported. Re-running after a fix adds only the rows the ledger lacks; roll back with scripts/rollback-import-batch.ts.`
    );
    expect(lines).not.toContain("mar.csv");
    expect(lines.at(-1)).toMatch(/^Valuation rebuild: /);
    // January and the other import's row; nothing of February (refused) or March (not read).
    expect((await amounts(vault)).sort()).toEqual(["100", "50", "99"]);
    expect((await listImportBatches(prisma, vault)).filter((batch) => batch.status === ImportBatchStatus.STAGED)).toEqual([]);
  });

  it("takes the account for the next file from the commit, not from which accounts appeared meanwhile", async () => {
    const { vault } = await createVaultUser(prisma, { email: "cli-account@example.com" });
    const first = await run(prisma, vault, [["jan.csv", JANUARY]]);
    const numbered = first.result.accountId;
    expect(numbered).not.toBeNull();

    // The next run asks for the same numbered account again, and another account is made while its first file commits.
    const racing = racingClient(prisma);
    racing.beforeNextCommit(async () => {
      await seedAccount(prisma, vault, { institutionSlug: "manual", name: "Made meanwhile", currency: "GBP", durableKey: "manual:other" });
    });
    const { result } = await run(racing.client, vault, [["feb.csv", FEBRUARY], ["mar.csv", MARCH]]);
    expect(result.exitCode).toBe(0);
    expect(result.accountId).toBe(numbered);
    const accounts = await listAccounts(prisma, vault);
    const meanwhile = accounts.find((account) => account.name === "Made meanwhile");
    const ledger = await listLedger(prisma, vault);
    expect(ledger.filter((tx) => tx.accountId === meanwhile?.id)).toEqual([]);
    expect(ledger.map((tx) => tx.accountId)).toEqual([numbered, numbered, numbered, numbered]);
  });

  it("rebuilds the valuation for committed files when a later file cannot be read or the run fails", async () => {
    const { vault } = await createVaultUser(prisma, { email: "cli-rebuild@example.com" });
    const unreadable = await run(prisma, vault, [["jan.csv", JANUARY], ["notes.txt", "not a statement at all"]]);
    expect(unreadable.result.exitCode).toBe(1);
    expect(unreadable.lines).toContain("Stopped here. Committed before this file: jan.csv; they stay in the ledger.");
    expect(unreadable.lines.at(-1)).toMatch(/^Valuation rebuild: /);

    const racing = racingClient(prisma);
    racing.beforeNextCommit(
      async () => {
        throw new Error("the connection dropped");
      },
      { skip: 1 }
    );
    const lines: string[] = [];
    await expect(
      importStatementFiles(racing.client, vault, [{ name: "feb.csv", content: FEBRUARY }, { name: "mar.csv", content: MARCH }], options({ account: { mode: "existing", accountId: unreadable.result.accountId as string } }), (line) => lines.push(line))
    ).rejects.toThrow("the connection dropped");
    expect(lines.at(-1)).toMatch(/^Valuation rebuild: /);
    // February was committed before the failure, and the stored valuation was built from it.
    expect((await amounts(vault)).sort()).toEqual(["100", "50", "70"]);
    expect((await getValuationState(prisma, vault)).isCurrent).toBe(true);
  });

  it("exits non-zero from a check when a file has conflicting rows, and withholds warnings and conflicting values without figures", async () => {
    const { vault } = await createVaultUser(prisma, { email: "cli-check@example.com" });
    const { result: committed } = await run(prisma, vault, [["jan.csv", JANUARY]]);
    const account: AccountRequest = { mode: "existing", accountId: committed.accountId as string };

    const clean = await run(prisma, vault, [["feb.csv", FEBRUARY]], { commit: false, account });
    expect(clean.result.exitCode).toBe(0);

    const changed = csv("2025-01-02,Deposit,125,GBP,R-1", "2025-01-03,Deposit,50,GBP,R-2");
    const check = await run(prisma, vault, [["jan-changed.csv", changed], ["feb.csv", FEBRUARY]], { commit: false, account });
    expect(check.result.exitCode).toBe(1);
    expect(check.lines).toContain("  check only: this file could not be committed as it is: rows conflict with the ledger or are invalid");
    expect(check.lines).toContain("    problem x1: amount differs from the ledger");
    expect(check.lines.join("\n")).not.toMatch(/125/);

    const again = await run(prisma, vault, [["jan.csv", JANUARY]], { commit: false, account });
    expect(again.lines).toContain("  warning:  this exact file was uploaded before (details withheld; --show-figures prints them)");
    const shown = await run(prisma, vault, [["jan-changed.csv", changed], ["jan.csv", JANUARY]], { commit: false, account, showFigures: true });
    expect(shown.lines).toContain("    problem x1: amount: the ledger has 100, the file has 125");
    expect(shown.lines.some((line) => line.startsWith("  warning:  You uploaded this exact file before"))).toBe(true);
    // A check writes nothing.
    expect((await amounts(vault)).sort()).toEqual(["100", "50"]);
  });

  it("withholds the figures a held-out row's reason quotes without figures, and prints them with", async () => {
    const { vault } = await createVaultUser(prisma, { email: "cli-held-out@example.com" });
    // A purchase of 20 at 200 whose proceeds are 3,987.65: the reason quotes both figures.
    const statement = IBKR_Q1.replace('XMPL,"2025-01-08, 10:30:00",20,200,201,-4000,-1,4001,0,20,O', 'XMPL,"2025-01-08, 10:30:00",20,200,201,-3987.65,-1,3988.65,0,20,O');
    expect(statement).not.toBe(IBKR_Q1);

    const withheld = await run(prisma, vault, [["q1.csv", statement]], { commit: false, account: null });
    const heldOut = withheld.lines.filter((line) => line.startsWith("    held out"));
    expect(heldOut.some((line) => line.includes("are not the quantity times the price"))).toBe(true);
    expect(withheld.lines.join("\n")).not.toMatch(/3987\.65|3,987/);

    const shown = await run(prisma, vault, [["q1.csv", statement]], { commit: false, account: null, showFigures: true });
    expect(shown.lines.some((line) => line.includes("the proceeds -3987.65 are not the quantity times the price (-4000)"))).toBe(true);
  });

  it("stops when a statement for an overlapping period commits between the preview and the commit, so a period total is never counted twice", async () => {
    const { vault } = await createVaultUser(prisma, { email: "cli-overlap@example.com" });
    const racing = racingClient(prisma);
    // After February to June is previewed (its total staged, as nothing overlaps it yet), the first quarter commits.
    racing.beforeNextCommit(async () => {
      const q1 = await previewStatementUpload(prisma, vault, { content: IBKR_Q1, fileName: "q1.csv" });
      await commitImportBatch(prisma, vault, q1.id);
    });

    const { result, lines } = await run(racing.client, vault, [["feb-jun.csv", IBKR_FEB_JUN]], { account: null });
    expect(racing.fired).toBe(1);
    expect(result.exitCode).toBe(1);
    expect(result.committed).toEqual([]);
    expect(lines.some((line) => line.startsWith("  NOT committed: the ledger changed since the preview: Since this preview, a statement of this account for an overlapping period was committed (2025-01-01 to 2025-03-31)"))).toBe(true);
    // Only the first quarter's rows, with its one total; the refused preview was discarded.
    expect((await listLedger(prisma, vault)).filter((tx) => tx.description?.startsWith("Sales Tax"))).toHaveLength(1);
    expect((await listImportBatches(prisma, vault)).filter((batch) => batch.status === ImportBatchStatus.STAGED)).toEqual([]);
  });
});
