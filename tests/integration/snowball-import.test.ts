/**
 * The Snowball loader (src/lib/import/snowball-load.ts) against Postgres with a real vault user:
 * a cutoff that holds rows out, a pension's named switch (no cash rows) and charge sale (a fee),
 * a sale too large to be a charge that stops the import, a profile outside the institution
 * catalogue, an identical re-run that adds nothing, and the account-wide checks: earlier
 * Snowball rows a re-run would not write, another source's rows in the file's period, and the
 * holdings at a supersededThrough handoff. Every export and statement is synthetic.
 */
import { PrismaClient, RawPayloadKind, TransactionSource, TransactionType } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import { Decimal } from "@/lib/decimal";
import { checkSnowballExport, snowballProfileSchema, type SnowballProfile } from "@/lib/import/snowball";
import { checkSnowballAgainstLedger, commitSnowballExport, SnowballImportRefused } from "@/lib/import/snowball-load";
import { LoaderCommitRefused } from "@/lib/import/loader-commit";
import { commitImportBatch, createImportPreview, rollbackImportBatch } from "@/lib/ledger/ingestion";
import type { CanonicalTransaction } from "@/lib/ledger/types";
import { storeRawPayload } from "@/lib/raw-payloads";
import type { VaultContext } from "@/lib/vault/context";
import { findAccountByKey } from "@/lib/vault/repos/accounts";
import { listImportBatches } from "@/lib/vault/repos/import-batches";
import { getRawPayloadWithContent, listRawPayloadIds } from "@/lib/vault/repos/raw-payloads";
import { listLedger } from "@/lib/vault/repos/transactions";
import { racingClient } from "./helpers/race";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
if (!isTestDatabase(new URL(testDatabaseUrl).pathname.replace(/^\//, ""))) {
  throw new Error("Refusing to run integration tests against a database not named portfolytics_test");
}

const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

const HEADER = "Event,Date,Symbol,Price,Quantity,Currency,FeeTax,Exchange,FeeCurrency,DoNotAdjustCash,Note";
const csv = (...rows: string[]) => [HEADER, ...rows].join("\n");

const OLD = "GB00B0000018";
const NEW_A = "GB00B0000026";
const NEW_B = "GB00B0000034";

/** A pension: a contribution, a charge sale, a switch from one fund into two, another contribution. */
const PENSION = csv(
  `"BUY","2025-02-03 00:00:00","${OLD}","2","1500","GBP","0","EUFUND","GBP","False",""`,
  `"SELL","2025-02-07 00:00:00","${OLD}","2.1","3","GBP","0","EUFUND","GBP","False",""`,
  `"SELL","2025-02-18 00:00:00","${OLD}","2.2","1000","GBP","0","EUFUND","GBP","False",""`,
  `"BUY","2025-02-19 00:00:00","${NEW_A}","5","240","GBP","0","EUFUND","GBP","False",""`,
  `"BUY","2025-02-20 00:00:00","${NEW_B}","4","250","GBP","0","EUFUND","GBP","False",""`,
  `"BUY","2025-03-03 00:00:00","${NEW_B}","4","30","GBP","0","EUFUND","GBP","False",""`
);

const pensionProfile = (internalCash?: SnowballProfile["internalCash"], slug = "aviva_mymoney") =>
  snowballProfileSchema.parse({
    account: { institutionSlug: slug, institutionName: "Any name", durableKey: "plan", name: "Pension test", accountType: "PENSION", currency: "GBP" },
    instruments: { [OLD]: { name: "Synthetic Old Fund" }, [NEW_A]: { name: "Synthetic Fund A" }, [NEW_B]: { name: "Synthetic Fund B" } },
    ...(internalCash ? { internalCash } : {})
  });

const SWITCH = {
  switches: [
    {
      note: "Switch out of the old fund",
      trades: [
        { date: "2025-02-18", fund: OLD, side: "SELL" as const, value: "2200.00" },
        { date: "2025-02-19", fund: NEW_A, side: "BUY" as const, value: "1200.00" },
        { date: "2025-02-20", fund: NEW_B, side: "BUY" as const, value: "1000.00" }
      ]
    }
  ],
  chargeSalesUpTo: "25.00"
};

/** A brokerage account whose own statements are loaded up to the end of 2023. */
const BROKERAGE = csv(
  '"BUY","2023-03-01 00:00:00","SYNA","20","10","USD","0","NASDAQ","","False",""',
  '"BUY","2023-12-29 00:00:00","SYNA","22","5","USD","0","NASDAQ","","False",""',
  '"SELL","2024-02-05 00:00:00","SYNA","25","8","USD","0","NASDAQ","","False",""',
  '"DIVIDEND","2024-03-15 00:00:00","SYNA","0","1.4","USD","0","NASDAQ","","False",""'
);
const brokerageProfile = snowballProfileSchema.parse({
  account: { institutionSlug: "schwab", institutionName: "Any name", durableKey: "brokerage", name: "Brokerage test", accountType: "GIA", currency: "USD" },
  instruments: { SYNA: { name: "Synthetic A Corp" } },
  supersededThrough: "2023-12-31"
});

const BROKERAGE_ACCOUNT = { institutionSlug: "schwab", durableKey: "brokerage", name: "Brokerage test", accountType: "GIA" as const, currency: "USD" };
const SYNA = { symbol: "SYNA", exchange: "NASDAQ", name: "Synthetic A Corp", currency: "USD" };

/** Commits rows of another source (a broker statement) into the ledger, as its own importer would. */
async function commitOtherSource(vault: VaultContext, rows: Array<Omit<CanonicalTransaction, "source" | "account" | "currency">>) {
  const raw = await storeRawPayload({ prisma, vault, kind: RawPayloadKind.CSV_TEXT, provider: "synthetic-statement", sourceRef: "statement.csv", content: "synthetic statement" });
  const transactions = rows.map((row) => ({ source: TransactionSource.CSV, account: BROKERAGE_ACCOUNT, currency: "USD", fees: "0", taxes: "0", ...row }));
  const preview = await createImportPreview({ prisma, vault, filename: "statement.csv", rawPayloadId: raw.id, provider: "synthetic-statement", source: TransactionSource.CSV, transactions });
  return commitImportBatch(prisma, vault, preview.id);
}

/** The broker's statements up to the end of 2023: the 15 SYNA the Snowball file also holds then. */
const seedStatement = (vault: VaultContext, units = "15") =>
  commitOtherSource(vault, [
    { type: TransactionType.DEPOSIT, tradeDate: new Date("2023-12-29T12:00:00Z"), amount: "310", externalId: "statement:1:deposit" },
    { type: TransactionType.BUY, tradeDate: new Date("2023-12-29T12:00:01Z"), amount: "-310", quantity: units, price: "20.6666", instrument: SYNA, externalId: "statement:1:buy" }
  ]);

const snowballRows = async (vault: VaultContext, key: string) => (await accountRows(vault, key)).filter((tx) => tx.externalId?.startsWith("snowball:"));

async function accountRows(vault: VaultContext, key: string) {
  const account = await findAccountByKey(prisma, vault, key);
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

describe.sequential("Snowball exports loaded through the vault", () => {
  it("holds out the rows a cutoff covers, stores the file first, and adds nothing on an identical re-run", async () => {
    const { vault } = await createVaultUser(prisma, { email: "snowball-cutoff@example.com" });
    await seedStatement(vault);
    const payloadsBefore = (await listRawPayloadIds(prisma, vault)).length;
    const checked = checkSnowballExport({ filename: "brokerage.csv", content: BROKERAGE }, brokerageProfile);
    expect(checked.problems).toEqual([]);
    expect(checked.parsed?.heldOut.map((row) => [row.line, row.reason])).toEqual([
      [2, "SUPERSEDED"],
      [3, "SUPERSEDED"]
    ]);

    const before = await checkSnowballAgainstLedger(prisma, vault, checked);
    expect(before).toEqual({
      account: "exists",
      dispositions: { NEW: 4 },
      newCount: 4,
      instruments: [{ label: "SYNA:NASDAQ", status: "existing", adds: [] }],
      problems: []
    });
    expect(await listRawPayloadIds(prisma, vault)).toHaveLength(payloadsBefore);

    const first = await commitSnowballExport(prisma, vault, checked);
    expect(first).toMatchObject({ inserted: 4, duplicate: 0, conflict: 0, error: 0 });
    const rows = await snowballRows(vault, "schwab:brokerage");
    expect(rows.map((tx) => [tx.tradeDate.toISOString().slice(0, 10), tx.type, tx.amount.toFixed()])).toEqual([
      ["2024-02-05", TransactionType.SELL, "200"],
      ["2024-02-05", TransactionType.WITHDRAWAL, "-200"],
      ["2024-03-15", TransactionType.DIVIDEND, "1.4"],
      ["2024-03-15", TransactionType.WITHDRAWAL, "-1.4"]
    ]);
    // The rows held out still count, so the sale is not oversold.
    expect(checked.parsed?.oversold).toEqual([]);
    const raw = await getRawPayloadWithContent(prisma, vault, first.rawPayloadId as string);
    expect(raw).toMatchObject({ provider: "snowball", sourceRef: "brokerage.csv", content: BROKERAGE });
    expect(raw?.metadata).toMatchObject({ filename: "brokerage.csv", heldOutCounts: "SUPERSEDED=2" });

    const again = await commitSnowballExport(prisma, vault, checkSnowballExport({ filename: "brokerage.csv", content: BROKERAGE }, brokerageProfile));
    expect(again).toMatchObject({ batchId: null, rawPayloadId: null, inserted: 0, duplicate: 4 });
    expect(again.check.dispositions).toEqual({ DUPLICATE: 4 });
    expect(await snowballRows(vault, "schwab:brokerage")).toHaveLength(4);
    expect(await listRawPayloadIds(prisma, vault)).toHaveLength(payloadsBefore + 1);
    expect(await listImportBatches(prisma, vault)).toHaveLength(2);
  });

  it("writes nothing when a row conflicts by the time of the commit, though the check found every row new", async () => {
    const { vault } = await createVaultUser(prisma, { email: "snowball-race@example.com" });
    await seedStatement(vault);
    const checked = checkSnowballExport({ filename: "brokerage.csv", content: BROKERAGE }, brokerageProfile);
    const row = checked.parsed!.transactions[2];
    const racing = racingClient(prisma);
    racing.beforeNextCommit(async () => {
      // Another writer's row of the same identity (a loader's own provider would commit only through its loader).
      const raw = await storeRawPayload({ prisma, vault, kind: RawPayloadKind.CSV_TEXT, provider: "synthetic-statement", sourceRef: "other.csv", content: "synthetic", metadata: {} });
      const batch = await createImportPreview({ prisma, vault, filename: "other.csv", rawPayloadId: raw.id, provider: "synthetic-statement", source: TransactionSource.CSV, transactions: [{ ...row, amount: "9.99" }] });
      await commitImportBatch(prisma, vault, batch.id);
    });

    await expect(commitSnowballExport(racing.client, vault, checked)).rejects.toBeInstanceOf(LoaderCommitRefused);
    expect((await snowballRows(vault, "schwab:brokerage")).map((tx) => tx.amount.toFixed())).toEqual(["9.99"]);
    expect((await listImportBatches(prisma, vault)).map((batch) => batch.filename).sort()).toEqual(["other.csv", "statement.csv"]);
    expect(await listRawPayloadIds(prisma, vault)).toHaveLength(2);
  });

  it("gives a pension's named switch no cash rows and follows a charge sale with a fee", async () => {
    const { vault } = await createVaultUser(prisma, { email: "snowball-pension@example.com" });
    const result = await commitSnowballExport(prisma, vault, checkSnowballExport({ filename: "pension.csv", content: PENSION }, pensionProfile(SWITCH)));
    expect(result).toMatchObject({ inserted: 9, conflict: 0, error: 0 });

    const rows = await accountRows(vault, "aviva_mymoney:plan");
    expect(rows.map((tx) => [tx.tradeDate.toISOString().slice(0, 10), tx.type, tx.amount.toFixed()])).toEqual([
      ["2025-02-03", TransactionType.DEPOSIT, "3000"],
      ["2025-02-03", TransactionType.BUY, "-3000"],
      ["2025-02-07", TransactionType.SELL, "6.3"],
      ["2025-02-07", TransactionType.FEE, "-6.3"],
      ["2025-02-18", TransactionType.SELL, "2200"],
      ["2025-02-19", TransactionType.BUY, "-1200"],
      ["2025-02-20", TransactionType.BUY, "-1000"],
      ["2025-03-03", TransactionType.DEPOSIT, "120"],
      ["2025-03-03", TransactionType.BUY, "-120"]
    ]);
    // No money left the plan in the switch, and the plan holds no cash afterwards.
    expect(rows.filter((tx) => tx.type === TransactionType.WITHDRAWAL)).toEqual([]);
    expect(rows.reduce((sum, tx) => sum.plus(tx.amount), new Decimal(0)).toFixed()).toBe("0");
    expect(rows[3].instrumentId).toBeNull();

    // Rolled back, the batch's rows go; loaded again, the same rows come back.
    await rollbackImportBatch(prisma, vault, result.batchId as string);
    expect(await accountRows(vault, "aviva_mymoney:plan")).toEqual([]);
    const reloaded = await commitSnowballExport(prisma, vault, checkSnowballExport({ filename: "pension.csv", content: PENSION }, pensionProfile(SWITCH)));
    expect(reloaded.inserted).toBe(9);
  });

  it("stops at a sale too large to be a charge that no switch names, having written nothing", async () => {
    const { vault } = await createVaultUser(prisma, { email: "snowball-large-sale@example.com" });
    const checked = checkSnowballExport({ filename: "pension.csv", content: PENSION }, pensionProfile({ chargeSalesUpTo: "25.00" }));
    expect(checked.parsed).toBeNull();
    expect(checked.problems).toEqual([
      expect.stringMatching(/^pension\.csv: 2025-02-18: the sale of GB00B0000018 for 2200\.00 is above the largest charge sale the profile allows \(25\.00\)/)
    ]);
    await expect(commitSnowballExport(prisma, vault, checked)).rejects.toBeInstanceOf(SnowballImportRefused);
    expect(await listRawPayloadIds(prisma, vault)).toEqual([]);
    expect(await listImportBatches(prisma, vault)).toEqual([]);
    expect(await listLedger(prisma, vault)).toEqual([]);
  });

  it("refuses a profile whose institution is not in the catalogue, and adds none", async () => {
    const { vault } = await createVaultUser(prisma, { email: "snowball-slug@example.com" });
    const checked = checkSnowballExport({ filename: "pension.csv", content: PENSION }, pensionProfile(SWITCH, "pension"));
    await expect(commitSnowballExport(prisma, vault, checked)).rejects.toMatchObject({
      problems: [`the profile's institutionSlug "pension" is not in the institution catalogue (src/lib/ledger/institutions.ts)`]
    });
    expect(await prisma.institution.findUnique({ where: { slug: "pension" } })).toBeNull();
    expect(await listRawPayloadIds(prisma, vault)).toEqual([]);
  });

  it("reports a stored account the profile would overwrite", async () => {
    const { vault } = await createVaultUser(prisma, { email: "snowball-rename@example.com" });
    await seedStatement(vault);
    await commitSnowballExport(prisma, vault, checkSnowballExport({ filename: "brokerage.csv", content: BROKERAGE }, brokerageProfile));
    const renamed = snowballProfileSchema.parse({ ...brokerageProfile, account: { ...brokerageProfile.account, name: "Another name" } });
    const check = await checkSnowballAgainstLedger(prisma, vault, checkSnowballExport({ filename: "brokerage.csv", content: BROKERAGE }, renamed));
    expect(check.problems).toEqual(["account schwab:brokerage is stored as (Brokerage test, USD, GIA); committing this profile would overwrite it"]);
  });

  it("refuses a file whose holdings at the handoff are not the ledger's, or that hands over to an account with nothing in it", async () => {
    const { vault } = await createVaultUser(prisma, { email: "snowball-handoff@example.com" });
    const checked = checkSnowballExport({ filename: "brokerage.csv", content: BROKERAGE }, brokerageProfile);
    expect((await checkSnowballAgainstLedger(prisma, vault, checked)).problems).toEqual([
      "account schwab:brokerage does not exist, yet the file holds shares at the handoff (2023-12-31); load the broker's statements for the period before supersededThrough first"
    ]);
    // The statements hold 12, the file 15: the file's later sale and dividend would rest on shares the ledger lacks.
    await seedStatement(vault, "12");
    const short = await checkSnowballAgainstLedger(prisma, vault, checked);
    expect(short.problems).toEqual(["at the handoff (2023-12-31) the file holds 15 of SYNA:NASDAQ and the ledger 12"]);
    await expect(commitSnowballExport(prisma, vault, checked)).rejects.toBeInstanceOf(SnowballImportRefused);
    expect(await snowballRows(vault, "schwab:brokerage")).toEqual([]);
  });

  it("refuses rows of another source in the period the file covers", async () => {
    const { vault } = await createVaultUser(prisma, { email: "snowball-overlap@example.com" });
    await seedStatement(vault);
    await commitOtherSource(vault, [{ type: TransactionType.DIVIDEND, tradeDate: new Date("2024-03-15T12:00:00Z"), amount: "1.4", instrument: SYNA, externalId: "statement:2:dividend" }]);
    const check = await checkSnowballAgainstLedger(prisma, vault, checkSnowballExport({ filename: "brokerage.csv", content: BROKERAGE }, brokerageProfile));
    expect(check.problems).toEqual([
      "account schwab:brokerage holds 1 row(s) from another source dated after 2023-12-31, the period this file covers; load one source per period: move the cutoff, or roll the other batch back"
    ]);
  });

  it("refuses a re-run that would leave rows of an earlier run standing: a tighter cutoff, a corrected export, a changed cash rule", async () => {
    const { vault } = await createVaultUser(prisma, { email: "snowball-stale@example.com" });
    const whole = snowballProfileSchema.parse({ ...brokerageProfile, supersededThrough: undefined });
    const first = await commitSnowballExport(prisma, vault, checkSnowballExport({ filename: "brokerage.csv", content: BROKERAGE }, whole));
    expect(first.inserted).toBe(8);
    const stale = (count: number) =>
      `the ledger holds ${count} Snowball row(s) of account schwab:brokerage that this file under this profile does not write ` +
      `(an earlier run under another cutoff, cash rule, or export); roll back batch(es) ${first.batchId} with scripts/rollback-import-batch.ts first, then load again`;

    // The cutoff now holds out the two 2023 purchases that the first run loaded.
    const tighter = await checkSnowballAgainstLedger(prisma, vault, checkSnowballExport({ filename: "brokerage.csv", content: BROKERAGE }, brokerageProfile));
    expect(tighter.problems).toContain(stale(4));
    expect(tighter.newCount).toBe(0);
    await expect(commitSnowballExport(prisma, vault, checkSnowballExport({ filename: "brokerage.csv", content: BROKERAGE }, brokerageProfile))).rejects.toBeInstanceOf(SnowballImportRefused);

    // A corrected price gives the purchase a new identity; the old one would stay beside it.
    const corrected = BROKERAGE.replace('"SYNA","20","10"', '"SYNA","20.5","10"');
    expect((await checkSnowballAgainstLedger(prisma, vault, checkSnowballExport({ filename: "brokerage.csv", content: corrected }, whole))).problems).toEqual([stale(2)]);
    expect(await snowballRows(vault, "schwab:brokerage")).toHaveLength(8);
  });

  it("refuses a pension re-run under a changed cash rule until the earlier batch is rolled back", async () => {
    const { vault } = await createVaultUser(prisma, { email: "snowball-rule@example.com" });
    const plain = await commitSnowballExport(prisma, vault, checkSnowballExport({ filename: "pension.csv", content: PENSION }, pensionProfile()));
    expect(plain.inserted).toBe(12);
    const switched = checkSnowballExport({ filename: "pension.csv", content: PENSION }, pensionProfile(SWITCH));
    const check = await checkSnowballAgainstLedger(prisma, vault, switched);
    expect(check.problems).toEqual([expect.stringMatching(new RegExp(`^the ledger holds 4 Snowball row\\(s\\) of account aviva_mymoney:plan .*roll back batch\\(es\\) ${plain.batchId}`))]);
    await expect(commitSnowballExport(prisma, vault, switched)).rejects.toBeInstanceOf(SnowballImportRefused);
    await rollbackImportBatch(prisma, vault, plain.batchId as string);
    expect((await commitSnowballExport(prisma, vault, switched)).inserted).toBe(9);
  });
});
