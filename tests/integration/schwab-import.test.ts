/**
 * The Schwab loader against Postgres (`src/lib/import/schwab-import.ts`, behind
 * `scripts/import-schwab.ts`): synthetic exports in Schwab's two layouts, a synthetic user with
 * real keys. No row here is from a real account.
 */
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import type { SchwabProfile } from "@/lib/import/schwab";
import { checkSchwabAgainstLedger, importSchwabExports, type SchwabExportFiles, type SchwabImportOutcome } from "@/lib/import/schwab-import";
import { rollbackImportBatch } from "@/lib/ledger/ingestion";
import type { VaultContext } from "@/lib/vault/context";
import { findAccountByKey } from "@/lib/vault/repos/accounts";
import { getImportBatch } from "@/lib/vault/repos/import-batches";
import { getRawPayloadWithContent, listRawPayloadIds } from "@/lib/vault/repos/raw-payloads";
import { listLedger } from "@/lib/vault/repos/transactions";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
if (!isTestDatabase(new URL(testDatabaseUrl).pathname.replace(/^\//, ""))) {
  throw new Error("Refusing to run integration tests against a database other than portfolytics_test");
}

const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

const BROKERAGE_HEADER = '"Date","Action","Symbol","Description","Quantity","Price","Fees & Comm","Amount"';
const AWARD_COLUMNS = [
  "Date", "Action", "Symbol", "Description", "Quantity", "FeesAndCommissions", "DisbursementElection", "Amount", "AwardDate", "AwardId",
  "VestDate", "VestFairMarketValue", "Type", "Shares", "SalePrice", "SubscriptionDate", "SubscriptionFairMarketValue", "PurchaseDate",
  "PurchasePrice", "PurchaseFairMarketValue", "DispositionType", "GrantId", "GrossProceeds", "TotalCostBasis", "RealizedGainLoss", "HoldingPeriod"
];

const line = (cells: string[]) => cells.map((cell) => `"${cell}"`).join(",");
const brokerage = (rows: string[][]) => [BROKERAGE_HEADER, ...rows.map(line)].join("\n");
const award = (cells: Record<string, string>) => line(AWARD_COLUMNS.map((column) => cells[column] ?? ""));
const awards = (rows: string[]) => [line(AWARD_COLUMNS), ...rows].join("\n");

// The award account: two vests, a dividend and its tax, a sale whose cash is journaled to the
// brokerage account, and shares transferred there. Newest first, as Schwab exports it.
const AWARDS = awards([
  award({ Date: "06/17/2013", Action: "Journal", Symbol: "ACME", Description: "Journal To Account ...111", Amount: "-$1,099.93" }),
  award({ Date: "06/14/2013", Action: "Sale", Symbol: "ACME", Description: "Share Sale", Quantity: "10", FeesAndCommissions: "$0.07", Amount: "$1,099.93" }),
  award({ VestDate: "03/25/2013", VestFairMarketValue: "$90.00", Type: "RS", Shares: "10", SalePrice: "$110.00", GrantId: "A1" }),
  award({ Date: "06/10/2013", Action: "Tax Withholding", Symbol: "ACME", Description: "Debit", Amount: "-$0.60" }),
  award({ Date: "06/10/2013", Action: "Dividend", Symbol: "ACME", Description: "Credit", Amount: "$4.00" }),
  award({ Date: "05/02/2013", Action: "Journal", Symbol: "ACME", Description: "Share Transfer", Quantity: "5" }),
  award({ VestDate: "04/25/2013", VestFairMarketValue: "$100.00", Type: "RS", Shares: "5", GrantId: "A1" }),
  award({ Date: "04/29/2013", Action: "Deposit", Symbol: "ACME", Description: "RS", Quantity: "5.5" }),
  award({ AwardDate: "01/02/2010", AwardId: "A1", VestDate: "04/25/2013", VestFairMarketValue: "$100.00" }),
  award({ Date: "03/28/2013", Action: "Deposit", Symbol: "ACME", Description: "RS", Quantity: "20" }),
  award({ AwardDate: "01/02/2010", AwardId: "A1", VestDate: "03/25/2013", VestFairMarketValue: "$90.00" })
]);

// The brokerage account: cash in, a purchase, the transferred shares sold, a dividend and its
// tax, the award account's cash arriving, and a vest delivered here with tax taken on it.
const BROKERAGE_ROWS = [
  ["03/01/2013", "MoneyLink Transfer", "", "Tfr SOME BANK", "", "", "", "$1,000.00"],
  ["03/04/2013", "Buy", "WIDG", "WIDGET CO", "10", "$50.00", "", "-$500.00"],
  ["05/02/2013", "Journaled Shares", "ACME", "ACME INC", "5", "$101.00", "", ""],
  ["05/03/2013", "Sell", "ACME", "ACME INC", "5", "$102.00", "", "$510.00"],
  ["06/10/2013", "Qualified Dividend", "WIDG", "WIDGET CO", "", "", "", "$10.00"],
  ["06/10/2013", "NRA Tax Adj", "WIDG", "WIDGET CO", "", "", "", "-$1.50"],
  ["06/17/2013", "Journal", "", "JOURNAL FRM ...222", "", "", "", "$1099.93"],
  ["06/28/2013", "Stock Plan Activity", "ACME", "ACME INC", "20", "", "", ""],
  ["06/28/2013", "Journal", "", "Gencash transaction for SPS RS Lapse Tax", "", "", "", "-$700.00"]
];
const BROKERAGE = brokerage(BROKERAGE_ROWS);
// A newer export of the same account: two rows more.
const BROKERAGE_NEWER = brokerage([
  ...BROKERAGE_ROWS,
  ["07/01/2013", "Credit Interest", "", "SCHWAB1 INT", "", "", "", "$0.17"],
  ["07/08/2013 as of 07/05/2013", "Sell", "WIDG", "WIDGET CO", "4", "$60.00", "$0.03", "$239.97"]
]);

const PROFILE: SchwabProfile = {
  account: { institutionSlug: "schwab", institutionName: "Charles Schwab", durableKey: "brokerage", name: "Schwab (synthetic)", accountType: "GIA", currency: "USD" },
  brokerageRef: "...111",
  awardsRef: "...222",
  instruments: { ACME: { exchange: "NASDAQ", figi: "BBG000TST004" }, WIDG: { exchange: "NYSE", name: "Widget Co" } },
  vestFairMarketValues: { "2013-06-25": "100.00" },
  // Award cash 4 - 0.60; brokerage 1000 - 500 + 510 + 10 - 1.50 + 1099.93 - 700 tax. ACME: 25.5
  // vested in the award account, 10 sold there, 5 sold in the brokerage account, 20 delivered.
  expected: { asOf: "2013-06-30", source: "a synthetic closing statement", cash: "1421.83", positions: { ACME: "30.5", WIDG: "10" } }
};
const PROFILE_NEWER: SchwabProfile = {
  ...PROFILE,
  expected: { asOf: "2013-07-31", source: "a later synthetic statement", cash: "1661.97", positions: { ACME: "30.5", WIDG: "6" } }
};

const FIRST: SchwabExportFiles = {
  awards: { filename: "EquityAwards_synthetic.csv", content: AWARDS },
  brokerage: { filename: "Brokerage_synthetic.csv", content: BROKERAGE }
};
const NEWER: SchwabExportFiles = {
  awards: { filename: "EquityAwards_synthetic.csv", content: AWARDS },
  brokerage: { filename: "Brokerage_synthetic_newer.csv", content: BROKERAGE_NEWER }
};

function committed(outcome: SchwabImportOutcome) {
  if (outcome.status === "REFUSED") throw new Error(`refused: ${outcome.check.problems.join("; ")}`);
  return outcome;
}

async function resetDatabase() {
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
}

beforeAll(async () => {
  await prisma.$connect();
  await resetDatabase();
});

afterAll(async () => {
  await resetDatabase();
  await prisma.$disconnect();
});

describe.sequential("Schwab exports through the vault", () => {
  let vault: VaultContext;
  let firstBrokerageBatch = "";
  let newerBrokerageBatch = "";
  let firstCount = 0;

  beforeAll(async () => {
    vault = (await createVaultUser(prisma, { email: "schwab-load@example.com" })).vault;
  });

  it("loads both exports into one account and matches the expected closing state", async () => {
    const outcome = committed(await importSchwabExports(prisma, vault, FIRST, PROFILE));
    const { parsed } = outcome.check;

    expect(outcome.status).toBe("COMMITTED");
    expect(outcome.ledgerDifferences).toEqual([]);
    expect(outcome.valuation).toEqual(expect.any(String));
    expect(outcome.batches.map((batch) => [batch.file, batch.status, batch.status === "COMMITTED" ? batch.inserted : 0])).toEqual([
      ["awards", "COMMITTED", parsed.awards?.transactions.length],
      ["brokerage", "COMMITTED", parsed.brokerage?.transactions.length]
    ]);
    firstBrokerageBatch = outcome.batches[1].status === "COMMITTED" ? outcome.batches[1].batchId : "";

    const ledger = await listLedger(prisma, vault);
    firstCount = ledger.length;
    expect(firstCount).toBe(parsed.transactions.length);
    const account = await findAccountByKey(prisma, vault, "schwab:brokerage");
    expect(account).toMatchObject({ name: "Schwab (synthetic)", currency: "USD", accountType: "GIA" });
    expect(new Set(ledger.map((tx) => tx.accountId))).toEqual(new Set([account?.id]));

    // The vest delivered to the brokerage account: its deposit is net of the tax, the purchase whole.
    const vestRows = ledger.filter((tx) => tx.tradeDate.toISOString().startsWith("2013-06-25"));
    expect(vestRows.map((tx) => [tx.type, tx.amount.toFixed()])).toEqual([
      ["DEPOSIT", "1300"],
      ["BUY", "-2000"]
    ]);
  });

  it("stores each exact file before its rows", async () => {
    const ledger = await listLedger(prisma, vault);
    const rawIds = new Set(ledger.map((tx) => tx.rawPayloadId));
    expect(rawIds.size).toBe(2);
    for (const rawId of rawIds) {
      const raw = await getRawPayloadWithContent(prisma, vault, rawId as string);
      expect(raw?.provider).toBe("schwab-export");
      expect([AWARDS, BROKERAGE]).toContain(raw?.content);
      const rows = ledger.filter((tx) => tx.rawPayloadId === rawId);
      expect(rows.every((tx) => tx.importBatchId && tx.createdAt.getTime() >= (raw as { createdAt: Date }).createdAt.getTime())).toBe(true);
    }
    const batch = await getImportBatch(prisma, vault, firstBrokerageBatch);
    expect(batch).toMatchObject({ status: "COMMITTED", filename: "Brokerage_synthetic.csv", heldOutCount: 3 });
  });

  it("adds nothing when run again on the same exports", async () => {
    const rawBefore = (await listRawPayloadIds(prisma, vault)).length;
    const outcome = committed(await importSchwabExports(prisma, vault, FIRST, PROFILE, { rebuild: false }));

    expect(outcome.status).toBe("COMMITTED");
    expect(outcome.batches.map((batch) => batch.status)).toEqual(["NOTHING_NEW", "NOTHING_NEW"]);
    expect(outcome.check.dispositions).toEqual({ awards: { DUPLICATE: expect.any(Number) }, brokerage: { DUPLICATE: expect.any(Number) } });
    expect((await listLedger(prisma, vault)).length).toBe(firstCount);
    expect((await listRawPayloadIds(prisma, vault)).length).toBe(rawBefore);
  });

  it("adds only the new rows of a newer export", async () => {
    const outcome = committed(await importSchwabExports(prisma, vault, NEWER, PROFILE_NEWER, { rebuild: false }));

    expect(outcome.status).toBe("COMMITTED");
    expect(outcome.ledgerDifferences).toEqual([]);
    const [awardsBatch, brokerageBatch] = outcome.batches;
    expect(awardsBatch.status).toBe("NOTHING_NEW");
    if (brokerageBatch.status !== "COMMITTED") throw new Error("the newer brokerage export committed nothing");
    expect(brokerageBatch).toMatchObject({ inserted: 2, conflict: 0, error: 0 });
    expect(brokerageBatch.duplicate).toBe(outcome.check.parsed.brokerage!.transactions.length - 2);
    newerBrokerageBatch = brokerageBatch.batchId;

    const ledger = await listLedger(prisma, vault);
    expect(ledger.length).toBe(firstCount + 2);
    expect(ledger.filter((tx) => tx.rawPayloadId === brokerageBatch.rawPayloadId).map((tx) => tx.type).sort()).toEqual(["INTEREST", "SELL"]);
  });

  it("rolls the newer batch back, after which its rows are new again", async () => {
    const rolledBack = await rollbackImportBatch(prisma, vault, newerBrokerageBatch);
    expect(rolledBack.status).toBe("ROLLED_BACK");
    expect((await listLedger(prisma, vault)).length).toBe(firstCount);

    const check = await checkSchwabAgainstLedger(prisma, vault, NEWER, PROFILE_NEWER);
    expect(check.problems).toEqual([]);
    expect(check.dispositions.brokerage?.NEW).toBe(2);
  });

  it("refuses a row that conflicts with the ledger and writes nothing", async () => {
    const rawBefore = (await listRawPayloadIds(prisma, vault)).length;
    // Another fair market value for the delivered vest: the same rows by identity, other amounts.
    const outcome = await importSchwabExports(prisma, vault, FIRST, { ...PROFILE, vestFairMarketValues: { "2013-06-25": "101.00" } });

    expect(outcome.status).toBe("REFUSED");
    expect(outcome.check.problems).toEqual([
      expect.stringMatching(/:deposit: differs from the ledger row with its identity in amount$/),
      expect.stringMatching(/:buy: differs from the ledger row with its identity in price, amount$/)
    ]);
    expect((await listLedger(prisma, vault)).length).toBe(firstCount);
    expect((await listRawPayloadIds(prisma, vault)).length).toBe(rawBefore);
  });
});

describe.sequential("Schwab refusals before anything is written", () => {
  it("refuses exports that end away from the expected closing state", async () => {
    const { vault } = await createVaultUser(prisma, { email: "schwab-refused@example.com" });
    const outcome = await importSchwabExports(prisma, vault, FIRST, {
      ...PROFILE,
      expected: { ...PROFILE.expected!, cash: "1421.82", positions: { ACME: "30.5" } }
    });

    expect(outcome.status).toBe("REFUSED");
    expect(outcome.check.problems).toEqual([
      "on 2013-06-30 cash is 1421.83, expected 1421.82 (a synthetic closing statement)",
      "on 2013-06-30 WIDG is 10, expected 0 (a synthetic closing statement)"
    ]);
    expect(await listLedger(prisma, vault)).toEqual([]);
    expect(await listRawPayloadIds(prisma, vault)).toEqual([]);
    expect(await findAccountByKey(prisma, vault, "schwab:brokerage")).toBeNull();
  });

  it("compares the ledger with expected as of its own date when the exports run past it", async () => {
    const { vault } = await createVaultUser(prisma, { email: "schwab-as-of@example.com" });
    // The newer export has two rows after the profile's 2013-06-30 closing state.
    const outcome = committed(await importSchwabExports(prisma, vault, NEWER, PROFILE, { rebuild: false }));

    expect(outcome.check.rowsAfterExpected).toBe(2);
    expect(outcome.status).toBe("COMMITTED");
    expect(outcome.ledgerDifferences).toEqual([]);
  });

  it("reports a ledger that differs from the expected state after a commit", async () => {
    const { vault } = await createVaultUser(prisma, { email: "schwab-differs@example.com" });
    committed(await importSchwabExports(prisma, vault, FIRST, PROFILE, { rebuild: false }));

    // The award export alone ends where its profile says (its cash journal and share transfer
    // to the brokerage account write no rows), but the ledger's account also holds the
    // brokerage account's rows.
    const awardsOnly: SchwabProfile = { ...PROFILE, expected: { ...PROFILE.expected!, cash: "1103.33", positions: { ACME: "15.5" } } };
    const outcome = committed(await importSchwabExports(prisma, vault, { awards: FIRST.awards }, awardsOnly, { rebuild: false }));

    expect(outcome.status).toBe("LEDGER_DIFFERS");
    expect(outcome.batches.map((batch) => batch.status)).toEqual(["NOTHING_NEW"]);
    expect(outcome.ledgerDifferences).toHaveLength(3);
    expect(outcome.ledgerDifferences).toEqual(
      expect.arrayContaining(["cash is 1421.83, expected 1103.33", "ACME is 30.5, expected 15.5", "WIDG is 10, expected 0"])
    );
  });
});

describe.sequential("a corrected export of a period already loaded", () => {
  it("refuses, writing nothing, while the ledger holds a row of that period the corrected export no longer writes", async () => {
    const { vault } = await createVaultUser(prisma, { email: "schwab-corrected@example.com" });
    const first = committed(await importSchwabExports(prisma, vault, FIRST, PROFILE, { rebuild: false }));
    const firstBrokerage = first.batches.find((batch) => batch.file === "brokerage");
    if (firstBrokerage?.status !== "COMMITTED") throw new Error("the first brokerage export committed nothing");
    const before = await listLedger(prisma, vault);
    const rawBefore = (await listRawPayloadIds(prisma, vault)).length;

    // The same period, with the transfer in corrected: its identity includes its amount, so the
    // corrected row is new and the first one would stay beside it.
    const corrected: SchwabExportFiles = {
      ...FIRST,
      brokerage: { filename: "Brokerage_synthetic_corrected.csv", content: brokerage([["03/01/2013", "MoneyLink Transfer", "", "Tfr SOME BANK", "", "", "", "$1,010.00"], ...BROKERAGE_ROWS.slice(1)]) }
    };
    const correctedProfile: SchwabProfile = { ...PROFILE, expected: { ...PROFILE.expected!, cash: "1431.83" } };
    const outcome = await importSchwabExports(prisma, vault, corrected, correctedProfile, { rebuild: false });

    expect(outcome.status).toBe("REFUSED");
    expect(outcome.check.problems).toEqual([
      `the ledger holds 1 Schwab row(s) of account schwab:brokerage in the period these files cover that these files do not write ` +
        `(an earlier run of an export or statement since corrected or replaced); roll back batch(es) ${firstBrokerage.batchId} with scripts/rollback-import-batch.ts first, then load again`
    ]);
    expect(await listLedger(prisma, vault)).toEqual(before);
    expect((await listRawPayloadIds(prisma, vault)).length).toBe(rawBefore);

    // Rolled back, the corrected export loads in its place and the ledger matches it.
    await rollbackImportBatch(prisma, vault, firstBrokerage.batchId);
    const reloaded = committed(await importSchwabExports(prisma, vault, corrected, correctedProfile, { rebuild: false }));
    expect(reloaded.status).toBe("COMMITTED");
    expect(reloaded.ledgerDifferences).toEqual([]);
  });

  it("leaves rows of a period the exports do not cover alone", async () => {
    const { vault } = await createVaultUser(prisma, { email: "schwab-later-period@example.com" });
    committed(await importSchwabExports(prisma, vault, NEWER, PROFILE_NEWER, { rebuild: false }));
    // An export that ends before the newer rows: they are outside its period, so not its to write.
    const check = await checkSchwabAgainstLedger(prisma, vault, FIRST, PROFILE);
    expect(check.problems).toEqual([]);
  });
});
