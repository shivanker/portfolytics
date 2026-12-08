/**
 * Tamper cases generated from the vault manifest (review guardrail gap: nothing tied the
 * integrity cases to the manifest, so a new repository or a new authenticated copy could ship
 * without one). For every converted model, the fields its sealed payload lists as
 * "(authenticated copy)" or "(authenticated copies)" are read from `VAULT_MANIFEST`; each must
 * have a case below, and each case changes that plaintext column on a real row, written through
 * the real import, evidence, reconciliation, and valuation paths, to another valid value, then
 * reads the row through its repository and expects a `VaultIntegrityError` naming the field.
 *
 * Adding a copy to the manifest without a case here fails the coverage test. All values are
 * synthetic.
 */
import { AccountType, PrismaClient, RawPayloadKind, TransactionSource } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import { parseTransactionsCsv } from "@/lib/import/csv";
import { commitImportBatch, createImportPreview } from "@/lib/ledger/ingestion";
import { runReconciliation } from "@/lib/ledger/reconciliation";
import { storeRawPayload } from "@/lib/raw-payloads";
import { rebuildValuation } from "@/lib/valuation/persist";
import { readSnapshotState } from "@/lib/valuation/snapshot-store";
import type { VaultContext } from "@/lib/vault/context";
import { convertedPrivateModels, VAULT_MANIFEST } from "@/lib/vault/manifest";
import { getSnapshotSet } from "@/lib/vault/repos/broker-evidence";
import { getImportBatch, getImportBatchWithRows } from "@/lib/vault/repos/import-batches";
import { getListingChoice, listListingChoices, saveListingChoice } from "@/lib/vault/repos/listing-choices";
import { getRawPayload } from "@/lib/vault/repos/raw-payloads";
import { latestReconciliationRun } from "@/lib/vault/repos/reconciliation-runs";
import { getTransaction } from "@/lib/vault/repos/transactions";
import { insertTransferLinks, listTransferDecisions } from "@/lib/vault/repos/transfer-decisions";
import { D } from "@/lib/decimal";
import { instrumentIndex } from "@/lib/vault/indexes";
import { VaultIntegrityError } from "@/lib/vault/rows";
import { seedSnapshotSet } from "./helpers/evidence-seed";
import { seedAccount } from "./helpers/ledger-seed";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl || !isTestDatabase(new URL(testDatabaseUrl).pathname.replace(/^\//, ""))) {
  throw new Error("TEST_DATABASE_URL must point to the portfolytics_test database");
}
const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

const EMAIL = "tamper-owner@example.test";
const ISIN = "XS0TAMPER002";
const CSV = [
  "Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),Total,Currency (Total),ID",
  "Deposit,2024-01-01T09:00:00Z,,,,,,GBP,1000,GBP,tmp-0",
  `Market buy,2024-01-02T10:00:00Z,${ISIN},TMPR,Tamper Holdings plc,10,90,GBP,900,GBP,tmp-1`
].join("\n");

/** The fields each converted model's payload copies, as the manifest lists them. */
function manifestCopies(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const model of convertedPrivateModels()) {
    const fields: string[] = [];
    for (const entry of Object.values(VAULT_MANIFEST[model].fields)) {
      if (entry.class !== "private" || !("sealed" in entry) || !entry.sealed) continue;
      for (const item of entry.sealed) {
        const match = /^(.+?) \(authenticated cop(?:y|ies)\)$/.exec(item);
        if (match) fields.push(...match[1].split(/,\s*/));
      }
    }
    if (fields.length > 0) out.set(model, fields.sort());
  }
  return out;
}

type Fixture = {
  vault: VaultContext;
  userId: string;
  batchId: string;
  rawPayloadId: string;
  spareRawPayloadId: string;
  secondBatchId: string;
  rowId: string;
  transactionId: string;
  otherAccountId: string;
  snapshotSetId: string;
  runId: string;
  transferDecisionId: string;
};

async function importCsv(vault: VaultContext, durableKey: string) {
  const raw = await storeRawPayload({ prisma, vault, kind: RawPayloadKind.CSV_TEXT, provider: "tamper-broker", sourceRef: `${durableKey}.csv`, content: CSV });
  const transactions = parseTransactionsCsv(CSV, { institutionSlug: "tamper-broker", accountName: `Tamper ${durableKey}`, accountType: AccountType.ISA, accountCurrency: "GBP", durableAccountKey: durableKey });
  const preview = await createImportPreview({ prisma, vault, filename: `${durableKey}.csv`, rawPayloadId: raw.id, provider: "tamper-broker", source: TransactionSource.CSV, transactions });
  return commitImportBatch(prisma, vault, preview.id);
}

async function reset() {
  await prisma.user.deleteMany({ where: { email: EMAIL } });
  await prisma.instrument.deleteMany({ where: { isin: ISIN } });
}

let f: Fixture;

beforeEach(async () => {
  await reset();
  const { user, vault } = await createVaultUser(prisma, { email: EMAIL });
  const batch = await importCsv(vault, "tamper-isa");
  const second = await importCsv(vault, "tamper-gia");
  const spare = await storeRawPayload({ prisma, vault, kind: RawPayloadKind.CSV_TEXT, provider: "tamper-broker", sourceRef: "spare.csv", content: `${CSV}\n` });
  const withRows = (await getImportBatchWithRows(prisma, vault, batch.id))!;
  const buy = await prisma.transaction.findFirstOrThrow({ where: { importBatchId: batch.id, type: "BUY" } });
  const other = await seedAccount(prisma, vault, { institutionSlug: "tamper-broker", name: "Tamper other", durableKey: "tamper-broker:other" });
  const instrument = await prisma.instrument.findFirstOrThrow({ where: { isin: ISIN } });
  const set = await seedSnapshotSet(prisma, vault, {
    accountId: buy.accountId,
    asOf: new Date("2024-01-03T12:00:00.000Z"),
    positionsComplete: true,
    cashComplete: true,
    positions: [{ instrumentId: instrument.id, quantity: "10", marketValue: "950", currency: "GBP" }],
    cashBalances: [{ currency: "GBP", balance: "100" }]
  });
  await runReconciliation(prisma, vault);
  const run = (await latestReconciliationRun(prisma, vault))!;
  expect((await rebuildValuation(prisma, vault, { force: true, now: new Date("2024-01-10T12:00:00.000Z") })).status).toBe("BUILT");
  const end = (accountId: string, dedupKey: string, amount: string) => ({ accountId, dedupKey, tradeDate: new Date("2024-01-04T12:00:00.000Z"), currency: "GBP", amount: D(amount) });
  const [transferDecisionId] = await insertTransferLinks(prisma, vault, [{ out: end(buy.accountId, "tamper-out", "-50"), in: end(other.id, "tamper-in", "50") }]);
  f = {
    vault,
    userId: user.id,
    batchId: batch.id,
    rawPayloadId: batch.rawPayloadId,
    spareRawPayloadId: spare.id,
    secondBatchId: second.id,
    rowId: withRows.rows[0].id,
    transactionId: buy.id,
    otherAccountId: other.id,
    snapshotSetId: set.id,
    runId: run.id,
    transferDecisionId
  };
});

afterAll(async () => {
  await reset();
  await prisma.$disconnect();
});

type Case = { tamper: () => Promise<unknown>; read: () => Promise<unknown> };

const later = (date: Date) => new Date(date.getTime() + 1000);

/** One case per authenticated copy: change the plaintext column, then read through the repository. */
const CASES: Record<string, Record<string, Case>> = {
  RawPayload: {
    kind: { tamper: () => prisma.rawPayload.update({ where: { id: f.rawPayloadId }, data: { kind: "MANUAL_JSON" } }), read: () => getRawPayload(prisma, f.vault, f.rawPayloadId) }
  },
  ImportBatch: {
    source: { tamper: () => prisma.importBatch.update({ where: { id: f.batchId }, data: { source: "MANUAL" } }), read: () => getImportBatch(prisma, f.vault, f.batchId) },
    rawPayloadId: {
      tamper: () => prisma.importBatch.update({ where: { id: f.batchId }, data: { rawPayloadId: f.spareRawPayloadId } }),
      read: () => getImportBatch(prisma, f.vault, f.batchId)
    }
  },
  ImportRow: {
    importBatchId: {
      tamper: async () => {
        const row = await prisma.importRow.findUniqueOrThrow({ where: { id: f.rowId } });
        await prisma.importRow.deleteMany({ where: { importBatchId: f.secondBatchId, rowNumber: row.rowNumber } });
        await prisma.importRow.update({ where: { id: f.rowId }, data: { importBatchId: f.secondBatchId } });
      },
      read: () => getImportBatchWithRows(prisma, f.vault, f.secondBatchId)
    },
    rowNumber: { tamper: () => prisma.importRow.update({ where: { id: f.rowId }, data: { rowNumber: 999 } }), read: () => getImportBatchWithRows(prisma, f.vault, f.batchId) },
    disposition: { tamper: () => prisma.importRow.update({ where: { id: f.rowId }, data: { disposition: "INVALID" } }), read: () => getImportBatchWithRows(prisma, f.vault, f.batchId) }
  },
  Transaction: {
    accountId: { tamper: () => prisma.transaction.update({ where: { id: f.transactionId }, data: { accountId: f.otherAccountId } }), read: () => getTransaction(prisma, f.vault, f.transactionId) },
    type: { tamper: () => prisma.transaction.update({ where: { id: f.transactionId }, data: { type: "SELL" } }), read: () => getTransaction(prisma, f.vault, f.transactionId) },
    tradeDate: {
      tamper: async () => {
        const row = await prisma.transaction.findUniqueOrThrow({ where: { id: f.transactionId } });
        await prisma.transaction.update({ where: { id: f.transactionId }, data: { tradeDate: later(row.tradeDate) } });
      },
      read: () => getTransaction(prisma, f.vault, f.transactionId)
    },
    source: { tamper: () => prisma.transaction.update({ where: { id: f.transactionId }, data: { source: "MANUAL" } }), read: () => getTransaction(prisma, f.vault, f.transactionId) }
  },
  BrokerSnapshotSet: {
    accountId: { tamper: () => prisma.brokerSnapshotSet.update({ where: { id: f.snapshotSetId }, data: { accountId: f.otherAccountId } }), read: () => getSnapshotSet(prisma, f.vault, f.snapshotSetId) },
    source: { tamper: () => prisma.brokerSnapshotSet.update({ where: { id: f.snapshotSetId }, data: { source: "CSV" } }), read: () => getSnapshotSet(prisma, f.vault, f.snapshotSetId) },
    asOf: {
      tamper: async () => {
        const row = await prisma.brokerSnapshotSet.findUniqueOrThrow({ where: { id: f.snapshotSetId } });
        await prisma.brokerSnapshotSet.update({ where: { id: f.snapshotSetId }, data: { asOf: later(row.asOf) } });
      },
      read: () => getSnapshotSet(prisma, f.vault, f.snapshotSetId)
    },
    positionsComplete: { tamper: () => prisma.brokerSnapshotSet.update({ where: { id: f.snapshotSetId }, data: { positionsComplete: false } }), read: () => getSnapshotSet(prisma, f.vault, f.snapshotSetId) },
    cashComplete: { tamper: () => prisma.brokerSnapshotSet.update({ where: { id: f.snapshotSetId }, data: { cashComplete: false } }), read: () => getSnapshotSet(prisma, f.vault, f.snapshotSetId) }
  },
  ReconciliationRun: {
    status: {
      tamper: async () => {
        const row = await prisma.reconciliationRun.findUniqueOrThrow({ where: { id: f.runId } });
        await prisma.reconciliationRun.update({ where: { id: f.runId }, data: { status: row.status === "MATCHED" ? "MISMATCHED" : "MATCHED" } });
      },
      read: () => latestReconciliationRun(prisma, f.vault)
    },
    asOf: {
      tamper: async () => {
        const row = await prisma.reconciliationRun.findUniqueOrThrow({ where: { id: f.runId } });
        await prisma.reconciliationRun.update({ where: { id: f.runId }, data: { asOf: later(row.asOf) } });
      },
      read: () => latestReconciliationRun(prisma, f.vault)
    }
  },
  TransferDecision: {
    // The check constraint ties the indexes to the kind, so the indexes change with it.
    kind: {
      tamper: () => prisma.transferDecision.update({ where: { id: f.transferDecisionId }, data: { kind: "DISMISSAL", outEndIndex: null, inEndIndex: null, pairIndex: "AAAAAAAAAAAAAAAAAAAAAA" } }),
      read: () => listTransferDecisions(prisma, f.vault)
    }
  },
  ValuationSnapshot: {
    engineVersion: { tamper: () => prisma.valuationSnapshot.update({ where: { userId: f.userId }, data: { engineVersion: 999 } }), read: () => readSnapshotState(prisma, f.vault) },
    inputsHash: { tamper: () => prisma.valuationSnapshot.update({ where: { userId: f.userId }, data: { inputsHash: "AAAAAAAAAAAAAAAAAAAAAA" } }), read: () => readSnapshotState(prisma, f.vault) }
  }
};

const COPIES = manifestCopies();
const ALL_CASES = [...COPIES].flatMap(([model, fields]) => fields.map((field) => [model, field] as const));

describe("tamper cases generated from the manifest's authenticated copies", () => {
  it("every authenticated copy in the manifest has a case, and every case names a copy", () => {
    expect(COPIES.size).toBeGreaterThanOrEqual(7);
    for (const [model, fields] of COPIES) expect(Object.keys(CASES[model] ?? {}).sort(), model).toEqual(fields);
    expect(Object.keys(CASES).sort()).toEqual([...COPIES.keys()].sort());
  });

  it.each(ALL_CASES)("%s.%s: a changed plaintext column fails the read", async (model, field) => {
    const testCase = CASES[model]?.[field];
    if (!testCase) throw new Error(`no tamper case for ${model}.${field}`);
    await expect(testCase.read()).resolves.not.toBeNull();
    await testCase.tamper();
    const failure = await testCase.read().then(
      () => null,
      (error: unknown) => error
    );
    expect(failure, `${model}.${field}`).toBeInstanceOf(VaultIntegrityError);
    expect(failure).toMatchObject({ table: model, field });
  });
});

// A listing choice has no authenticated copy; its plaintext instrument index (one choice per
// instrument) is recomputed from the sealed instrument id on every read.
describe("a listing choice's instrument index", () => {
  const choose = (instrumentId: string, symbol: string) =>
    saveListingChoice(prisma, f.vault, { instrumentId, choice: { kind: "LISTING", provider: "yahoo", symbol }, origin: "LOOKUP", checkAtChoice: "PASSED", chosenAt: new Date("2024-01-05T12:00:00.000Z"), expectedRevision: null });

  it("moved to another instrument fails the read", async () => {
    const instrument = await prisma.instrument.findFirstOrThrow({ where: { isin: ISIN } });
    const choice = await choose(instrument.id, "TMPR.L");
    await expect(getListingChoice(prisma, f.vault, instrument.id)).resolves.toMatchObject({ id: choice.id });
    await prisma.userListingChoice.update({ where: { id: choice.id }, data: { instrumentIndex: instrumentIndex(f.vault, "another-instrument") } });
    const failure = await listListingChoices(prisma, f.vault).then(
      () => null,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(VaultIntegrityError);
    expect(failure).toMatchObject({ table: "UserListingChoice", field: "instrumentIndex" });
  });

  it("a payload moved to another choice row does not open", async () => {
    const instrument = await prisma.instrument.findFirstOrThrow({ where: { isin: ISIN } });
    const first = await choose(instrument.id, "TMPR.L");
    const second = await choose("tamper-other-instrument", "OTHR");
    const stored = await prisma.userListingChoice.findUniqueOrThrow({ where: { id: first.id } });
    // The payload is bound to its row id, so it does not open on another row.
    await prisma.userListingChoice.update({ where: { id: second.id }, data: { payload: stored.payload } });
    await expect(getListingChoice(prisma, f.vault, "tamper-other-instrument")).rejects.toThrow();
    await expect(getListingChoice(prisma, f.vault, instrument.id)).resolves.toMatchObject({ id: first.id });
  });
});
