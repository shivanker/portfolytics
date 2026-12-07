import fs from "node:fs";
import path from "node:path";
import {
  AccountType,
  PrismaClient,
  RawPayloadKind,
  ReplayStatus,
  TransactionSource
} from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import { parseTransactionsCsv } from "@/lib/import/csv";
import { getLedgerHoldings } from "@/lib/ledger/holdings";
import {
  classifyCanonicalTransaction,
  commitImportBatch,
  commitImportBatches,
  CommitRefused,
  createImportPreview,
  rollbackImportBatch
} from "@/lib/ledger/ingestion";
import { resolveInstrument } from "@/lib/ledger/instruments";
import type { CanonicalTransaction } from "@/lib/ledger/types";
import { storeRawPayload } from "@/lib/raw-payloads";
import type { VaultContext } from "@/lib/vault/context";
import { listAccounts } from "@/lib/vault/repos/accounts";
import { getImportBatch, getImportBatchWithRows } from "@/lib/vault/repos/import-batches";
import { getRawPayload, getRawPayloadWithContent } from "@/lib/vault/repos/raw-payloads";
import { getTransaction, listLedger } from "@/lib/vault/repos/transactions";
import { createVaultUser } from "./helpers/vault-user";

const fixture = fs.readFileSync(
  path.join(process.cwd(), "tests/fixtures/trading212.csv"),
  "utf8"
);
const testDatabaseUrl = process.env.TEST_DATABASE_URL;

if (!testDatabaseUrl) {
  throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
}

const databaseName = new URL(testDatabaseUrl).pathname.replace(/^\//, "");
if (!isTestDatabase(databaseName)) {
  throw new Error(`Refusing to run integration tests against database '${databaseName}'`);
}

const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

function transactions(content = fixture) {
  return parseTransactionsCsv(content, {
    institutionSlug: "trading212",
    accountName: "Integration Test ISA",
    accountType: AccountType.ISA,
    accountCurrency: "GBP",
    durableAccountKey: "integration-test-isa"
  });
}

/** The user's ledger, decrypted through the vault (rows are encrypted at rest). */
async function ledgerOf(user: { vault: VaultContext }) {
  return listLedger(prisma, user.vault);
}

/** A synthetic user with real keys; `vault` is what a signed-in request carries. */
async function createUser(email: string) {
  const { user, vault } = await createVaultUser(prisma, { email });
  return Object.assign(user, { vault });
}

async function stageImport(params: {
  vault: VaultContext;
  content?: string;
  canonical?: CanonicalTransaction[];
  filename?: string;
}) {
  const content = params.content ?? fixture;
  const filename = params.filename ?? "trading212.csv";
  const raw = await storeRawPayload({
    prisma,
    vault: params.vault,
    kind: RawPayloadKind.CSV_TEXT,
    provider: "trading212",
    sourceRef: filename,
    content,
    metadata: { filename }
  });

  return createImportPreview({
    prisma,
    vault: params.vault,
    filename,
    rawPayloadId: raw.id,
    provider: "trading212",
    source: TransactionSource.CSV,
    transactions: params.canonical ?? transactions(content)
  });
}

async function resetDatabase() {
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
  await prisma.institution.deleteMany();
}

beforeAll(async () => {
  await prisma.$connect();
  const [database] = await prisma.$queryRaw<Array<{ name: string }>>`
    SELECT current_database() AS name
  `;
  if (!isTestDatabase(database?.name)) {
    throw new Error(`Refusing to run integration tests against database '${database?.name}'`);
  }
});

beforeEach(resetDatabase);

afterAll(async () => {
  await resetDatabase();
  await prisma.$disconnect();
});

describe.sequential("ledger ingestion against Postgres", () => {
  it("stores identical bytes as distinct immutable occurrences", async () => {
    const user = await createUser("occurrences@example.com");
    const first = await storeRawPayload({
      prisma,
      vault: user.vault,
      kind: RawPayloadKind.CSV_TEXT,
      provider: "trading212",
      sourceRef: "first.csv",
      content: fixture,
      metadata: { filename: "first.csv", marker: "first" }
    });
    await prisma.rawPayload.update({
      where: { id: first.id },
      data: { replayStatus: ReplayStatus.PARSED }
    });

    const second = await storeRawPayload({
      prisma,
      vault: user.vault,
      kind: RawPayloadKind.CSV_TEXT,
      provider: "trading212",
      sourceRef: "second.csv",
      content: fixture,
      metadata: { filename: "second.csv", marker: "second" }
    });

    expect(second.id).not.toBe(first.id);
    expect(second.sha256).toBe(first.sha256);
    expect(second.content).toBe(first.content);
    expect(await prisma.rawPayload.count({ where: { userId: user.id } })).toBe(2);
    await expect(getRawPayloadWithContent(prisma, user.vault, first.id)).resolves.toMatchObject({
      content: fixture,
      sourceRef: "first.csv",
      metadata: { filename: "first.csv", marker: "first" },
      replayStatus: "PARSED"
    });
    await expect(getRawPayloadWithContent(prisma, user.vault, second.id)).resolves.toMatchObject({
      content: fixture,
      sourceRef: "second.csv",
      metadata: { filename: "second.csv", marker: "second" },
      replayStatus: "PENDING"
    });
  });

  it("previews and commits transactions, then derives holdings and cash", async () => {
    const user = await createUser("commit@example.com");
    const preview = await stageImport({ vault: user.vault });

    expect(preview.status).toBe("STAGED");
    expect(preview.rows.map((row) => row.disposition)).toEqual(["NEW", "NEW", "NEW"]);
    expect(preview).toMatchObject({
      rowCount: 3,
      insertedCount: 3,
      duplicateCount: 0,
      conflictCount: 0,
      errorCount: 0
    });
    expect(await prisma.account.count()).toBe(0);
    expect(await prisma.instrument.count()).toBe(0);
    expect(await prisma.transaction.count()).toBe(0);

    const committed = await commitImportBatch(prisma, user.vault, preview.id);
    expect(committed).toMatchObject({ status: "COMMITTED", insertedCount: 3 });
    expect(await prisma.transaction.count({ where: { userId: user.id } })).toBe(3);

    const ledger = await getLedgerHoldings(prisma, user.vault);
    expect(ledger.holdings).toHaveLength(1);
    expect(ledger.holdings[0]).toMatchObject({ symbol: "VWRP" });
    expect(ledger.holdings[0].quantity.toString()).toBe("8");
    expect(ledger.holdings[0].bookCost.toString()).toBe("720");
    expect(ledger.holdings[0].averageCost.toString()).toBe("90");
    expect(ledger.cash).toHaveLength(1);
    expect(ledger.cash[0].currency).toBe("GBP");
    expect(ledger.cash[0].balance.toString()).toBe("290");
    await expect(commitImportBatch(prisma, user.vault, preview.id)).rejects.toMatchObject({
      status: 409
    });
  });

  it("records shared market-data needs at commit, lowering and never raising them", async () => {
    await prisma.fxCurrencyNeed.deleteMany();
    const user = await createUser("needs@example.com");
    await commitImportBatch(prisma, user.vault, (await stageImport({ vault: user.vault })).id);
    const needs = async () => (await prisma.fxCurrencyNeed.findMany({ orderBy: { currency: "asc" } })).map((row) => [row.currency, row.neededFrom.toISOString().slice(0, 10)]);
    expect(await needs()).toEqual([["GBP", "2024-01-01"]]);
    // The new instrument had no market link to record on; resolution creates it with a need.
    const instrument = await prisma.instrument.findFirstOrThrow({ where: { symbol: "VWRP" } });
    expect(await prisma.instrumentMarketLink.count()).toBe(0);
    await prisma.instrumentMarketLink.create({
      data: { instrumentId: instrument.id, status: "UNRESOLVED", candidates: [], checkedAt: new Date(), neededFrom: new Date("2024-01-01T00:00:00Z") }
    });
    const header = fixture.split("\n")[0];
    const earlier = `${header}\nMarket buy,2022-06-15T10:00:00Z,IE00BK5BQT80,VWRP,Vanguard FTSE All-World UCITS ETF,1,80,USD,80,USD,t212-early\n`;
    const later = `${header}\nMarket buy,2026-03-02T10:00:00Z,IE00BK5BQT80,VWRP,Vanguard FTSE All-World UCITS ETF,1,99,GBP,99,GBP,t212-late\n`;
    await commitImportBatch(prisma, user.vault, (await stageImport({ vault: user.vault, content: later, filename: "later.csv" })).id);
    const link = async () => (await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: instrument.id } })).neededFrom!.toISOString().slice(0, 10);
    expect(await link()).toBe("2024-01-01");
    await commitImportBatch(prisma, user.vault, (await stageImport({ vault: user.vault, content: earlier, filename: "earlier.csv" })).id);
    expect(await link()).toBe("2022-01-01");
    expect(await needs()).toEqual([["GBP", "2022-01-01"], ["USD", "2022-01-01"]]);
  });

  it("stores day-granular creation dates on shared catalogue rows", async () => {
    const user = await createUser("catalogue-dates@example.com");
    await commitImportBatch(prisma, user.vault, (await stageImport({ vault: user.vault })).id);
    const instrument = await prisma.instrument.findFirstOrThrow({ where: { symbol: "VWRP" }, include: { aliases: true } });
    const midnight = (date: Date) => date.getUTCHours() === 0 && date.getUTCMinutes() === 0 && date.getUTCSeconds() === 0 && date.getUTCMilliseconds() === 0;
    expect(midnight(instrument.createdAt)).toBe(true);
    expect(instrument.aliases.length).toBeGreaterThan(0);
    expect(instrument.aliases.every((alias) => midnight(alias.createdAt))).toBe(true);
    const link = await prisma.instrumentMarketLink.create({ data: { instrumentId: instrument.id, status: "UNRESOLVED", candidates: [], checkedAt: new Date() } });
    expect(midnight(link.createdAt)).toBe(true);
  });

  it("keeps an account's type when a later import does not carry one", async () => {
    const user = await createUser("account-type@example.com");
    const first = await stageImport({ vault: user.vault });
    await commitImportBatch(prisma, user.vault, first.id);

    const [template] = transactions();
    const untyped: CanonicalTransaction = {
      ...template,
      account: { ...template.account, accountType: undefined },
      externalId: "untyped-follow-up",
      description: "Follow-up row from a source without an account type"
    };
    const second = await stageImport({ vault: user.vault, canonical: [untyped], filename: "follow-up.csv", content: "follow-up" });
    await commitImportBatch(prisma, user.vault, second.id);

    const accounts = await listAccounts(prisma, user.vault);
    expect(accounts).toHaveLength(1);
    expect(accounts[0].accountType).toBe(AccountType.ISA);
  });

  it("classifies an exact re-import as duplicate", async () => {
    const user = await createUser("duplicate@example.com");
    const first = await stageImport({ vault: user.vault });
    await commitImportBatch(prisma, user.vault, first.id);

    const duplicate = await stageImport({
      vault: user.vault,
      filename: "same-transactions-again.csv"
    });

    expect(duplicate.rows.map((row) => row.disposition)).toEqual([
      "DUPLICATE",
      "DUPLICATE",
      "DUPLICATE"
    ]);
    expect(duplicate).toMatchObject({
      insertedCount: 0,
      duplicateCount: 3,
      conflictCount: 0,
      errorCount: 0
    });
    expect(duplicate.rawPayloadId).not.toBe(first.rawPayloadId);
    // Staged in this order, so creation order is [first, duplicate].
    const occurrences = await Promise.all(
      [first.id, duplicate.id].map(async (id) => {
        const batch = (await getImportBatch(prisma, user.vault, id))!;
        return { ...batch, rawPayload: (await getRawPayload(prisma, user.vault, batch.rawPayloadId))! };
      })
    );
    expect(occurrences).toHaveLength(2);
    expect(occurrences.map((batch) => batch.filename)).toEqual([
      "trading212.csv",
      "same-transactions-again.csv"
    ]);
    expect(occurrences.map((batch) => batch.rawPayload.sourceRef)).toEqual([
      "trading212.csv",
      "same-transactions-again.csv"
    ]);
    expect(occurrences[0].rawPayload.sha256).toBe(occurrences[1].rawPayload.sha256);
    const originalTransactionIds = await prisma.transaction.findMany({
      where: { userId: user.id },
      select: { id: true },
      orderBy: { id: "asc" }
    });
    expect(duplicate.rows.map((row) => row.transactionId).sort()).toEqual(
      originalTransactionIds.map((transaction) => transaction.id).sort()
    );

    const committedDuplicate = await commitImportBatch(prisma, user.vault, duplicate.id);
    expect(committedDuplicate).toMatchObject({
      status: "COMMITTED",
      insertedCount: 0,
      duplicateCount: 3
    });
    expect(await prisma.transaction.count({ where: { userId: user.id } })).toBe(3);
    expect(
      await prisma.transaction.count({
        where: { userId: user.id, rawPayloadId: first.rawPayloadId }
      })
    ).toBe(3);
  });

  it("flags changed economic fields under the same provider transaction ID", async () => {
    const user = await createUser("conflict@example.com");
    const first = await stageImport({ vault: user.vault });
    await commitImportBatch(prisma, user.vault, first.id);

    const changedContent = fixture.replace(",900,GBP,t212-1", ",999,GBP,t212-1");
    expect(transactions(changedContent)[0].amount?.toString()).toBe("-999");
    const conflict = await stageImport({
      vault: user.vault,
      content: changedContent,
      filename: "economically-changed.csv"
    });

    expect(conflict.rows[0]).toMatchObject({
      disposition: "CONFLICT",
      errors: ["amount"]
    });
    expect(conflict).toMatchObject({ insertedCount: 0, conflictCount: 1, duplicateCount: 2 });
    const committedConflict = await commitImportBatch(prisma, user.vault, conflict.id);
    expect(committedConflict).toMatchObject({
      status: "COMMITTED",
      insertedCount: 0,
      conflictCount: 1,
      duplicateCount: 2
    });
    expect(await prisma.transaction.count({ where: { userId: user.id } })).toBe(3);
    const original = (await ledgerOf(user)).find((tx) => tx.externalId === "t212-1")!;
    expect(original.amount.toString()).toBe("-900");
  });

  it("reclassifies changed economics when two previews were staged as new", async () => {
    const user = await createUser("stale-preview-conflict@example.com");
    const original = transactions()[0];
    const first = await stageImport({ vault: user.vault, canonical: [original] });
    const second = await stageImport({
      vault: user.vault,
      filename: "changed-after-preview.csv",
      canonical: [{ ...original, amount: "-999" }]
    });
    expect(first.rows[0].disposition).toBe("NEW");
    expect(second.rows[0].disposition).toBe("NEW");

    await commitImportBatch(prisma, user.vault, first.id);
    const committed = await commitImportBatch(prisma, user.vault, second.id);

    expect(committed).toMatchObject({
      insertedCount: 0,
      duplicateCount: 0,
      conflictCount: 1
    });
    expect(committed.rows[0]).toMatchObject({
      disposition: "CONFLICT",
      errors: ["amount"]
    });
    expect(await prisma.transaction.count({ where: { userId: user.id } })).toBe(1);
    const [retained] = await ledgerOf(user);
    expect(retained.amount.toString()).toBe("-900");
  });

  it("promotes a staged duplicate to new after its referenced transaction is rolled back", async () => {
    const user = await createUser("stale-preview-rollback@example.com");
    const original = await stageImport({ vault: user.vault });
    await commitImportBatch(prisma, user.vault, original.id);
    const duplicate = await stageImport({
      vault: user.vault,
      filename: "duplicate-before-rollback.csv"
    });
    expect(duplicate.rows.every((row) => row.disposition === "DUPLICATE")).toBe(true);

    await rollbackImportBatch(prisma, user.vault, original.id);
    expect(
      await prisma.importRow.count({
        where: { importBatchId: duplicate.id, transactionId: null }
      })
    ).toBe(3);

    const committed = await commitImportBatch(prisma, user.vault, duplicate.id);
    expect(committed).toMatchObject({
      insertedCount: 3,
      duplicateCount: 0,
      conflictCount: 0
    });
    expect(committed.rows.every((row) => row.disposition === "NEW")).toBe(true);
    expect(await prisma.transaction.count({ where: { userId: user.id } })).toBe(3);
    expect(
      await prisma.transaction.count({
        where: { userId: user.id, importBatchId: duplicate.id }
      })
    ).toBe(3);
  });

  it("compares resolved instruments and full transaction instants", async () => {
    const user = await createUser("commit-identity@example.com");
    const original = {
      ...transactions()[0],
      settleDate: new Date("2024-01-04T10:00:00Z")
    };
    const first = await stageImport({ vault: user.vault, canonical: [original] });
    const otherInstrument = await stageImport({
      vault: user.vault,
      filename: "other-instrument.csv",
      canonical: [
        {
          ...original,
          instrument: {
            name: "Different instrument",
            symbol: "DIFF",
            isin: "GB00DIFFERENT1",
            currency: "GBP",
            aliases: [
              { source: "trading212", aliasType: "symbol", aliasValue: "DIFF" }
            ]
          }
        }
      ]
    });
    await commitImportBatch(prisma, user.vault, first.id);
    const instrumentConflict = await commitImportBatch(
      prisma,
      user.vault,
      otherInstrument.id
    );
    expect(instrumentConflict.rows[0]).toMatchObject({
      disposition: "CONFLICT",
      errors: ["instrumentId"]
    });

    const shifted = await stageImport({
      vault: user.vault,
      filename: "shifted-time.csv",
      canonical: [
        { ...original, tradeDate: new Date(original.tradeDate.getTime() + 1) }
      ]
    });
    expect(shifted.rows[0]).toMatchObject({
      disposition: "CONFLICT",
      errors: ["tradeDate"]
    });
    const shiftedSettlement = await stageImport({
      vault: user.vault,
      filename: "shifted-settlement.csv",
      canonical: [
        { ...original, settleDate: new Date(original.settleDate.getTime() + 1) }
      ]
    });
    expect(shiftedSettlement.rows[0]).toMatchObject({
      disposition: "CONFLICT",
      errors: ["settleDate"]
    });
    const sameInstant = await stageImport({
      vault: user.vault,
      filename: "same-instant.csv",
      canonical: [
        { ...original, tradeDate: new Date("2024-01-02T11:00:00+01:00") }
      ]
    });
    expect(sameInstant.rows[0].disposition).toBe("DUPLICATE");
  });

  it("recognizes alternate aliases that converge on one canonical instrument", async () => {
    const user = await createUser("alias-convergence@example.com");
    const original = transactions()[0];
    const first = await stageImport({ vault: user.vault, canonical: [original] });
    await commitImportBatch(prisma, user.vault, first.id);
    const [transaction] = await ledgerOf(user);
    await prisma.instrumentAlias.create({
      data: {
        instrumentId: transaction.instrumentId!,
        source: "canonical",
        aliasType: "symbol",
        aliasValue: "ALT"
      }
    });

    const alternate = await stageImport({
      vault: user.vault,
      filename: "alternate-alias.csv",
      canonical: [
        {
          ...original,
          instrument: {
            name: original.instrument?.name,
            symbol: "ALT",
            currency: "GBP"
          }
        }
      ]
    });

    expect(alternate.rows[0].disposition).toBe("DUPLICATE");
    const committed = await commitImportBatch(prisma, user.vault, alternate.id);
    expect(committed.rows[0].disposition).toBe("DUPLICATE");
  });

  it("adds nothing to the catalogue for a row that repeats an earlier row's file id and ends as a conflict", async () => {
    const user = await createUser("repeat-reference@example.com");
    const fixtureRow = transactions()[0];
    // One file, two trades under one file id. The first names its instrument by ticker alone and
    // is stored; the second names a security the catalogue does not know by its ISIN and
    // conflicts with the first, so its instrument is never created (the pass that resolves
    // traded lines by ISIN first must not reach the catalogue for it).
    const original = { ...fixtureRow, instrument: { name: fixtureRow.instrument?.name, symbol: fixtureRow.instrument?.symbol, currency: fixtureRow.instrument?.currency, aliases: fixtureRow.instrument?.aliases } };
    expect(original.type).toBe("BUY");
    const other = { name: "Repeated reference", symbol: "RPTD", isin: "GB00REPEAT10", currency: "GBP" };
    const staged = await stageImport({ vault: user.vault, canonical: [original, { ...original, instrument: other }] });
    expect(staged.rows.map((row) => row.disposition)).toEqual(["NEW", "CONFLICT"]);
    const committed = await commitImportBatch(prisma, user.vault, staged.id);
    expect(committed).toMatchObject({ insertedCount: 1, conflictCount: 1 });
    expect(await prisma.instrument.count({ where: { OR: [{ isin: "GB00REPEAT10" }, { symbol: "RPTD" }] } })).toBe(0);
    expect(await prisma.instrument.count()).toBe(1);
  });

  it("adds nothing to the catalogue for a row of a second file that repeats a file id of the first, in one commit", async () => {
    const user = await createUser("repeat-across-files@example.com");
    const fixtureRow = transactions()[0];
    // The first file's trade names its instrument by ticker alone; the second file repeats the
    // file id with the same ticker and an ISIN the catalogue does not know. Resolved first, the
    // second row would create that instrument and the first would then land on it.
    const tickerOnly = { name: fixtureRow.instrument?.name, symbol: fixtureRow.instrument?.symbol, currency: fixtureRow.instrument?.currency };
    const original = { ...fixtureRow, instrument: tickerOnly };
    expect(original.type).toBe("BUY");
    const first = await stageImport({ vault: user.vault, canonical: [original], filename: "first.csv", content: "first" });
    const second = await stageImport({ vault: user.vault, canonical: [{ ...original, instrument: { ...tickerOnly, isin: "XS0ZZBATCH17" } }], filename: "second.csv", content: "second" });
    await expect(commitImportBatches(prisma, user.vault, [first.id, second.id], { expect: "NEW_OR_DUPLICATE" })).rejects.toBeInstanceOf(CommitRefused);
    expect(await prisma.instrument.count()).toBe(0);
    expect(await listLedger(prisma, user.vault)).toEqual([]);
  });

  it("calls a stored row changed when the file now gives it two tickers that name no instrument in common", async () => {
    const user = await createUser("disjoint-tickers@example.com");
    const fixtureRow = transactions()[0];
    const original = { ...fixtureRow, instrument: { name: "Ticker Only", symbol: "NFND", currency: fixtureRow.instrument?.currency } };
    await commitImportBatch(prisma, user.vault, (await stageImport({ vault: user.vault, canonical: [original] })).id);
    const [{ instrumentId: stored }] = await listLedger(prisma, user.vault);
    // A broker's ticker that two other securities claim.
    const broker = [{ source: "trading212", aliasType: "symbol", aliasValue: "SHRD" }];
    const others = await prisma.$transaction(async (tx) => [
      (await resolveInstrument(tx, { symbol: "ONEA", name: "First", isin: "US0000WPRT01", currency: "USD", aliases: broker }))!.id,
      (await resolveInstrument(tx, { symbol: "TWOB", name: "Second", isin: "GB0000WPAB07", currency: "USD", aliases: broker }))!.id
    ]);
    expect(others).not.toContain(stored);
    // The same file id, now under the stored row's ticker and that broker ticker: the two name no
    // instrument in common, so this is a changed row, not the stored one again.
    const replay = await stageImport({ vault: user.vault, canonical: [{ ...original, instrument: { ...original.instrument, aliases: broker } }], filename: "replay.csv", content: "replay" });
    expect(replay.rows.map((row) => row.disposition)).toEqual(["CONFLICT"]);
    expect(await commitImportBatch(prisma, user.vault, replay.id)).toMatchObject({ insertedCount: 0, duplicateCount: 0, conflictCount: 1 });
  });

  it("rejects contradictory strong identifiers even when a weak alias matches", async () => {
    const user = await createUser("strong-identifier-conflict@example.com");
    const fixtureTransaction = transactions()[0];
    const original = {
      ...fixtureTransaction,
      instrument: {
        ...fixtureTransaction.instrument!,
        cusip: "123456782",
        figi: "BBG000RGNL02"
      }
    };
    const first = await stageImport({ vault: user.vault, canonical: [original] });
    await commitImportBatch(prisma, user.vault, first.id);

    for (const [field, value] of [
      ["isin", "IE00DIFFRNT8"],
      ["cusip", "987654324"],
      ["figi", "BBG000DFFRN0"]
    ] as const) {
      const contradictory = await stageImport({
        vault: user.vault,
        filename: `contradictory-${field}.csv`,
        canonical: [
          {
            ...original,
            instrument: { ...original.instrument, [field]: value }
          }
        ]
      });
      expect(contradictory.rows[0]).toMatchObject({
        disposition: "CONFLICT",
        errors: ["instrumentId"]
      });
      const committed = await commitImportBatch(prisma, user.vault, contradictory.id);
      expect(committed.rows[0]).toMatchObject({
        disposition: "CONFLICT",
        errors: ["instrumentId"]
      });
    }

    expect(
      await prisma.instrumentAlias.count({
        where: {
          OR: [
            { aliasType: "isin", aliasValue: "IE00DIFFRNT8" },
            { aliasType: "cusip", aliasValue: "987654324" },
            { aliasType: "figi", aliasValue: "BBG000DFFRN0" }
          ]
        }
      })
    ).toBe(0);
    expect(await prisma.instrument.count()).toBe(1);
  });

  it("requires a strong anchor before enriching an instrument identity", async () => {
    const user = await createUser("strong-identifier-anchor@example.com");
    const fixtureTransaction = transactions()[0];
    const weakIdentity = {
      name: fixtureTransaction.instrument?.name,
      symbol: fixtureTransaction.instrument?.symbol,
      currency: fixtureTransaction.instrument?.currency,
      aliases: fixtureTransaction.instrument?.aliases
    };
    const weak = await stageImport({
      vault: user.vault,
      canonical: [{ ...fixtureTransaction, instrument: weakIdentity }]
    });
    const weakCommitted = await commitImportBatch(prisma, user.vault, weak.id);
    const weakTransaction = (await getTransaction(prisma, user.vault, weakCommitted.rows[0].transactionId!))!;

    const unanchored = await stageImport({
      vault: user.vault,
      filename: "unanchored-isin.csv",
      canonical: [
        {
          ...fixtureTransaction,
          instrument: { ...weakIdentity, isin: fixtureTransaction.instrument?.isin }
        }
      ]
    });
    expect(unanchored.rows[0]).toMatchObject({
      disposition: "CONFLICT",
      errors: ["instrumentId"]
    });
    await expect(
      commitImportBatch(prisma, user.vault, unanchored.id)
    ).resolves.toMatchObject({ conflictCount: 1 });
    expect(
      await prisma.instrumentAlias.count({ where: { aliasType: "isin" } })
    ).toBe(0);

    const unanchoredNewRow = await stageImport({
      vault: user.vault,
      filename: "unanchored-new-row.csv",
      canonical: [
        {
          ...fixtureTransaction,
          externalId: "unanchored-new-row",
          instrument: { ...weakIdentity, isin: fixtureTransaction.instrument?.isin }
        }
      ]
    });
    await expect(
      commitImportBatch(prisma, user.vault, unanchoredNewRow.id)
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      prisma.importBatch.findUniqueOrThrow({ where: { id: unanchoredNewRow.id } })
    ).resolves.toMatchObject({ status: "STAGED" });

    const anchoredIdentity = {
      ...fixtureTransaction.instrument!,
      symbol: "ANCHORED",
      aliases: []
    };
    const anchored = await stageImport({
      vault: user.vault,
      filename: "anchored.csv",
      canonical: [
        {
          ...fixtureTransaction,
          externalId: "anchored-original",
          instrument: anchoredIdentity
        }
      ]
    });
    const anchoredCommitted = await commitImportBatch(prisma, user.vault, anchored.id);
    const anchoredTransaction = (await getTransaction(prisma, user.vault, anchoredCommitted.rows[0].transactionId!))!;
    const enriched = await stageImport({
      vault: user.vault,
      filename: "anchored-enrichment.csv",
      canonical: [
        {
          ...fixtureTransaction,
          externalId: "anchored-enrichment",
          instrument: { ...anchoredIdentity, figi: "BBG000NRCHD9" }
        }
      ]
    });
    const enrichedCommitted = await commitImportBatch(prisma, user.vault, enriched.id);
    const enrichedTransaction = (await getTransaction(prisma, user.vault, enrichedCommitted.rows[0].transactionId!))!;
    expect(enrichedTransaction.instrumentId).toBe(anchoredTransaction.instrumentId);
    expect(enrichedTransaction.instrumentId).not.toBe(weakTransaction.instrumentId);
    expect(
      await prisma.instrumentAlias.count({
        where: { aliasType: "figi", aliasValue: "BBG000NRCHD9" }
      })
    ).toBe(1);
  });

  it("serializes concurrent commits without leaking uniqueness errors", async () => {
    const user = await createUser("concurrent-commit@example.com");
    const canonical = [transactions()[0]];
    const first = await stageImport({ vault: user.vault, canonical });
    const second = await stageImport({
      vault: user.vault,
      filename: "concurrent-identical.csv",
      canonical
    });

    const committed = await Promise.all([
      commitImportBatch(prisma, user.vault, first.id),
      commitImportBatch(prisma, user.vault, second.id)
    ]);

    expect(committed.reduce((sum, batch) => sum + batch.insertedCount, 0)).toBe(1);
    expect(committed.reduce((sum, batch) => sum + batch.duplicateCount, 0)).toBe(1);
    expect(await prisma.transaction.count({ where: { userId: user.id } })).toBe(1);
    expect(await prisma.instrument.count()).toBe(1);

    const sameBatch = await stageImport({
      vault: user.vault,
      filename: "same-batch-race.csv",
      canonical: [{ ...canonical[0], externalId: "same-batch-race" }]
    });
    const sameBatchResults = await Promise.allSettled([
      commitImportBatch(prisma, user.vault, sameBatch.id),
      commitImportBatch(prisma, user.vault, sameBatch.id)
    ]);
    expect(
      sameBatchResults.filter((result) => result.status === "fulfilled")
    ).toHaveLength(1);
    expect(
      sameBatchResults.find((result) => result.status === "rejected")
    ).toMatchObject({ status: "rejected", reason: { status: 409 } });
  });

  it("serializes concurrent economic conflicts and shared instrument creation", async () => {
    const user = await createUser("concurrent-conflict@example.com");
    const original = transactions()[0];
    const first = await stageImport({ vault: user.vault, canonical: [original] });
    const changed = await stageImport({
      vault: user.vault,
      filename: "concurrent-changed.csv",
      canonical: [{ ...original, amount: "-999" }]
    });

    const conflicting = await Promise.all([
      commitImportBatch(prisma, user.vault, first.id),
      commitImportBatch(prisma, user.vault, changed.id)
    ]);
    expect(conflicting.reduce((sum, batch) => sum + batch.insertedCount, 0)).toBe(1);
    expect(conflicting.reduce((sum, batch) => sum + batch.conflictCount, 0)).toBe(1);
    expect(await prisma.transaction.count({ where: { userId: user.id } })).toBe(1);

    const sharedIdentity = {
      name: "Shared concurrent instrument",
      symbol: "SHARED",
      isin: "GB00SHARED04",
      currency: "GBP"
    };
    const sharedA = await stageImport({
      vault: user.vault,
      filename: "shared-a.csv",
      canonical: [
        {
          ...original,
          externalId: "shared-a",
          instrument: sharedIdentity
        }
      ]
    });
    const sharedB = await stageImport({
      vault: user.vault,
      filename: "shared-b.csv",
      canonical: [
        {
          ...original,
          externalId: "shared-b",
          instrument: sharedIdentity
        }
      ]
    });

    const shared = await Promise.all([
      commitImportBatch(prisma, user.vault, sharedA.id),
      commitImportBatch(prisma, user.vault, sharedB.id)
    ]);
    expect(shared.every((batch) => batch.insertedCount === 1)).toBe(true);
    const sharedTransactions = (await ledgerOf(user)).filter((tx) => tx.externalId === "shared-a" || tx.externalId === "shared-b");
    expect(sharedTransactions).toHaveLength(2);
    expect(new Set(sharedTransactions.map((transaction) => transaction.instrumentId)).size).toBe(
      1
    );
    expect(
      await prisma.instrument.count({ where: { symbol: "SHARED" } })
    ).toBe(1);
  });

  it("rolls back only the selected batch and treats repeated rollback as idempotent", async () => {
    const user = await createUser("rollback@example.com");
    const preview = await stageImport({ vault: user.vault });
    await commitImportBatch(prisma, user.vault, preview.id);

    const rolledBack = await rollbackImportBatch(prisma, user.vault, preview.id);
    expect(rolledBack.status).toBe("ROLLED_BACK");
    expect(await prisma.transaction.count({ where: { userId: user.id } })).toBe(0);
    const retained = await prisma.importBatch.findUniqueOrThrow({
      where: { id: preview.id },
      include: { rows: { orderBy: { rowNumber: "asc" } } }
    });
    expect(await getRawPayloadWithContent(prisma, user.vault, retained.rawPayloadId)).toMatchObject({ content: fixture });
    expect(retained.rows).toHaveLength(3);
    expect(retained.rows.every((row) => row.transactionId === null)).toBe(true);

    const repeated = await rollbackImportBatch(prisma, user.vault, preview.id);
    expect(repeated.status).toBe("ROLLED_BACK");
    expect(repeated.rolledBackAt).toEqual(rolledBack.rolledBackAt);
    expect(await prisma.transaction.count({ where: { userId: user.id } })).toBe(0);
  });

  it("does not delete transactions confirmed by another committed batch", async () => {
    const user = await createUser("rollback-observation@example.com");
    const original = await stageImport({ vault: user.vault });
    await commitImportBatch(prisma, user.vault, original.id);
    const duplicate = await stageImport({
      vault: user.vault,
      filename: "committed-duplicate.csv"
    });
    await commitImportBatch(prisma, user.vault, duplicate.id);

    await expect(
      rollbackImportBatch(prisma, user.vault, original.id)
    ).rejects.toMatchObject({ status: 409 });
    expect(await prisma.transaction.count({ where: { userId: user.id } })).toBe(3);
    await expect(
      prisma.importBatch.findUniqueOrThrow({ where: { id: original.id } })
    ).resolves.toMatchObject({ status: "COMMITTED", rolledBackAt: null });

    await rollbackImportBatch(prisma, user.vault, duplicate.id);
    const rolledBack = await rollbackImportBatch(prisma, user.vault, original.id);
    expect(rolledBack.status).toBe("ROLLED_BACK");
    expect(await prisma.transaction.count({ where: { userId: user.id } })).toBe(0);
  });

  it("keeps dedupe, batch operations, accounts, and transactions isolated by user", async () => {
    const firstUser = await createUser("first-user@example.com");
    const secondUser = await createUser("second-user@example.com");
    const firstPreview = await stageImport({ vault: firstUser.vault });
    await commitImportBatch(prisma, firstUser.vault, firstPreview.id);

    await expect(
      commitImportBatch(prisma, secondUser.vault, firstPreview.id)
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      rollbackImportBatch(prisma, secondUser.vault, firstPreview.id)
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      classifyCanonicalTransaction(prisma, secondUser.vault, transactions()[0])
    ).resolves.toMatchObject({ disposition: "NEW" });

    const secondPreview = await stageImport({ vault: secondUser.vault });
    expect(secondPreview.rows.every((row) => row.disposition === "NEW")).toBe(true);
    await commitImportBatch(prisma, secondUser.vault, secondPreview.id);

    expect(await prisma.account.count({ where: { userId: firstUser.id } })).toBe(1);
    expect(await prisma.account.count({ where: { userId: secondUser.id } })).toBe(1);
    expect(await prisma.transaction.count({ where: { userId: firstUser.id } })).toBe(3);
    expect(await prisma.transaction.count({ where: { userId: secondUser.id } })).toBe(3);
    expect(await prisma.rawPayload.count({ where: { userId: firstUser.id } })).toBe(1);
    expect(await prisma.rawPayload.count({ where: { userId: secondUser.id } })).toBe(1);
  });

  it("allows an occurrence to be claimed by exactly one batch", async () => {
    const user = await createUser("claim@example.com");
    const canonical = transactions();
    const raw = await storeRawPayload({
      prisma,
      vault: user.vault,
      kind: RawPayloadKind.CSV_TEXT,
      provider: "trading212",
      sourceRef: "claim.csv",
      content: fixture
    });
    const previewParams = {
      prisma,
      vault: user.vault,
      filename: "claim.csv",
      rawPayloadId: raw.id,
      provider: "trading212",
      source: TransactionSource.CSV,
      transactions: canonical
    };

    await createImportPreview(previewParams);
    await expect(createImportPreview(previewParams)).rejects.toMatchObject({ status: 409 });
    expect(await prisma.importBatch.count({ where: { rawPayloadId: raw.id } })).toBe(1);

    const concurrentRaw = await storeRawPayload({
      prisma,
      vault: user.vault,
      kind: RawPayloadKind.CSV_TEXT,
      provider: "trading212",
      sourceRef: "concurrent.csv",
      content: fixture
    });
    const concurrentParams = {
      ...previewParams,
      filename: "concurrent.csv",
      rawPayloadId: concurrentRaw.id
    };
    const results = await Promise.allSettled([
      createImportPreview(concurrentParams),
      createImportPreview(concurrentParams)
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected).toMatchObject({ status: "rejected", reason: { status: 409 } });
    expect(await prisma.importBatch.count({ where: { rawPayloadId: concurrentRaw.id } })).toBe(1);
  });

  it("rejects payload ownership and import-context mismatches without creating a batch", async () => {
    const owner = await createUser("raw-owner@example.com");
    const other = await createUser("raw-other@example.com");
    const raw = await storeRawPayload({
      prisma,
      vault: owner.vault,
      kind: RawPayloadKind.CSV_TEXT,
      provider: "trading212",
      sourceRef: "owned.csv",
      content: fixture
    });
    const base = {
      prisma,
      vault: other.vault,
      filename: "owned.csv",
      rawPayloadId: raw.id,
      provider: "trading212",
      source: TransactionSource.CSV,
      transactions: transactions()
    };

    await expect(createImportPreview(base)).rejects.toMatchObject({ status: 404 });

    const wrongKind = await storeRawPayload({
      prisma,
      vault: other.vault,
      kind: RawPayloadKind.MANUAL_JSON,
      provider: "trading212",
      sourceRef: "wrong-kind.csv",
      content: fixture
    });
    await expect(
      createImportPreview({ ...base, rawPayloadId: wrongKind.id, filename: "wrong-kind.csv" })
    ).rejects.toMatchObject({ status: 400 });

    const wrongProvider = await storeRawPayload({
      prisma,
      vault: other.vault,
      kind: RawPayloadKind.CSV_TEXT,
      provider: "other-provider",
      sourceRef: "wrong-provider.csv",
      content: fixture
    });
    await expect(
      createImportPreview({
        ...base,
        rawPayloadId: wrongProvider.id,
        filename: "wrong-provider.csv"
      })
    ).rejects.toMatchObject({ status: 400 });

    const wrongFilename = await storeRawPayload({
      prisma,
      vault: other.vault,
      kind: RawPayloadKind.CSV_TEXT,
      provider: "trading212",
      sourceRef: "actual.csv",
      content: fixture
    });
    await expect(
      createImportPreview({ ...base, rawPayloadId: wrongFilename.id, filename: "claimed.csv" })
    ).rejects.toMatchObject({ status: 400 });

    const wrongTransactionSource = await storeRawPayload({
      prisma,
      vault: other.vault,
      kind: RawPayloadKind.CSV_TEXT,
      provider: "trading212",
      sourceRef: "wrong-source.csv",
      content: fixture
    });
    await expect(
      createImportPreview({
        ...base,
        rawPayloadId: wrongTransactionSource.id,
        filename: "wrong-source.csv",
        transactions: transactions().map((transaction) => ({
          ...transaction,
          source: TransactionSource.MANUAL
        }))
      })
    ).rejects.toMatchObject({ status: 400 });

    // An API payload cannot back a file import, whatever its provider.
    const apiRaw = await storeRawPayload({
      prisma,
      vault: other.vault,
      kind: RawPayloadKind.API_JSON,
      provider: "trading212",
      sourceRef: "api.json",
      content: "{}"
    });
    await expect(
      createImportPreview({ ...base, rawPayloadId: apiRaw.id, filename: "api.json" })
    ).rejects.toMatchObject({ status: 400 });

    expect(await prisma.importBatch.count()).toBe(0);
    expect(await prisma.importRow.count()).toBe(0);
  });
});
