/**
 * The mixed-day fixture (docs/simplification/IMPLEMENTATION.md section 1.8, R1):
 * `tests/golden/inputs/mixed-day/` is loaded through the paths a user's files take (the generic
 * CSV and the Interactive Brokers statement through the upload preview and commit, the correction
 * file through its loader), and the ledger the loader returns is replayed row by row. After every
 * row, the position the row touches (quantity and cost) and the account's cash in the row's
 * currency must be exactly those `expected-steps.json` records, which were worked out by hand:
 *
 * - a date-only deposit and purchase of one day, listed newest first, replay deposit first;
 * - a date-only purchase replays before a timed sale of the same day;
 * - a statement's date-only deposit (by settle date) and fund order (by trade date) sit at the
 *   start of their day in New York and replay deposit first, before that day's timed purchase;
 * - a split and an adjustment of one holding on one date-only day (one instant, one rank) replay
 *   in the byte order of their import identities, which are pinned.
 *
 * Other packages replay the same files and must produce the same vector. All data is synthetic.
 */
import fs from "node:fs";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseCorrectionFile } from "@/lib/import/corrections";
import { commitCorrection } from "@/lib/import/corrections-load";
import { previewStatementUpload } from "@/lib/import/statements";
import { loadLedgerInputs } from "@/lib/ledger/holdings";
import { commitImportBatch } from "@/lib/ledger/ingestion";
import { LedgerStepper } from "@/lib/ledger/stepper";
import { listAccounts } from "@/lib/vault/repos/accounts";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl || new URL(testDatabaseUrl).pathname.replace(/^\//, "") !== "portfolytics_test") {
  throw new Error("TEST_DATABASE_URL must point to the portfolytics_test database");
}
const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

const DIR = path.join(process.cwd(), "tests/golden/inputs/mixed-day");
const read = (name: string) => fs.readFileSync(path.join(DIR, name), "utf8");
const EMAIL = "mixed-day-fixture@example.test";
const SYMBOLS = ["MIXD", "STKM", "FUNDM"];

type Step = {
  account: string;
  type: string;
  instant: string;
  dedupKey: string;
  instrument: string | null;
  quantity: string | null;
  cost: string | null;
  cash: { currency: string; balance: string };
};

async function cleanUp() {
  await prisma.user.deleteMany({ where: { email: EMAIL } });
  await prisma.instrument.deleteMany({ where: { symbol: { in: SYMBOLS } } });
}

beforeAll(cleanUp);
afterAll(async () => {
  await cleanUp();
  await prisma.$disconnect();
});

describe("the mixed-day fixture", () => {
  it("replays through today's loader with exactly the recorded quantity, cost, and cash after every row", async () => {
    const { vault } = await createVaultUser(prisma, { email: EMAIL });
    const csv = await previewStatementUpload(prisma, vault, {
      content: read("any.csv"),
      fileName: "any.csv",
      formatId: "generic-csv",
      account: { mode: "new", institutionSlug: "manual", name: "Mixed day", currency: "GBP", accountNumber: "MIX-0001" }
    });
    expect(csv.counts).toMatchObject({ rows: 4, new: 4, heldOut: 0 });
    await commitImportBatch(prisma, vault, csv.id);
    const statement = await previewStatementUpload(prisma, vault, { content: read("statement.csv"), fileName: "statement.csv" });
    expect(statement.counts).toMatchObject({ rows: 3, new: 3, heldOut: 0 });
    expect(statement.selfCheck?.passed).toBe(true);
    await commitImportBatch(prisma, vault, statement.id);
    const corrections = read("corrections.json");
    await commitCorrection(prisma, vault, { filename: "corrections.json", content: corrections, parsed: parseCorrectionFile(corrections), newInstruments: false });

    const labels = new Map((await listAccounts(prisma, vault)).map((account) => [account.id, account.durableKey]));
    const { transactions, inputs } = await loadLedgerInputs(prisma, vault);
    const stepper = new LedgerStepper();
    const steps: Step[] = transactions.map((tx, index) => {
      const effect = stepper.apply(inputs[index]);
      const position = effect.position ? stepper.position(effect.position.key)! : null;
      const cash = [...stepper.cashBalances()].find((line) => line.accountId === tx.accountId && line.currency === effect.settled.currency);
      return {
        account: labels.get(tx.accountId)!,
        type: tx.type,
        instant: tx.tradeDate.toISOString(),
        dedupKey: tx.dedupKey,
        instrument: inputs[index].instrument?.symbol ?? null,
        quantity: position ? position.quantity.toFixed() : null,
        cost: position ? position.bookCost.toFixed() : null,
        cash: { currency: effect.settled.currency, balance: cash ? cash.balance.toFixed() : "0" }
      };
    });
    const expected = JSON.parse(read("expected-steps.json")) as { steps: Step[] };
    expect(steps).toEqual(expected.steps);
  });
});
