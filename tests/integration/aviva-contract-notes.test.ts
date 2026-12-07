/**
 * The Aviva trade-confirmation loader (src/lib/import/aviva-contract-note-load.ts) against
 * Postgres with a real vault user. The plan's first yearly statement is loaded through the
 * statement loader (synthetic, tests/fixtures/aviva-statements.ts); then confirmations and a
 * transcribed transaction history are matched against it: trades the ledger has are skipped,
 * the rest are loaded, a re-run adds nothing, and a rollback takes the batch away. The history
 * shows a trade under the order number its confirmation prints. Every plan number, order, fund,
 * date, and figure is invented.
 */
import { PrismaClient, TransactionType } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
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
if (!isTestDatabase(new URL(testDatabaseUrl).pathname.replace(/^\//, ""))) {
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
    { date: "2011-03-14", name: "Av MyM Fund One Managed", code: "ONE_01", type: "Buy", units: "400.0000", order: "800000001", value: "1000.00" },
    { date: "2012-03-02", name: "Av MyM Fund Two Global Equity", code: "TWO_01", type: "Buy", units: "40.0000", order: "800000002", value: "100.00" },
    { date: "2012-03-09", name: "Av MyM Fund One Managed", code: "ONE_01", type: "Sell", units: "0.5000", order: "800000003", value: "1.30" }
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
  if (!isTestDatabase(database?.name)) throw new Error(`Refusing to run integration tests against database '${database?.name}'`);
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

    expect(await listRawPayloadIds(prisma, vault)).toHaveLength(payloadsBefore + 1);
    const raw = await getRawPayloadWithContent(prisma, vault, result.rawPayloadId as string);
    expect(raw?.provider).toBe("aviva-contract-note");
    // Stored first: the text of every confirmation that supplied a new trade or a new match.
    expect(raw?.content).toBe(`==== a.txt\n${KNOWN.text}\n==== b.txt\n${LATER.text}\n==== c.txt\n${SWITCH.text}`);
    expect(raw?.metadata).toMatchObject({ planNumber: "AB1234567", files: [{ file: "a.txt" }, { file: "b.txt" }, { file: "c.txt" }] });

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
    expect(refused.problems).toEqual(["order 800000002 (Av MyM Fund Two Global Equity) is new, and the history file does not say how its fund's dates relate to execution dates"]);

    const file = historyFile();
    const result = await commitAvivaTrades(prisma, vault, checkAvivaTransactionHistory(file, profile()));
    expect(result.check.matched.map((pair) => [pair.orderReference, pair.source])).toEqual([["800000001", "aviva"]]);
    expect(result.check.dateAgreement).toEqual({ aviva: { same: 0, all: 1 } });
    expect(result.inserted).toBe(4);
    expect(summary((await accountRows(vault)).filter((tx) => tx.externalId?.startsWith("aviva-history:")))).toEqual([
      ["2012-03-01", TransactionType.DEPOSIT, "100", "aviva-history:AB1234567:800000002:deposit"],
      ["2012-03-01", TransactionType.BUY, "-100", "aviva-history:AB1234567:800000002:buy"],
      ["2012-03-08", TransactionType.SELL, "1.3", "aviva-history:AB1234567:800000003:sell"],
      ["2012-03-08", TransactionType.FEE, "-1.3", "aviva-history:AB1234567:800000003:fee"]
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

  it("never lets a statement row answer for a second order, nor for a trade whose value differs", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-notes-claims@example.com" });
    await loadFirstStatement(vault);
    const first = await commitAvivaTrades(prisma, vault, checkAvivaContractNotes([KNOWN, LATER], profile()));
    expect(first.check.matched.map((pair) => pair.orderReference)).toEqual(["800000001"]);
    expect(first.check.matched[0].dedupKey).not.toBe("");

    // Another order with the same economics as the one the statement row already answers for.
    const twin = note("h.txt", block("PURCHASED", "ONE", "800000009", "12 Mar 2011", "400.0000", "2.5000", "1,000.00"));
    const second = await checkAvivaTradesAgainstLedger(prisma, vault, checkAvivaContractNotes([twin], profile()));
    expect(second.matched).toEqual([]);
    expect(second.problems).toEqual(["order 800000009 (2011-03-12 BUY 400 Av MyM Fund One Managed) is not in the statement that covers its date"]);

    // The statement's units, but ten pounds more: not the statement's trade, and the order is bound to that row.
    const dearer = note("i.txt", block("PURCHASED", "ONE", "800000001", "12 Mar 2011", "400.0000", "2.5250", "1,010.00"));
    const third = await checkAvivaTradesAgainstLedger(prisma, vault, checkAvivaContractNotes([dearer], profile()));
    expect(third.problems).toEqual([
      "order 800000001 (2011-03-12 BUY 400 of GB00AAAAAAA6 for 1010.00) was recorded by an earlier run as answering for a ledger row it no longer agrees with; roll back the batch that recorded it, then load again"
    ]);
    // Under a number no run has recorded, the same trade is simply not the statement's.
    const unbound = note("i2.txt", block("PURCHASED", "ONE", "800000019", "12 Mar 2011", "400.0000", "2.5250", "1,010.00"));
    const fourth = await checkAvivaTradesAgainstLedger(prisma, vault, checkAvivaContractNotes([unbound], profile()));
    expect(fourth.problems).toEqual(["order 800000019 (2011-03-12 BUY 400 Av MyM Fund One Managed) is not in the statement that covers its date"]);
  });

  it("refuses half a switch, and finds the other half in the ledger on a later run", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-notes-switch@example.com" });
    await loadFirstStatement(vault);
    const purchaseOnly = note("g.txt", block("PURCHASED", "TWO", "800000005", "03 Apr 2012", "100.0000", "2.7000", "270.00"));
    const refused = await checkAvivaTradesAgainstLedger(prisma, vault, checkAvivaContractNotes([purchaseOnly], profile()));
    expect(refused.problems).toEqual([
      'switch "Synthetic switch from Fund One to Fund Two" is incomplete: its SELL of GB00AAAAAAA6 on 2012-04-02 for 270.00 is neither among the trades given nor in the ledger without a cash leg of its own; give that trade\'s confirmation, or correct the switch in the profile'
    ]);
    expect(await accountRows(vault).then((rows) => rows.some((tx) => tx.externalId?.startsWith("aviva-note:")))).toBe(false);

    await commitAvivaTrades(prisma, vault, checkAvivaContractNotes([SWITCH], profile()));
    const again = await checkAvivaTradesAgainstLedger(prisma, vault, checkAvivaContractNotes([purchaseOnly], profile()));
    expect(again.problems).toEqual([]);
    expect(again.toLoad).toEqual([]);
    expect(again.loadedEarlier).toBe(1);
  });

  it("refuses a re-run under a changed cash rule until the earlier batch is rolled back", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-notes-rule@example.com" });
    await loadFirstStatement(vault);
    const loaded = await commitAvivaTrades(prisma, vault, checkAvivaContractNotes([LATER], profile()));
    const plain = avivaContractNoteProfileSchema.parse({ account: ACCOUNT, planNumber: "AB1234567", funds });
    const changed = await checkAvivaTradesAgainstLedger(prisma, vault, checkAvivaContractNotes([LATER], plain));
    expect(changed.problems).toEqual([
      `order 800000003 is in the ledger as fee FEE -1.30; sell SELL 1.30, but under this profile it would be sell SELL 1.30; withdrawal WITHDRAWAL -1.30; roll back batch(es) ${loaded.batchId} first`
    ]);
    await rollbackImportBatch(prisma, vault, loaded.batchId as string);
    const reloaded = await commitAvivaTrades(prisma, vault, checkAvivaContractNotes([LATER], plain));
    expect(reloaded.inserted).toBe(4);
  });

  it("refuses a plan no committed statement ties to the account, and a statement of the plan in another account", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-notes-binding@example.com" });
    await loadFirstStatement(vault);
    const otherPlan = avivaContractNoteProfileSchema.parse({ account: ACCOUNT, planNumber: "ZZ7654321", funds, internalCash: INTERNAL_CASH });
    const copied = note("z.txt", ...[block("PURCHASED", "TWO", "800000002", "01 Mar 2012", "40.0000", "2.5000", "100.00")].map((lines) => lines.map((line) => line.replace("AB1234567", "ZZ7654321"))));
    const unbound = await checkAvivaTradesAgainstLedger(prisma, vault, checkAvivaContractNotes([copied], otherPlan));
    expect(unbound.problems).toEqual(["no committed yearly statement ties plan ZZ7654321 to account aviva_mymoney:main; load the plan's statements into that account first"]);

    const elsewhere = avivaProfileSchema.parse({ account: { ...ACCOUNT, durableKey: "other", name: "Other pension" }, planNumber: "AB1234567", funds });
    const statement = checkAvivaStatements([{ filename: "statement-1.txt", text: FIRST.join("\n"), extraction: { tool: "none (text file)" } }], elsewhere);
    expect(statement.problems).toEqual([]);
    await commitAvivaStatements(prisma, vault, statement);
    const split = await checkAvivaTradesAgainstLedger(prisma, vault, checkAvivaContractNotes([LATER], profile()));
    expect(split.problems).toEqual([expect.stringMatching(/^a committed statement of plan AB1234567 \(batch \S+\) is in another account than aviva_mymoney:main/)]);
  });

  it("gives a trade the same rows however the trades of its day are split between runs", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-notes-sameday@example.com" });
    await loadFirstStatement(vault);
    const first = note("e.txt", block("PURCHASED", "TWO", "800000010", "05 Mar 2012", "10.0000", "2.5000", "25.00"));
    const second = note("f.txt", block("PURCHASED", "ONE", "800000011", "05 Mar 2012", "4.0000", "2.5000", "10.00"));
    expect((await commitAvivaTrades(prisma, vault, checkAvivaContractNotes([first], profile()))).inserted).toBe(2);
    expect((await commitAvivaTrades(prisma, vault, checkAvivaContractNotes([first, second], profile()))).inserted).toBe(2);
    const both = await checkAvivaTradesAgainstLedger(prisma, vault, checkAvivaContractNotes([second, first], profile()));
    expect(both.problems).toEqual([]);
    expect(both.toLoad).toEqual([]);
    expect(both.loadedEarlier).toBe(2);
  });

  it("refuses a history row whose value disagrees with the confirmation already loaded for its order", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-history-typo@example.com" });
    await loadFirstStatement(vault);
    await commitAvivaTrades(prisma, vault, checkAvivaContractNotes([LATER], profile()));
    const typo = { ...HISTORY, rows: HISTORY.rows.map((row) => (row.order === "800000002" ? { ...row, value: "101.00" } : row)) };
    const check = await checkAvivaTradesAgainstLedger(prisma, vault, checkAvivaTransactionHistory(historyFile(typo), profile()));
    expect(check.problems).toEqual([expect.stringMatching(/^order 800000002 is in the ledger as 2012-03-01 BUY 40 of GB00BBBBBBB2 for 100\.00, and here as 2012-03-01 BUY 40 of GB00BBBBBBB2 for 101\.00; roll back/)]);
  });

  it("records a match even when every trade is already in the ledger, so a second order cannot take the same row", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-notes-match-only@example.com" });
    await loadFirstStatement(vault);
    const rowsBefore = (await accountRows(vault)).length;
    const first = await commitAvivaTrades(prisma, vault, checkAvivaContractNotes([KNOWN], profile()));
    expect(first.check.toLoad).toEqual([]);
    expect(first.check.newMatches).toBe(1);
    expect(first.inserted).toBe(0);
    expect(first.batchId).not.toBeNull();
    expect(await accountRows(vault)).toHaveLength(rowsBefore);
    const raw = await getRawPayloadWithContent(prisma, vault, first.rawPayloadId as string);
    expect(raw?.content).toBe(`==== a.txt\n${KNOWN.text}`);
    expect(raw?.metadata).toMatchObject({ alreadyInLedger: [{ orderReference: "800000001" }] });

    // The same run again records nothing new and stores nothing.
    const again = await commitAvivaTrades(prisma, vault, checkAvivaContractNotes([KNOWN], profile()));
    expect(again).toMatchObject({ batchId: null, inserted: 0, check: { newMatches: 0 } });

    // Another order with the same economics, in a run of its own: the statement row is taken.
    const twin = note("h.txt", block("PURCHASED", "ONE", "800000009", "12 Mar 2011", "400.0000", "2.5000", "1,000.00"));
    const second = await checkAvivaTradesAgainstLedger(prisma, vault, checkAvivaContractNotes([twin], profile()));
    expect(second.matched).toEqual([]);
    expect(second.problems).toEqual(["order 800000009 (2011-03-12 BUY 400 Av MyM Fund One Managed) is not in the statement that covers its date"]);

    // Rolling the match's batch back releases the row.
    await rollbackImportBatch(prisma, vault, first.batchId as string);
    const released = await checkAvivaTradesAgainstLedger(prisma, vault, checkAvivaContractNotes([twin], profile()));
    expect(released.problems).toEqual([]);
    expect(released.matched.map((pair) => pair.orderReference)).toEqual(["800000009"]);
  });

  it("refuses a match-only run whose row another order took between its check and its commit", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-notes-match-race@example.com" });
    await loadFirstStatement(vault);
    const twin = note("h.txt", block("PURCHASED", "ONE", "800000009", "12 Mar 2011", "400.0000", "2.5000", "1,000.00"));
    const racing = racingClient(prisma);
    racing.beforeNextCommit(async () => {
      await commitAvivaTrades(prisma, vault, checkAvivaContractNotes([twin], profile()));
    });
    await expect(commitAvivaTrades(racing.client, vault, checkAvivaContractNotes([KNOWN], profile()))).rejects.toBeInstanceOf(LoaderCommitRefused);
    expect(racing.fired).toBe(1);
    const committed = (await listImportBatches(prisma, vault)).filter((batch) => batch.filename?.startsWith("aviva-contract-notes") && batch.status === "COMMITTED");
    expect(committed).toHaveLength(1);
  });

  it("writes nothing and reports nothing new when an identical match-only run recorded the same matches between its check and its commit", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-notes-match-twin-race@example.com" });
    await loadFirstStatement(vault);
    const racing = racingClient(prisma);
    let other: Awaited<ReturnType<typeof commitAvivaTrades>> | undefined;
    racing.beforeNextCommit(async () => {
      other = await commitAvivaTrades(prisma, vault, checkAvivaContractNotes([KNOWN], profile()));
    });
    const before = await listRawPayloadIds(prisma, vault);
    const result = await commitAvivaTrades(racing.client, vault, checkAvivaContractNotes([KNOWN], profile()));
    expect(racing.fired).toBe(1);
    expect(other?.batchId).not.toBeNull();
    expect(result).toMatchObject({ batchId: null, rawPayloadId: null, inserted: 0, check: { newMatches: 0, newMatchKeys: [] } });
    const committed = (await listImportBatches(prisma, vault)).filter((batch) => batch.filename?.startsWith("aviva-contract-notes"));
    expect(committed.map((batch) => [batch.id, batch.status])).toEqual([[other?.batchId, "COMMITTED"]]);
    // Only the other run's evidence was kept; this run's staged input was discarded.
    expect((await listRawPayloadIds(prisma, vault)).length).toBe(before.length + 1);
  });

  it("keeps what a match-only order's confirmation printed and refuses a re-run that prints it differently", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-notes-match-printed@example.com" });
    await loadFirstStatement(vault);
    const first = await commitAvivaTrades(prisma, vault, checkAvivaContractNotes([KNOWN], profile()));
    const raw = await getRawPayloadWithContent(prisma, vault, first.rawPayloadId as string);
    expect(raw?.metadata).toMatchObject({ alreadyInLedger: [{ orderReference: "800000001", printed: expect.stringContaining("12 Mar 2011") }] });

    expect((await checkAvivaTradesAgainstLedger(prisma, vault, checkAvivaContractNotes([KNOWN], profile()))).problems).toEqual([]);
    const retimed = note("a2.txt", block("PURCHASED", "ONE", "800000001", "12 Mar 2011", "400.0000", "2.5000", "1,000.00").map((line) => line.replace("23:59:00.000", "12:00:00.000")));
    const changed = await checkAvivaTradesAgainstLedger(prisma, vault, checkAvivaContractNotes([retimed], profile()));
    expect(changed.problems).toEqual([
      `order 800000001 was matched to a ledger row from a confirmation that prints it differently (execution date or time, settlement date, order type, fund code, or name); roll back batch(es) ${first.batchId} first, then load again`
    ]);
    // A history of the same order is another kind of evidence and prints other things.
    const fromHistory = checkAvivaTransactionHistory(historyFile({ ...HISTORY, rows: [HISTORY.rows[0]] }), profile());
    expect((await checkAvivaTradesAgainstLedger(prisma, vault, fromHistory)).problems).toEqual([]);

    await rollbackImportBatch(prisma, vault, first.batchId as string);
    expect((await commitAvivaTrades(prisma, vault, checkAvivaContractNotes([retimed], profile()))).batchId).not.toBeNull();
  });

  it("refuses to roll back the batch whose row a committed match record names, until the match's batch is rolled back", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-notes-match-rollback@example.com" });
    await loadFirstStatement(vault);
    const [statement] = (await listImportBatches(prisma, vault)).filter((batch) => batch.status === "COMMITTED");
    const match = await commitAvivaTrades(prisma, vault, checkAvivaContractNotes([KNOWN], profile()));
    expect(match.batchId).not.toBeNull();

    await expect(rollbackImportBatch(prisma, vault, statement.id)).rejects.toMatchObject({
      status: 409,
      code: "MATCH_RECORDED",
      message: `This batch cannot be rolled back while committed batch(es) ${match.batchId} record one of its rows as answering for a trade they confirm; roll back that batch first`
    });
    await rollbackImportBatch(prisma, vault, match.batchId as string);
    await expect(rollbackImportBatch(prisma, vault, statement.id)).resolves.toMatchObject({ status: "ROLLED_BACK" });
  });

  it("refuses a match whose statement row was replaced between its check and its commit, so the record never names a row that is gone (review finding 5)", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-notes-match-replaced@example.com" });
    await loadFirstStatement(vault);
    const [original] = (await listImportBatches(prisma, vault)).filter((batch) => batch.status === "COMMITTED");
    // Between the check and the commit, the statement is rolled back and loaded again: the row
    // that answers for the order has the same import identity and a new id.
    const racing = racingClient(prisma);
    racing.beforeNextCommit(async () => {
      await rollbackImportBatch(prisma, vault, original.id);
      await loadFirstStatement(vault);
    });
    await expect(commitAvivaTrades(racing.client, vault, checkAvivaContractNotes([KNOWN], profile()))).rejects.toBeInstanceOf(LoaderCommitRefused);
    expect(racing.fired).toBe(1);
    expect((await listImportBatches(prisma, vault)).filter((batch) => batch.filename?.startsWith("aviva-contract-notes") && batch.status === "COMMITTED")).toEqual([]);

    // A run staged again records the replacement row, whose batch it then holds.
    const [replacement] = (await listImportBatches(prisma, vault)).filter((batch) => batch.status === "COMMITTED");
    const match = await commitAvivaTrades(prisma, vault, checkAvivaContractNotes([KNOWN], profile()));
    expect(match.batchId).not.toBeNull();
    await expect(rollbackImportBatch(prisma, vault, replacement.id)).rejects.toMatchObject({ status: 409, code: "MATCH_RECORDED" });
  });

  it("lets a confirmation batch be rolled back though a later run's record names its rows, which name their own order", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-notes-own-rollback@example.com" });
    await loadFirstStatement(vault);
    const loaded = await commitAvivaTrades(prisma, vault, checkAvivaContractNotes([LATER], profile()));
    // A later run that records a new match also records the orders loaded earlier.
    const later = await commitAvivaTrades(prisma, vault, checkAvivaContractNotes([KNOWN, LATER], profile()));
    expect(later.check.matched.map((pair) => pair.source).sort()).toEqual(["aviva", "aviva-note", "aviva-note"]);
    await expect(rollbackImportBatch(prisma, vault, loaded.batchId as string)).resolves.toMatchObject({ status: "ROLLED_BACK" });
  });

  it("never completes a switch with a sale whose proceeds a fee already spent, nor with one sale for two legs", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-notes-switch-cash@example.com" });
    await loadFirstStatement(vault);
    // The sale of 8 March pays a charge: its proceeds leave as a fee.
    await commitAvivaTrades(prisma, vault, checkAvivaContractNotes([LATER], profile()));
    const feeFunded = profile({
      ...INTERNAL_CASH,
      switches: [
        {
          note: "Synthetic switch funded by the charged sale",
          trades: [
            { date: "2012-03-08", fund: ONE, side: "SELL", value: "1.30" },
            { date: "2012-03-09", fund: TWO, side: "BUY", value: "1.30" }
          ]
        }
      ]
    });
    const purchase = note("j.txt", block("PURCHASED", "TWO", "800000012", "09 Mar 2012", "0.5000", "2.6000", "1.30"));
    const spent = await checkAvivaTradesAgainstLedger(prisma, vault, checkAvivaContractNotes([purchase], feeFunded));
    expect(spent.problems).toEqual([expect.stringMatching(/^switch "Synthetic switch funded by the charged sale" is incomplete: its SELL of GB00AAAAAAA6 on 2012-03-08 for 1\.30 is neither among/)]);

    // The switch of 2 April loads; a profile that names its one sale twice cannot use it for both.
    await commitAvivaTrades(prisma, vault, checkAvivaContractNotes([SWITCH], profile()));
    const twice = profile({
      ...INTERNAL_CASH,
      switches: [
        {
          note: "Synthetic switch naming one sale twice",
          trades: [
            { date: "2012-04-02", fund: ONE, side: "SELL", value: "270.00" },
            { date: "2012-04-02", fund: ONE, side: "SELL", value: "270.00" },
            { date: "2012-04-05", fund: TWO, side: "BUY", value: "540.00" }
          ]
        }
      ]
    });
    const bigger = note("k.txt", block("PURCHASED", "TWO", "800000013", "05 Apr 2012", "200.0000", "2.7000", "540.00"));
    const doubled = await checkAvivaTradesAgainstLedger(prisma, vault, checkAvivaContractNotes([bigger], twice));
    expect(doubled.problems).toEqual([expect.stringMatching(/^switch "Synthetic switch naming one sale twice" is incomplete: its SELL of GB00AAAAAAA6 on 2012-04-02 for 270\.00 is neither among/)]);
  });

  it("refuses a re-run whose confirmation prints the loaded order differently, and recognises its own orders by any reference it reads", async () => {
    const { vault } = await createVaultUser(prisma, { email: "aviva-notes-printed@example.com" });
    await loadFirstStatement(vault);
    const loaded = await commitAvivaTrades(prisma, vault, checkAvivaContractNotes([LATER], profile()));
    const retimed = note("b2.txt", ...LATER.text.split("\n").slice(3, -1).join("\n").replace("01 Mar 2012 23:59:00.000", "01 Mar 2012 12:00:00.000").split("\n").map((line) => [line]));
    const changed = await checkAvivaTradesAgainstLedger(prisma, vault, checkAvivaContractNotes([retimed], profile()));
    expect(changed.problems).toEqual([
      `order 800000002 was loaded from a confirmation that prints it differently (execution date or time, settlement date, order type, fund code, or name); roll back batch(es) ${loaded.batchId} first, then load again`
    ]);

    const lettered = note("l.txt", block("PURCHASED", "TWO", "AB-800000020", "06 Mar 2012", "4.0000", "2.5000", "10.00"));
    expect((await commitAvivaTrades(prisma, vault, checkAvivaContractNotes([lettered], profile()))).inserted).toBe(2);
    const rerun = await checkAvivaTradesAgainstLedger(prisma, vault, checkAvivaContractNotes([lettered], profile()));
    expect(rerun).toMatchObject({ problems: [], loadedEarlier: 1, toLoad: [] });
    const dearer = note("m.txt", block("PURCHASED", "TWO", "AB-800000020", "06 Mar 2012", "4.0000", "2.5025", "10.01"));
    const refused = await checkAvivaTradesAgainstLedger(prisma, vault, checkAvivaContractNotes([dearer], profile()));
    expect(refused.problems).toEqual([expect.stringMatching(/^order AB-800000020 is in the ledger as 2012-03-06 BUY 4 of GB00BBBBBBB2 for 10\.00, and here as .* for 10\.01; roll back/)]);
  });
});
