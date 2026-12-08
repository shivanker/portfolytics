/**
 * Correction files against Postgres (src/lib/import/corrections-load.ts, behind
 * scripts/import-corrections.ts): the commit's transaction runs the whole admission check again,
 * so an account or instrument changed between the check and the commit refuses the commit with
 * nothing written. Every row, name, and identifier is synthetic.
 */
import { AccountType, PrismaClient, RawPayloadKind, TransactionSource, TransactionType } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import { parseCorrectionFile } from "@/lib/import/corrections";
import { checkCorrectionAgainstLedger, commitCorrection } from "@/lib/import/corrections-load";
import { LoaderCommitRefused } from "@/lib/import/loader-commit";
import { commitImportBatch, createImportPreview } from "@/lib/ledger/ingestion";
import { storeRawPayload } from "@/lib/raw-payloads";
import type { VaultContext } from "@/lib/vault/context";
import { findAccountByKey } from "@/lib/vault/repos/accounts";
import { listRawPayloadIds } from "@/lib/vault/repos/raw-payloads";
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

const ACCOUNT = { institutionSlug: "trading212", durableKey: "corrections-test", name: "Corrections test", accountType: AccountType.ISA, currency: "GBP" };
const ISIN = "GB00AAAAAAA6";

function correction(rows: Array<Record<string, unknown>>) {
  const content = JSON.stringify({
    title: "Synthetic repair",
    reason: "A synthetic event the feed did not deliver",
    account: { institutionSlug: ACCOUNT.institutionSlug, durableKey: ACCOUNT.durableKey, name: ACCOUNT.name, currency: ACCOUNT.currency },
    rows
  });
  return { content, parsed: parseCorrectionFile(content) };
}

const DEPOSIT = { externalId: "correction:deposit:1", type: "DEPOSIT", tradeDate: "2024-03-01T12:00:00Z", currency: "GBP", amount: "100.00", description: "Synthetic deposit", evidence: "synthetic" };
const ARRIVAL = {
  externalId: "correction:arrival:1",
  type: "BUY",
  tradeDate: "2024-03-02T12:00:00Z",
  currency: "GBP",
  amount: "-100.00",
  quantity: "10",
  price: "10",
  description: "Synthetic shares arriving",
  evidence: "synthetic",
  instrument: { symbol: "SYNA", exchange: "LSE", isin: ISIN, name: "Synthetic Alpha", currency: "GBP" }
};

async function commitElsewhere(vault: VaultContext, account: typeof ACCOUNT, instrument?: Record<string, string>, dividend = false) {
  const raw = await storeRawPayload({ prisma, vault, kind: RawPayloadKind.CSV_TEXT, provider: "elsewhere", sourceRef: "elsewhere.csv", content: `synthetic ${Math.random()}`, metadata: {} });
  const batch = await createImportPreview({
    prisma,
    vault,
    filename: "elsewhere.csv",
    rawPayloadId: raw.id,
    provider: "elsewhere",
    source: TransactionSource.CSV,
    transactions: [
      {
        source: TransactionSource.CSV,
        account,
        // A purchase when it names an instrument: a trade states the currency its line trades in
        // (a dividend does not).
        type: dividend ? TransactionType.DIVIDEND : instrument ? TransactionType.BUY : TransactionType.INTEREST,
        tradeDate: new Date("2024-01-15T12:00:00Z"),
        currency: "GBP",
        amount: instrument && !dividend ? "-1.00" : "1.00",
        ...(instrument && !dividend ? { quantity: "1", price: "1.00" } : {}),
        externalId: `elsewhere:${Math.random()}`,
        ...(instrument ? { instrument } : {})
      }
    ]
  });
  return commitImportBatch(prisma, vault, batch.id);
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

describe.sequential("correction files through the vault", () => {
  it("commits a correction whose account and rows pass the check", async () => {
    const { vault } = await createVaultUser(prisma, { email: "corrections-ok@example.com" });
    await seedAccount(prisma, vault, { ...ACCOUNT, durableKey: "trading212:corrections-test" });
    const { content, parsed } = correction([DEPOSIT]);
    const { committed } = await commitCorrection(prisma, vault, { filename: "fix.json", content, parsed, newInstruments: false });
    expect(committed).toMatchObject({ filename: "fix.json", inserted: 1 });
    expect((await listLedger(prisma, vault)).map((tx) => tx.externalId)).toEqual(["correction:deposit:1"]);
  });

  it("refuses, writing nothing, when the account was renamed between the check and the commit", async () => {
    const { vault } = await createVaultUser(prisma, { email: "corrections-renamed@example.com" });
    await seedAccount(prisma, vault, { ...ACCOUNT, durableKey: "trading212:corrections-test" });
    const { content, parsed } = correction([DEPOSIT]);
    const racing = racingClient(prisma);
    racing.beforeNextCommit(async () => {
      // Another import names the account differently, which renames it.
      await commitElsewhere(vault, { ...ACCOUNT, name: "Corrections test renamed" });
    });

    const refusal = await commitCorrection(racing.client, vault, { filename: "fix.json", content, parsed, newInstruments: false }).catch((error: unknown) => error);
    expect(racing.fired).toBe(1);
    expect(refusal).toBeInstanceOf(LoaderCommitRefused);
    expect((refusal as LoaderCommitRefused).problems).toEqual([
      "the account's name and currency in the file (Corrections test, GBP) must equal the stored account's (Corrections test renamed, GBP); committing would overwrite them"
    ]);
    // The rename stands; the correction wrote nothing and its stored file was discarded.
    expect((await findAccountByKey(prisma, vault, "trading212:corrections-test"))?.name).toBe("Corrections test renamed");
    expect((await listLedger(prisma, vault)).map((tx) => tx.type)).toEqual([TransactionType.INTEREST]);
    expect(await listRawPayloadIds(prisma, vault)).toHaveLength(1);
  });

  it("refuses, writing nothing, when the instrument it would add was catalogued under another symbol meanwhile", async () => {
    const { vault } = await createVaultUser(prisma, { email: "corrections-instrument@example.com" });
    await seedAccount(prisma, vault, { ...ACCOUNT, durableKey: "trading212:corrections-test" });
    const { content, parsed } = correction([DEPOSIT, ARRIVAL]);
    const before = await checkCorrectionAgainstLedger(prisma, vault, parsed, { newInstruments: true });
    expect(before).toMatchObject({ dispositions: ["NEW", "NEW"], added: [ISIN], problems: [] });

    const racing = racingClient(prisma);
    racing.beforeNextCommit(async () => {
      await commitElsewhere(vault, ACCOUNT, { symbol: "SYNB", exchange: "LSE", isin: ISIN, name: "Synthetic Alpha", currency: "GBP" });
    });
    const refusal = await commitCorrection(racing.client, vault, { filename: "fix.json", content, parsed, newInstruments: true }).catch((error: unknown) => error);
    expect(racing.fired).toBe(1);
    expect(refusal).toBeInstanceOf(LoaderCommitRefused);
    expect((refusal as LoaderCommitRefused).problems).toEqual([expect.stringMatching(/^correction:arrival:1: instrument SYNA /)]);
    expect((await listLedger(prisma, vault)).map((tx) => tx.type)).toEqual([TransactionType.BUY]);
  });

  it("adds no instrument without leave to, even when every row passes the check on its own", async () => {
    const { vault } = await createVaultUser(prisma, { email: "corrections-two-lines@example.com" });
    await seedAccount(prisma, vault, { ...ACCOUNT, durableKey: "trading212:corrections-test" });
    // The catalogue knows the security from a dividend: one line, whose currency no trade has stated.
    await commitElsewhere(vault, ACCOUNT, ARRIVAL.instrument, true);
    expect(await prisma.instrument.findMany({ where: { isin: ISIN }, select: { currency: true } })).toEqual([{ currency: null }]);

    // Two purchases under the one ticker, in pounds and in dollars. Each on its own would claim
    // the line; together the second needs a line of its own, which this file may not add.
    const dollars = { ...ARRIVAL, externalId: "correction:arrival:2", currency: "USD", instrument: { ...ARRIVAL.instrument, currency: "USD" } };
    const { content, parsed } = correction([DEPOSIT, ARRIVAL, dollars]);
    expect(await checkCorrectionAgainstLedger(prisma, vault, parsed, { newInstruments: false })).toMatchObject({ problems: [], added: [] });
    const refusal = await commitCorrection(prisma, vault, { filename: "fix.json", content, parsed, newInstruments: false }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(LoaderCommitRefused);
    expect((await listLedger(prisma, vault)).map((tx) => tx.type)).toEqual([TransactionType.DIVIDEND]);
    expect(await prisma.instrument.findMany({ where: { isin: ISIN }, select: { currency: true } })).toEqual([{ currency: null }]);
  });

  it("refuses an account that does not exist, before anything is stored", async () => {
    const { vault } = await createVaultUser(prisma, { email: "corrections-missing@example.com" });
    const { content, parsed } = correction([DEPOSIT]);
    await expect(commitCorrection(prisma, vault, { filename: "fix.json", content, parsed, newInstruments: false })).rejects.toMatchObject({
      problems: ["account trading212:corrections-test does not exist for this user"]
    });
    expect(await listRawPayloadIds(prisma, vault)).toEqual([]);
  });
});
