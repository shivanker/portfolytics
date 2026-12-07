/**
 * The Hargreaves Lansdown importer against Postgres with a real vault user and synthetic files:
 * a first load with an opening, an identical re-run, a newer file, a rollback, the refusals,
 * and that each batch's exact text is stored before its rows.
 */
import { PrismaClient, TransactionSource, TransactionType } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import { planHargreavesImport, type HargreavesPlan } from "@/lib/import/hargreaves";
import { checkHargreavesAgainstLedger, commitHargreavesImport, compareHargreavesClosing } from "@/lib/import/hargreaves-loader";
import { rollbackImportBatch } from "@/lib/ledger/ingestion";
import { loadTransactions } from "@/lib/ledger/loader";
import type { VaultContext } from "@/lib/vault/context";
import { findAccountByKey } from "@/lib/vault/repos/accounts";
import { getRawPayloadWithContent } from "@/lib/vault/repos/raw-payloads";
import { seedTransaction } from "./helpers/ledger-seed";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
if (!isTestDatabase(new URL(testDatabaseUrl).pathname.replace(/^\//, ""))) {
  throw new Error("Refusing to run integration tests against a database not named portfolytics_test");
}
const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

const ALPHA = "GB00AAAAAAA6";
const BETA = "GB00BBBBBBB2";
const ALPHA_NAME = "Alpha Index Fund Class C - Accumulation (GBP)";
const BETA_NAME = "Beta Bond Fund Class Z - Accumulation (GBP)";

const HEAD = ["Portfolio Summary", "Client Name:,A N Other", "Client Number:,1234500", "Valuation as at,05-04-2025 09:00", "", "Trade date,Settle date,Reference,Description,Unit cost (p),Quantity,Value (£)"];
const row = (...cells: string[]) => cells.map((cell) => `"${cell}"`).join(",");
const file = (...rows: string[]) => [...HEAD, ...rows].join("\n");
const FEE = row("03/03/2025", "03/03/2025", "MANAGE FEE", "HL Stocks & Shares ISA To A/C 01C0123450001", "n/a", "n/a", "-1.50");

/** Opens with 100 Alpha and 50 Beta (450.00); sells 40 Alpha, buys 20 Beta, earns interest, pays a fee. */
const FIRST = file(
  FEE,
  row("10/02/2025", "10/02/2025", "INTEREST", "Interest From 10/01/2025 TO 09/02/2025", "n/a", "n/a", "0.20"),
  row("07/01/2025", "09/01/2025", "B100000002", `${BETA_NAME} 20 @  400.000000`, "400.000000", "20.000000", "-80.00"),
  row("06/01/2025", "08/01/2025", "S100000001", `${ALPHA_NAME} 40 @  250.000000`, "250.000000", "40.000000", "100.00")
);
/** A later export: repeats the fee, adds interest and a rebate on Beta. */
const SECOND = file(
  row("02/04/2025", "02/04/2025", "URIBBBBBBB", "Unit Rebate Re-Investment Beta Bond Fund (", "n/a", "n/a", "1.00"),
  row("01/04/2025", "01/04/2025", "INTEREST", "Interest From 10/02/2025 TO 31/03/2025", "n/a", "n/a", "0.30"),
  FEE
);

const PROFILE = {
  account: { institutionSlug: "hargreaves_lansdown", institutionName: "Hargreaves Lansdown", durableKey: "isa-test", name: "Test ISA", accountType: "ISA", currency: "GBP" },
  clientNumber: "1234500",
  funds: {
    [ALPHA]: { name: "Alpha Index C Acc", statementNames: [ALPHA_NAME] },
    [BETA]: { name: "Beta Bond Z Acc", statementNames: [BETA_NAME] }
  },
  dealingCharges: [{ from: "2025-06-01", amount: "1.95" }],
  opening: {
    date: "2025-01-06",
    evidence: "synthetic opening",
    holdings: [
      { isin: ALPHA, units: "100", pricePence: "250", priceSource: "synthetic close" },
      { isin: BETA, units: "50", pricePence: "400", priceSource: "synthetic close" }
    ]
  },
  closing: { date: "2025-03-05", cash: "18.70", evidence: "synthetic read", holdings: [{ isin: ALPHA, units: "60" }, { isin: BETA, units: "70" }] }
};
const NEWER_CLOSING = { date: "2025-04-05", cash: "20.00", evidence: "synthetic read", holdings: [{ isin: ALPHA, units: "60" }, { isin: BETA, units: "70" }] };

function plan(files: Array<[string, string]>, profile: object = PROFILE): HargreavesPlan {
  const profileText = JSON.stringify(profile, null, 2);
  const made = planHargreavesImport({ profileName: "profile.json", profileText, files: files.map(([name, text]) => ({ name, text })) });
  if (!made.plan) throw new Error(made.problems.join("\n"));
  return made.plan;
}

async function accountRows(vault: VaultContext) {
  const account = await findAccountByKey(prisma, vault, "hargreaves_lansdown:isa-test");
  return account ? (await loadTransactions(prisma, vault)).filter((tx) => tx.accountId === account.id) : [];
}

async function resetDatabase() {
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
}

beforeAll(async () => {
  await prisma.$connect();
});
beforeEach(resetDatabase);
afterAll(async () => {
  await resetDatabase();
  await prisma.$disconnect();
});

describe.sequential("the Hargreaves Lansdown importer against Postgres", () => {
  it("loads the opening and a file, storing each batch's exact text before its rows", async () => {
    const { vault } = await createVaultUser(prisma, { email: "hl-first@example.com" });
    const first = plan([["first.csv", FIRST]]);
    expect(first.problems).toEqual([]);

    const check = await checkHargreavesAgainstLedger(prisma, vault, first);
    expect(check).toMatchObject({ accountExists: false, dispositions: { NEW: 7 }, problems: [] });
    expect(check.instruments.map((instrument) => instrument.status)).toEqual(["new", "new"]);

    const result = await commitHargreavesImport(prisma, vault, first);
    expect(result.batches.map((batch) => [batch.filename, batch.status, "inserted" in batch ? batch.inserted : 0])).toEqual([
      ["profile.json (opening 2025-01-06)", "committed", 3],
      ["first.csv", "committed", 4]
    ]);
    expect(result.closing.differences).toEqual([]);
    expect(result.closing.cash.toFixed(2)).toBe("18.70");

    const rows = await accountRows(vault);
    expect(rows.map((tx) => tx.type)).toEqual([
      TransactionType.DEPOSIT,
      TransactionType.BUY,
      TransactionType.BUY,
      TransactionType.SELL,
      TransactionType.BUY,
      TransactionType.INTEREST,
      TransactionType.FEE
    ]);
    expect(rows.every((tx) => tx.source === TransactionSource.CSV)).toBe(true);
    expect(rows[0].amount.toFixed(2)).toBe("450.00");

    // Each batch's raw payload holds the exact text and was stored before any of its rows.
    for (const [batch, content] of [
      [result.batches[0], first.profileText],
      [result.batches[1], FIRST]
    ] as const) {
      if (batch.status !== "committed") throw new Error("expected a committed batch");
      const raw = await getRawPayloadWithContent(prisma, vault, batch.rawPayloadId);
      expect(raw).toMatchObject({ provider: "hargreaves-history", kind: "CSV_TEXT", sourceRef: batch.filename, replayStatus: "PARSED" });
      expect(raw?.content).toBe(content);
      const stored = await prisma.transaction.findMany({ where: { userId: vault.userId, importBatchId: batch.batchId }, select: { rawPayloadId: true, createdAt: true } });
      expect(stored).toHaveLength(batch.inserted);
      for (const tx of stored) {
        expect(tx.rawPayloadId).toBe(batch.rawPayloadId);
        expect(tx.createdAt.getTime()).toBeGreaterThanOrEqual(raw!.createdAt.getTime());
      }
    }
  });

  it("adds nothing on an identical re-run, and only a newer file's new rows", async () => {
    const { vault } = await createVaultUser(prisma, { email: "hl-rerun@example.com" });
    await commitHargreavesImport(prisma, vault, plan([["first.csv", FIRST]]));
    const rawCount = await prisma.rawPayload.count({ where: { userId: vault.userId } });

    const again = await commitHargreavesImport(prisma, vault, plan([["first.csv", FIRST]]));
    expect(again.batches.map((batch) => batch.status)).toEqual(["nothing new", "nothing new"]);
    expect(again.check.dispositions).toEqual({ DUPLICATE: 7 });
    expect(again.closing.differences).toEqual([]);
    expect(await accountRows(vault)).toHaveLength(7);
    expect(await prisma.rawPayload.count({ where: { userId: vault.userId } })).toBe(rawCount);

    const newer = plan(
      [
        ["second.csv", SECOND],
        ["first.csv", FIRST]
      ],
      { ...PROFILE, closing: NEWER_CLOSING }
    );
    expect(newer.problems).toEqual([]);
    expect(newer.ledger.repeated).toBe(1);
    const result = await commitHargreavesImport(prisma, vault, newer);
    expect(result.batches.map((batch) => [batch.filename, batch.status, "inserted" in batch ? batch.inserted : 0])).toEqual([
      ["profile.json (opening 2025-01-06)", "nothing new", 0],
      ["first.csv", "nothing new", 0],
      ["second.csv", "committed", 2]
    ]);
    expect(result.closing.differences).toEqual([]);
    const rows = await accountRows(vault);
    expect(rows).toHaveLength(9);
    expect(rows.slice(-2).map((tx) => [tx.type, tx.amount.toFixed(2)])).toEqual([
      [TransactionType.INTEREST, "0.30"],
      [TransactionType.DIVIDEND, "1.00"]
    ]);
  });

  it("rolls back newest first, after which the earlier closing holds again", async () => {
    const { vault } = await createVaultUser(prisma, { email: "hl-rollback@example.com" });
    const first = plan([["first.csv", FIRST]]);
    const newer = plan(
      [
        ["first.csv", FIRST],
        ["second.csv", SECOND]
      ],
      { ...PROFILE, closing: NEWER_CLOSING }
    );
    const loaded = await commitHargreavesImport(prisma, vault, first);
    const added = await commitHargreavesImport(prisma, vault, newer);
    const second = added.batches[2];
    if (second.status !== "committed") throw new Error("expected the second file to commit");

    await rollbackImportBatch(prisma, vault, second.batchId);
    expect(await accountRows(vault)).toHaveLength(7);
    expect((await compareHargreavesClosing(prisma, vault, first)).differences).toEqual([]);
    expect((await compareHargreavesClosing(prisma, vault, newer)).differences).toEqual(["cash: ledger 18.70, closing 20.00"]);

    for (const batch of [...loaded.batches].reverse()) {
      if (batch.status === "committed") await rollbackImportBatch(prisma, vault, batch.batchId);
    }
    expect(await accountRows(vault)).toHaveLength(0);
  });

  it("refuses files that disagree with the closing and stores nothing", async () => {
    const { vault } = await createVaultUser(prisma, { email: "hl-closing@example.com" });
    const wrong = plan([["first.csv", FIRST]], { ...PROFILE, closing: { ...PROFILE.closing, cash: "19.70" } });
    expect(wrong.problems).toEqual(["cash ends at 18.70, the closing has 19.70"]);
    await expect(commitHargreavesImport(prisma, vault, wrong)).rejects.toThrow("Refusing to commit: the files have 1 problems");
    expect(await prisma.rawPayload.count({ where: { userId: vault.userId } })).toBe(0);
    expect(await accountRows(vault)).toHaveLength(0);
  });

  it("refuses while the account holds rows of another source in the period", async () => {
    const { vault } = await createVaultUser(prisma, { email: "hl-foreign@example.com" });
    const first = plan([["first.csv", FIRST]]);
    await commitHargreavesImport(prisma, vault, first);
    const account = await findAccountByKey(prisma, vault, first.accountKey);
    await seedTransaction(prisma, vault, {
      accountId: account!.id,
      type: TransactionType.DEPOSIT,
      tradeDate: new Date("2025-02-01T12:00:00Z"),
      currency: "GBP",
      amount: "10.00",
      externalId: "other-source:1",
      dedupKey: "other-source-1"
    });
    const check = await checkHargreavesAgainstLedger(prisma, vault, first);
    expect(check.problems).toEqual(["the account already has 1 rows from another source dated on or before 2025-03-05; roll their batch back first"]);
    await expect(commitHargreavesImport(prisma, vault, first)).rejects.toThrow("Refusing to commit: the ledger check has 1 problems");
  });

  it("refuses a corrected file while the ledger holds a row of its period that the file no longer writes", async () => {
    const { vault } = await createVaultUser(prisma, { email: "hl-corrected@example.com" });
    const loaded = await commitHargreavesImport(prisma, vault, plan([["first.csv", FIRST]]));
    const firstFile = loaded.batches[1];
    if (firstFile.status !== "committed") throw new Error("expected the file to commit");
    // The interest corrected: a cash row's identity includes its value, so the corrected row is
    // new and the first one would stay beside it.
    const corrected = FIRST.replace('"n/a","n/a","0.20"', '"n/a","n/a","0.25"');
    const changed = plan([["first-corrected.csv", corrected]], { ...PROFILE, closing: { ...PROFILE.closing, cash: "18.75" } });
    expect(changed.problems).toEqual([]);
    const check = await checkHargreavesAgainstLedger(prisma, vault, changed);
    expect(check.problems).toEqual([
      `the ledger holds 1 Hargreaves Lansdown row(s) of account hargreaves_lansdown:isa-test in the period these files cover that these files do not write ` +
        `(an earlier run of an export or statement since corrected or replaced); roll back batch(es) ${firstFile.batchId} with scripts/rollback-import-batch.ts first, then load again`
    ]);
    await expect(commitHargreavesImport(prisma, vault, changed)).rejects.toThrow("the ledger check has 1 problems");
    expect(await accountRows(vault)).toHaveLength(7);

    // Rolled back, the corrected file loads in its place and the ledger matches its closing.
    await rollbackImportBatch(prisma, vault, firstFile.batchId);
    const reloaded = await commitHargreavesImport(prisma, vault, changed);
    expect(reloaded.closing.differences).toEqual([]);
  });

  it("refuses an opening since changed while the ledger holds the earlier one's rows", async () => {
    const { vault } = await createVaultUser(prisma, { email: "hl-opening-changed@example.com" });
    const loaded = await commitHargreavesImport(prisma, vault, plan([["first.csv", FIRST]]));
    const opening = loaded.batches[0];
    if (opening.status !== "committed") throw new Error("expected the opening to commit");
    // The opening a day earlier: its rows' identities include its date.
    const moved = plan([["first.csv", FIRST]], { ...PROFILE, opening: { ...PROFILE.opening, date: "2025-01-05" } });
    expect(moved.problems).toEqual([]);
    const check = await checkHargreavesAgainstLedger(prisma, vault, moved);
    expect(check.problems).toEqual([expect.stringMatching(new RegExp(`^the ledger holds 3 Hargreaves Lansdown row\\(s\\) .* roll back batch\\(es\\) ${opening.batchId} with`))]);
  });

  it("refuses a row that conflicts with the ledger", async () => {
    const { vault } = await createVaultUser(prisma, { email: "hl-conflict@example.com" });
    await commitHargreavesImport(prisma, vault, plan([["first.csv", FIRST]]));
    // The same deal reference with another price and value: the history was edited.
    const edited = FIRST.replace(`${BETA_NAME} 20 @  400.000000","400.000000","20.000000","-80.00"`, `${BETA_NAME} 20 @  390.000000","390.000000","20.000000","-78.00"`);
    const changed = plan([["first.csv", edited]], { ...PROFILE, closing: { ...PROFILE.closing, cash: "20.70" } });
    expect(changed.problems).toEqual([]);
    const check = await checkHargreavesAgainstLedger(prisma, vault, changed);
    expect(check.problems).toEqual([expect.stringMatching(/^hl:1234500:deal:B100000002: conflicts with the ledger \(.*amount.*\)$/)]);
    await expect(commitHargreavesImport(prisma, vault, changed)).rejects.toThrow("the ledger check has 1 problems");
  });
});
