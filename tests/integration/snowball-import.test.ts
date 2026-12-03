/**
 * The Snowball loader (src/lib/import/snowball-load.ts) against Postgres with a real vault user:
 * a cutoff that holds rows out, a pension's named switch (no cash rows) and charge sale (a fee),
 * a sale too large to be a charge that stops the import, a profile outside the institution
 * catalogue, and an identical re-run that adds nothing. Every export is synthetic.
 */
import { PrismaClient, RawPayloadKind, TransactionSource, TransactionType } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Decimal } from "@/lib/decimal";
import { checkSnowballExport, snowballProfileSchema, type SnowballProfile } from "@/lib/import/snowball";
import { checkSnowballAgainstLedger, commitSnowballExport, SnowballImportRefused } from "@/lib/import/snowball-load";
import { LoaderCommitRefused } from "@/lib/import/loader-commit";
import { commitImportBatch, createImportPreview, rollbackImportBatch } from "@/lib/ledger/ingestion";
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
if (new URL(testDatabaseUrl).pathname.replace(/^\//, "") !== "portfolytics_test") {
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
  if (database?.name !== "portfolytics_test") throw new Error(`Refusing to run integration tests against database '${database?.name}'`);
});

beforeEach(resetDatabase);

afterAll(async () => {
  await resetDatabase();
  await prisma.$disconnect();
});

describe.sequential("Snowball exports loaded through the vault", () => {
  it("holds out the rows a cutoff covers, stores the file first, and adds nothing on an identical re-run", async () => {
    const { vault } = await createVaultUser(prisma, { email: "snowball-cutoff@example.com" });
    const checked = checkSnowballExport({ filename: "brokerage.csv", content: BROKERAGE }, brokerageProfile);
    expect(checked.problems).toEqual([]);
    expect(checked.parsed?.heldOut.map((row) => [row.line, row.reason])).toEqual([
      [2, "SUPERSEDED"],
      [3, "SUPERSEDED"]
    ]);

    const before = await checkSnowballAgainstLedger(prisma, vault, checked);
    expect(before).toEqual({
      account: "will be created",
      dispositions: { NEW: 4 },
      newCount: 4,
      instruments: [{ label: "SYNA:NASDAQ", status: "new", adds: [] }],
      problems: []
    });
    expect(await listRawPayloadIds(prisma, vault)).toEqual([]);

    const first = await commitSnowballExport(prisma, vault, checked);
    expect(first).toMatchObject({ inserted: 4, duplicate: 0, conflict: 0, error: 0 });
    const rows = await accountRows(vault, "schwab:brokerage");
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
    expect(await accountRows(vault, "schwab:brokerage")).toHaveLength(4);
    expect(await listRawPayloadIds(prisma, vault)).toHaveLength(1);
    expect(await listImportBatches(prisma, vault)).toHaveLength(1);
  });

  it("writes nothing when a row conflicts by the time of the commit, though the check found every row new", async () => {
    const { vault } = await createVaultUser(prisma, { email: "snowball-race@example.com" });
    const checked = checkSnowballExport({ filename: "brokerage.csv", content: BROKERAGE }, brokerageProfile);
    const row = checked.parsed!.transactions[2];
    const racing = racingClient(prisma);
    racing.beforeNextCommit(async () => {
      const raw = await storeRawPayload({ prisma, vault, kind: RawPayloadKind.CSV_TEXT, provider: "snowball", sourceRef: "other.csv", content: "synthetic", metadata: {} });
      const batch = await createImportPreview({ prisma, vault, filename: "other.csv", rawPayloadId: raw.id, provider: "snowball", source: TransactionSource.CSV, transactions: [{ ...row, amount: "9.99" }] });
      await commitImportBatch(prisma, vault, batch.id);
    });

    await expect(commitSnowballExport(racing.client, vault, checked)).rejects.toBeInstanceOf(LoaderCommitRefused);
    expect((await accountRows(vault, "schwab:brokerage")).map((tx) => tx.amount.toFixed())).toEqual(["9.99"]);
    expect((await listImportBatches(prisma, vault)).map((batch) => batch.filename)).toEqual(["other.csv"]);
    expect(await listRawPayloadIds(prisma, vault)).toHaveLength(1);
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
    await commitSnowballExport(prisma, vault, checkSnowballExport({ filename: "brokerage.csv", content: BROKERAGE }, brokerageProfile));
    const renamed = snowballProfileSchema.parse({ ...brokerageProfile, account: { ...brokerageProfile.account, name: "Another name" } });
    const check = await checkSnowballAgainstLedger(prisma, vault, checkSnowballExport({ filename: "brokerage.csv", content: BROKERAGE }, renamed));
    expect(check.problems).toEqual(["account schwab:brokerage is stored as (Brokerage test, USD, GIA); committing this profile would overwrite it"]);
  });
});
