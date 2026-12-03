/**
 * The Aviva trade-confirmation loader (src/lib/import/aviva-contract-note-load.ts) against
 * Postgres with a real vault user. The plan's first yearly statement is loaded through the
 * statement loader (synthetic, tests/fixtures/aviva-statements.ts); then confirmations and a
 * transcribed transaction history are matched against it: trades the ledger has are skipped,
 * the rest are loaded, a re-run adds nothing, and a rollback takes the batch away. Every plan
 * number, order, fund, date, and figure is invented.
 */
import { PrismaClient, TransactionType } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { avivaContractNoteProfileSchema, checkAvivaContractNotes, checkAvivaTransactionHistory, type AvivaTradeFile } from "@/lib/import/aviva-contract-note";
import { AvivaTradesImportRefused, checkAvivaTradesAgainstLedger, commitAvivaTrades } from "@/lib/import/aviva-contract-note-load";
import { avivaProfileSchema, checkAvivaStatements } from "@/lib/import/aviva-statement";
import { commitAvivaStatements } from "@/lib/import/aviva-statement-load";
import { LoaderCommitRefused } from "@/lib/import/loader-commit";
import { rollbackImportBatch } from "@/lib/ledger/ingestion";
import type { VaultContext } from "@/lib/vault/context";
import { findAccountByKey } from "@/lib/vault/repos/accounts";
import { listImportBatches } from "@/lib/vault/repos/import-batches";
import { getRawPayloadWithContent, listRawPayloadIds } from "@/lib/vault/repos/raw-payloads";
import { listLedger } from "@/lib/vault/repos/transactions";
import { FIRST, funds, ONE, TWO } from "../fixtures/aviva-statements";
import { racingClient } from "./helpers/race";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
if (new URL(testDatabaseUrl).pathname.replace(/^\//, "") !== "portfolytics_test") {
  throw new Error("Refusing to run integration tests against a database not named portfolytics_test");
}

const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

const ACCOUNT = { institutionSlug: "aviva_mymoney", institutionName: "Aviva", durableKey: "main", name: "Pension test", accountType: "PENSION", currency: "GBP" };
const ACCOUNT_KEY = "aviva_mymoney:main";
const statementProfile = avivaProfileSchema.parse({ account: ACCOUNT, planNumber: "AB1234567", funds });
const INTERNAL_CASH = {
  switches: [
    {
      note: "Synthetic switch from Fund One to Fund Two",
      trades: [
        { date: "2012-04-02", fund: ONE, side: "SELL" as const, value: "270.00" },
        { date: "2012-04-03", fund: TWO, side: "BUY" as const, value: "270.00" }
      ]
    }
  ],
  chargeSalesUpTo: "5.00"
};
const profile = (internalCash: object = INTERNAL_CASH) => avivaContractNoteProfileSchema.parse({ account: ACCOUNT, planNumber: "AB1234567", funds, internalCash });

/** One trade as a confirmation prints it. Fund One is named by its SEDOL, Fund Two by its name. */
function block(side: "SOLD" | "PURCHASED", fund: "ONE" | "TWO", order: string, executed: string, units: string, price: string, consideration: string): string[] {
  return [
    `       You have ${side}:`,
    ...(fund === "ONE"
      ? ["       Investment Name:       Av MyM Fund One Managed"]
      : ["       Investment Name:       Av MyM Fund Two Global", "                              Equity"]),
    "       Account number:        AB1234567-001",
    `       Order reference:       ${order}`,
    `       Execution date:        ${executed} 23:59:00.000`,
    `       Number of units:       ${units}`,
    `       Price                  £${price}`,
    ...(fund === "ONE" ? ["       SEDOL:                 AAAAAAA"] : []),
    `       Consideration:         £${consideration}`
  ];
}
const note = (filename: string, ...blocks: string[][]): AvivaTradeFile => ({
  filename,
  text: ["Mr A Member", "Account number - AB1234567", "Deal confirmation notice", ...blocks.flat(), "Page 1 of 1"].join("\n"),
  extraction: { tool: "none (text file)" }
});

/** A purchase the first statement already has (12 March 2011, 400 units of Fund One). */
const KNOWN = note("a.txt", block("PURCHASED", "ONE", "800000001", "12 Mar 2011", "400.0000", "2.5000", "1,000.00"));
/** After the statement: a contribution into Fund Two and a sale of Fund One that pays a charge. */
const LATER = note("b.txt", block("PURCHASED", "TWO", "800000002", "01 Mar 2012", "40.0000", "2.5000", "100.00"), block("SOLD", "ONE", "800000003", "08 Mar 2012", "0.5000", "2.6000", "1.30"));
/** The switch the profile names. */
const SWITCH = note("c.txt", block("SOLD", "ONE", "800000004", "02 Apr 2012", "100.0000", "2.7000", "270.00"), block("PURCHASED", "TWO", "800000005", "03 Apr 2012", "100.0000", "2.7000", "270.00"));

const HISTORY = {
  source: "Transaction history, synthetic",
  planNumber: "AB1234567",
  from: "2011-02-01",
  to: "2012-03-31",
  readOn: "2012-04-01",
  funds: { ONE_01: { isin: ONE, shownWorkingDaysAfterExecution: 1 }, TWO_01: { isin: TWO, shownWorkingDaysAfterExecution: 1 } },
  rows: [
    { date: "2011-03-14", name: "Av MyM Fund One Managed", code: "ONE_01", type: "Buy", units: "400.0000", order: "800000101", value: "1000.00" },
    { date: "2012-03-02", name: "Av MyM Fund Two Global Equity", code: "TWO_01", type: "Buy", units: "40.0000", order: "800000102", value: "100.00" },
    { date: "2012-03-09", name: "Av MyM Fund One Managed", code: "ONE_01", type: "Sell", units: "0.5000", order: "800000103", value: "1.30" }
  ]
};
const historyFile = (history: object = HISTORY): AvivaTradeFile => ({ filename: "history.json", text: JSON.stringify(history, null, 2), extraction: { method: "transcribed" } });

async function loadFirstStatement(vault: VaultContext) {
  const checked = checkAvivaStatements([{ filename: "statement-1.txt", text: FIRST.join("\n"), extraction: { tool: "none (text file)" } }], statementProfile);
  expect(checked.problems).toEqual([]);
  await commitAvivaStatements(prisma, vault, checked);
}

async function accountRows(vault: VaultContext) {
  const account = await findAccountByKey(prisma, vault, ACCOUNT_KEY);
  return account ? (await listLedger(prisma, vault)).filter((tx) => tx.accountId === account.id) : [];
}

const summary = (rows: Awaited<ReturnType<typeof accountRows>>) => rows.map((tx) => [tx.tradeDate.toISOString().slice(0, 10), tx.type, tx.amount.toFixed(), tx.externalId]);

async function resetDatabase() {
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
}

beforeAll(async () => {
  await prisma.$connect();
  const [database] = await prisma.$queryRaw<Array<{ name: string }>>`SELECT current_database() AS name`;
  if (database?.name !== "portfolytics_test") throw new Error(`Refusing to run integration tests against database '${database?.name}'`);
});

beforeEach(resetDatabase);

afterAll(async () => {
  await resetDatabase();
  await prisma.$disconnect();
});

describe.sequential("Aviva trade confirmations loaded through the vault", () => {
  it("skips trades the ledger has, loads the rest, adds nothing on a re-run, and rolls back", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-notes@example.com" });
    await loadFirstStatement(vault);
    const statementRows = (await accountRows(vault)).length;
    const checked = checkAvivaContractNotes([KNOWN, LATER, SWITCH], profile());
    expect(checked.problems).toEqual([]);

    const check = await checkAvivaTradesAgainstLedger(prisma, vault, checked);
    expect(check.problems).toEqual([]);
    expect(check.statementsThrough).toBe("2012-01-31");
    expect(check.matched.map((pair) => [pair.orderReference, pair.source])).toEqual([["800000001", "aviva"]]);
    expect(check.toLoad.map((trade) => trade.orderReference)).toEqual(["800000002", "800000003", "800000004", "800000005"]);
    expect(check.dispositions).toEqual({ NEW: 6 });
    expect(check.funds).toEqual([
      { isin: ONE, name: "Fund One Managed", status: "existing" },
      { isin: TWO, name: "Fund Two Global Equity", status: "existing" }
    ]);
    const payloadsBefore = (await listRawPayloadIds(prisma, vault)).length;

    const result = await commitAvivaTrades(prisma, vault, checked);
    expect(result.inserted).toBe(6);
    const added = (await accountRows(vault)).filter((tx) => tx.externalId?.startsWith("aviva-note:"));
    expect(summary(added)).toEqual([
      ["2012-03-01", TransactionType.DEPOSIT, "100", "aviva-note:AB1234567:800000002:deposit"],
      ["2012-03-01", TransactionType.BUY, "-100", "aviva-note:AB1234567:800000002:buy"],
      ["2012-03-08", TransactionType.SELL, "1.3", "aviva-note:AB1234567:800000003:sell"],
      ["2012-03-08", TransactionType.FEE, "-1.3", "aviva-note:AB1234567:800000003:fee"],
      // The switch moves no money in or out of the plan.
      ["2012-04-02", TransactionType.SELL, "270", "aviva-note:AB1234567:800000004:sell"],
      ["2012-04-03", TransactionType.BUY, "-270", "aviva-note:AB1234567:800000005:buy"]
    ]);
    // The statement's cash (-0.50 at its end) is unchanged by the confirmations' rows.
    expect(result.cash.toFixed(2)).toBe("-0.50");
    expect(result.units.map(({ isin, units }) => [isin, units.toFixed()])).toEqual([
      [ONE, "479"],
      [TWO, "230"]
    ]);

    // Stored first: the text of the confirmations that supplied new trades, not the one already known.
    expect(await listRawPayloadIds(prisma, vault)).toHaveLength(payloadsBefore + 1);
    const raw = await getRawPayloadWithContent(prisma, vault, result.rawPayloadId as string);
    expect(raw?.provider).toBe("aviva-contract-note");
    expect(raw?.content).toBe(`==== b.txt\n${LATER.text}\n==== c.txt\n${SWITCH.text}`);
    expect(raw?.metadata).toMatchObject({ planNumber: "AB1234567", files: [{ file: "b.txt" }, { file: "c.txt" }] });

    const again = await commitAvivaTrades(prisma, vault, checkAvivaContractNotes([KNOWN, LATER, SWITCH], profile()));
    expect(again).toMatchObject({ batchId: null, rawPayloadId: null, inserted: 0 });
    expect(again.check.loadedEarlier).toBe(4);
    expect(again.check.toLoad).toEqual([]);
    expect(await accountRows(vault)).toHaveLength(statementRows + 6);
    expect(await listRawPayloadIds(prisma, vault)).toHaveLength(payloadsBefore + 1);

    await rollbackImportBatch(prisma, vault, result.batchId as string);
    expect(await accountRows(vault)).toHaveLength(statementRows);
    const afterRollback = await checkAvivaTradesAgainstLedger(prisma, vault, checkAvivaContractNotes([KNOWN, LATER, SWITCH], profile()));
    expect(afterRollback.toLoad).toHaveLength(4);
    expect(afterRollback.loadedEarlier).toBe(0);
  });

  it("writes nothing when the same trades were loaded between its check and its commit", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-notes-race@example.com" });
    await loadFirstStatement(vault);
    const checked = checkAvivaContractNotes([KNOWN, LATER, SWITCH], profile());
    const racing = racingClient(prisma);
    racing.beforeNextCommit(async () => {
      await commitAvivaTrades(prisma, vault, checked);
    });

    await expect(commitAvivaTrades(racing.client, vault, checked)).rejects.toBeInstanceOf(LoaderCommitRefused);
    expect(racing.fired).toBe(1);
    // The other run's six rows, once; no second batch, committed or staged.
    expect((await accountRows(vault)).filter((tx) => tx.externalId?.startsWith("aviva-note:"))).toHaveLength(6);
    const noteBatches = (await listImportBatches(prisma, vault)).filter((batch) => batch.filename?.startsWith("aviva-contract-notes"));
    expect(noteBatches.map((batch) => batch.status)).toEqual(["COMMITTED"]);
  });

  it("refuses a trade in a statement's period that the statement does not have, having written nothing", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-notes-covered@example.com" });
    await loadFirstStatement(vault);
    const batches = (await listImportBatches(prisma, vault)).length;
    const missing = note("d.txt", block("PURCHASED", "ONE", "800000006", "01 Jun 2011", "10.0000", "2.5000", "25.00"));
    const checked = checkAvivaContractNotes([missing, LATER], profile());
    await expect(commitAvivaTrades(prisma, vault, checked)).rejects.toMatchObject({
      problems: ["order 800000006 (2011-06-01 BUY 10 Av MyM Fund One Managed) is not in the statement that covers its date"]
    });
    expect(await listImportBatches(prisma, vault)).toHaveLength(batches);
    expect((await accountRows(vault)).some((tx) => tx.externalId?.startsWith("aviva-note:"))).toBe(false);
  });

  it("refuses a sale too large to be a charge, and a plan whose statements are not loaded", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-notes-refused@example.com" });
    const empty = await checkAvivaTradesAgainstLedger(prisma, vault, checkAvivaContractNotes([LATER], profile()));
    expect(empty.problems).toEqual(["account aviva_mymoney:main does not exist; load the plan's statements first"]);

    await loadFirstStatement(vault);
    const tight = checkAvivaContractNotes([LATER], profile({ chargeSalesUpTo: "1.00" }));
    const error = await commitAvivaTrades(prisma, vault, tight).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AvivaTradesImportRefused);
    expect((error as AvivaTradesImportRefused).problems).toEqual([expect.stringMatching(/^2012-03-08: the sale of GB00AAAAAAA6 for 1\.30 is above the largest charge sale the profile allows \(1\.00\)/)]);
    expect((await accountRows(vault)).some((tx) => tx.externalId?.startsWith("aviva-note:"))).toBe(false);
  });

  it("loads a transcribed history, refusing a new trade it cannot date, and then counts its rows as the ledger's", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-history@example.com" });
    await loadFirstStatement(vault);

    const undated = { ...HISTORY, funds: { ...HISTORY.funds, TWO_X: { isin: TWO } }, rows: HISTORY.rows.map((row) => (row.code === "TWO_01" ? { ...row, code: "TWO_X" } : row)) };
    const refused = await checkAvivaTradesAgainstLedger(prisma, vault, checkAvivaTransactionHistory(historyFile(undated), profile()));
    expect(refused.problems).toEqual(["order 800000102 (Av MyM Fund Two Global Equity) is new, and the history file does not say how its fund's dates relate to execution dates"]);

    const file = historyFile();
    const result = await commitAvivaTrades(prisma, vault, checkAvivaTransactionHistory(file, profile()));
    expect(result.check.matched.map((pair) => [pair.orderReference, pair.source])).toEqual([["800000101", "aviva"]]);
    expect(result.check.dateAgreement).toEqual({ aviva: { same: 0, all: 1 } });
    expect(result.inserted).toBe(4);
    expect(summary((await accountRows(vault)).filter((tx) => tx.externalId?.startsWith("aviva-history:")))).toEqual([
      ["2012-03-01", TransactionType.DEPOSIT, "100", "aviva-history:AB1234567:800000102:deposit"],
      ["2012-03-01", TransactionType.BUY, "-100", "aviva-history:AB1234567:800000102:buy"],
      ["2012-03-08", TransactionType.SELL, "1.3", "aviva-history:AB1234567:800000103:sell"],
      ["2012-03-08", TransactionType.FEE, "-1.3", "aviva-history:AB1234567:800000103:fee"]
    ]);
    // The history's JSON is stored exactly as read.
    const raw = await getRawPayloadWithContent(prisma, vault, result.rawPayloadId as string);
    expect(raw).toMatchObject({ provider: "aviva-transaction-history", content: file.text });

    // A re-run adds nothing, and confirmations of the same trades find the history's rows.
    expect((await commitAvivaTrades(prisma, vault, checkAvivaTransactionHistory(historyFile(), profile()))).inserted).toBe(0);
    const notes = await checkAvivaTradesAgainstLedger(prisma, vault, checkAvivaContractNotes([LATER], profile()));
    expect(notes.matched.map((pair) => [pair.orderReference, pair.source])).toEqual([
      ["800000002", "aviva-history"],
      ["800000003", "aviva-history"]
    ]);
    expect(notes.toLoad).toEqual([]);
  });
});
