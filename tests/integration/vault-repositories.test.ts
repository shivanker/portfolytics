/**
 * Property-style round trips through each vault repository against Postgres: random values
 * (deterministic seeds) are written and read back, and must come back exactly. Decimals with
 * many places, large and tiny magnitudes, negatives, and zero; dates to the millisecond; null
 * versus absent; nested metadata. Also checks that a transaction's stored numbers are what a
 * `numeric(36,12)` column stored (Postgres does the reference rounding), and that an import can
 * be replayed from its stored raw payload. All values are synthetic.
 */
import { AccountType, ImportRowDisposition, PrismaClient, RawPayloadKind, ReconciliationItemKind, ReconciliationStatus, TransactionSource, TransactionType } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import { Decimal } from "@/lib/decimal";
import { parseTransactionsCsv } from "@/lib/import/csv";
import { commitImportBatch, createImportPreview } from "@/lib/ledger/ingestion";
import type { VaultContext } from "@/lib/vault/context";
import { getAccount, upsertImportedAccount } from "@/lib/vault/repos/accounts";
import { createImportBatch, getImportBatchWithRows, updateImportRow, type NewImportRow } from "@/lib/vault/repos/import-batches";
import type { JsonValue } from "@/lib/vault/repos/json";
import { getSnapshotSet, insertSnapshotSet } from "@/lib/vault/repos/broker-evidence";
import { createReconciliationRun, listReconciliationRuns } from "@/lib/vault/repos/reconciliation-runs";
import { deleteClassification, getClassification, listClassifications, saveClassification } from "@/lib/vault/repos/classifications";
import { deleteListingChoice, FIRST_REVISION_MAX, getListingChoice, ListingChoiceConflict, listingChoiceAggregates, listListingChoices, saveListingChoice } from "@/lib/vault/repos/listing-choices";
import { createRawPayload, failRawPayload, getRawPayload, getRawPayloadWithContent } from "@/lib/vault/repos/raw-payloads";
import { getTransaction, insertTransactions, listLedger, type NewTransaction } from "@/lib/vault/repos/transactions";
import { storedNumeric } from "@/lib/vault/rows";
import { deleteTransferDecisions, deleteTransferDecisionsOfAccount, insertTransferDismissals, insertTransferLinks, listTransferDecisions } from "@/lib/vault/repos/transfer-decisions";
import { fingerprintIndex } from "@/lib/vault/indexes";
import { claimBuildLease, readSnapshotBlobs, readSnapshotState, storeBuild } from "@/lib/valuation/snapshot-store";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
if (!isTestDatabase(new URL(testDatabaseUrl).pathname.replace(/^\//, ""))) throw new Error("Refusing to run against a non-test database");

const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });
const EMAIL = "vault-round-trip@example.test";
let vault: VaultContext;

/** mulberry32: a failing case can be replayed from its seed. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Random = ReturnType<typeof rng>;
const int = (r: Random, n: number) => Math.floor(r() * n);
const pick = <T,>(r: Random, list: readonly T[]): T => list[int(r, list.length)];
const digits = (r: Random, n: number) => Array.from({ length: n }, () => String(int(r, 10))).join("");

/** A decimal that `numeric(36,12)` holds exactly: up to 24 integer digits and 12 places, signed. */
function exactDecimal(r: Random): string {
  const shape = int(r, 6);
  if (shape === 0) return "0";
  if (shape === 1) return `${r() < 0.5 ? "-" : ""}0.${"0".repeat(11)}1`;
  if (shape === 2) return `${r() < 0.5 ? "-" : ""}${"9".repeat(24)}.${"9".repeat(12)}`;
  const integer = digits(r, 1 + int(r, 24)).replace(/^0+(?=\d)/, "");
  const fraction = digits(r, int(r, 13));
  return `${r() < 0.4 ? "-" : ""}${integer}${fraction ? `.${fraction}` : ""}`;
}

/** Any decimal, including more places than the column kept. */
function wideDecimal(r: Random): string {
  const integer = digits(r, 1 + int(r, 20)).replace(/^0+(?=\d)/, "");
  return `${r() < 0.5 ? "-" : ""}${integer}.${digits(r, 13 + int(r, 10))}`;
}

const text = (r: Random) => pick(r, ["", "plain", "ünïcödé £€ 漢字", "quote \" and \\ backslash", "$dollar-key", "line\nbreak", "emoji 🙂"]) + digits(r, 3);
const nullable = <T,>(r: Random, value: () => T): T | null => (r() < 0.3 ? null : value());
const instant = (r: Random) => new Date(Date.UTC(2000 + int(r, 30), int(r, 12), 1 + int(r, 28), int(r, 24), int(r, 60), int(r, 60), int(r, 1000)));

function json(r: Random, depth = 0): JsonValue {
  const kind = depth > 2 ? int(r, 4) : int(r, 6);
  if (kind === 0) return text(r);
  if (kind === 1) return pick(r, [0, 1, -1, 1.5, 123456789, -0.000123, 1e21]);
  if (kind === 2) return r() < 0.5;
  if (kind === 3) return null;
  if (kind === 4) return Array.from({ length: int(r, 4) }, () => json(r, depth + 1));
  return Object.fromEntries(Array.from({ length: int(r, 4) }, () => [pick(r, ["a", "$b", "$$c", "__proto__x", "nested key", "ü"]) + digits(r, 2), json(r, depth + 1)]));
}

/** A new choice's revision: a whole number from 1 to `FIRST_REVISION_MAX` (random, `firstRevision`). */
function expectFirstRevision(revision: number) {
  expect(Number.isInteger(revision) && revision >= 1 && revision <= FIRST_REVISION_MAX).toBe(true);
}

function sameDecimal(actual: Decimal | null, expected: string | null) {
  if (expected === null) return expect(actual).toBeNull();
  expect(actual).toBeInstanceOf(Decimal);
  expect(actual!.eq(expected)).toBe(true);
  expect(actual!.toString()).toBe(new Decimal(expected).toString());
  if (actual!.isZero()) expect(actual!.isNegative()).toBe(false);
}

let accountId: string;
let rawPayloadId: string;

beforeAll(async () => {
  await prisma.user.deleteMany({ where: { email: EMAIL } });
  vault = (await createVaultUser(prisma, { email: EMAIL })).vault;
  const account = await prisma.$transaction((tx) => upsertImportedAccount(tx, vault, { institutionSlug: "round-trip", durableKey: "round-trip:main", name: "Main" }));
  accountId = account.id;
  rawPayloadId = (await createRawPayload(prisma, vault, { kind: RawPayloadKind.CSV_TEXT, provider: "round-trip", content: "x" })).id;
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: EMAIL } });
  await prisma.institution.deleteMany({ where: { slug: { in: ["round-trip", "replay-broker"] } } });
  await prisma.instrument.deleteMany({ where: { isin: "XS0REPLAY004" } });
  await prisma.$disconnect();
});

describe("transactions round-trip exactly", () => {
  it.each([1, 2, 3])("random transactions (seed %i)", async (seed) => {
    const r = rng(seed);
    const instruments = await Promise.all([0, 1].map((i) => prisma.instrument.create({ data: { name: `Round trip ${seed}-${i}`, currency: "GBP" } })));
    const inputs = Array.from({ length: 60 }, (_, i) => {
      const quantity = nullable(r, () => exactDecimal(r));
      return {
        accountId,
        rawPayloadId,
        source: pick(r, [TransactionSource.CSV, TransactionSource.MANUAL]),
        type: pick(r, Object.values(TransactionType)),
        tradeDate: instant(r),
        settleDate: nullable(r, () => instant(r)),
        currency: pick(r, ["GBP", "USD", "GBX", "EUR"]),
        instrumentId: nullable(r, () => pick(r, instruments).id),
        quantity,
        price: nullable(r, () => exactDecimal(r)),
        amount: exactDecimal(r),
        fees: exactDecimal(r),
        taxes: exactDecimal(r),
        fxRate: nullable(r, () => exactDecimal(r)),
        externalId: nullable(r, () => text(r)),
        description: nullable(r, () => text(r)),
        metadata: r() < 0.3 ? null : (json(r) as Record<string, unknown>),
        dedupKey: `round-trip-${seed}-${i}`
      } satisfies NewTransaction;
    });
    const ids = await insertTransactions(prisma, vault, inputs);
    for (const [index, id] of ids.entries()) {
      const input = inputs[index];
      const stored = (await getTransaction(prisma, vault, id))!;
      expect(stored).toMatchObject({ accountId, rawPayloadId, source: input.source, type: input.type, currency: input.currency, instrumentId: input.instrumentId, externalId: input.externalId, description: input.description, dedupKey: input.dedupKey });
      expect(stored.tradeDate.getTime()).toBe(input.tradeDate.getTime());
      expect(stored.settleDate?.getTime() ?? null).toBe(input.settleDate?.getTime() ?? null);
      expect(stored.metadata).toEqual(input.metadata === null ? null : JSON.parse(JSON.stringify(input.metadata)));
      for (const field of ["quantity", "price", "fxRate", "amount", "fees", "taxes"] as const) sameDecimal(stored[field], input[field]);
    }
  });

  it("stores each number exactly as numeric(36,12) stored it (Postgres rounds the reference)", async () => {
    const r = rng(42);
    const values = [...Array.from({ length: 300 }, () => wideDecimal(r)), "0.0000000000005", "-0.0000000000005", "0.0000000000004999", "-0.0000000000001", "-0", "123.4560000000000"];
    const reference = await prisma.$queryRawUnsafe<Array<{ value: string }>>(
      `SELECT v::numeric(36,12)::text AS value FROM unnest($1::text[]) WITH ORDINALITY AS t(v, n) ORDER BY n`,
      values
    );
    for (const [index, value] of values.entries()) {
      expect(storedNumeric(value, "x").eq(reference[index].value), value).toBe(true);
    }
    const ids = await insertTransactions(
      prisma,
      vault,
      values.slice(0, 50).map((value, i) => ({ accountId, source: TransactionSource.MANUAL, type: TransactionType.ADJUSTMENT, tradeDate: new Date("2024-01-01T00:00:00Z"), currency: "GBP", quantity: value, amount: value, dedupKey: `numeric-${i}` }))
    );
    for (const [index, id] of ids.entries()) {
      const stored = (await getTransaction(prisma, vault, id))!;
      expect(stored.amount.eq(reference[index].value)).toBe(true);
      expect(stored.quantity!.eq(reference[index].value)).toBe(true);
    }
  });
});

describe("accounts round-trip exactly", () => {
  it("random accounts, and absent fields keep their stored values", async () => {
    const r = rng(7);
    for (let i = 0; i < 25; i += 1) {
      const input = {
        institutionSlug: "round-trip",
        durableKey: `round-trip:${text(r)}-${i}`,
        name: text(r),
        accountType: pick(r, Object.values(AccountType)),
        currency: r() < 0.3 ? undefined : pick(r, ["GBP", "USD"]),
        externalId: r() < 0.3 ? undefined : text(r),
        brokerAccountRef: r() < 0.3 ? undefined : text(r)
      };
      const created = await prisma.$transaction((tx) => upsertImportedAccount(tx, vault, input));
      expect(await getAccount(prisma, vault, created.id)).toEqual({ ...created });
      expect(created).toMatchObject({ name: input.name, accountType: input.accountType, currency: input.currency ?? null, externalId: input.externalId ?? null, brokerAccountRef: input.brokerAccountRef ?? null, durableKey: input.durableKey });
      const renamed = await prisma.$transaction((tx) => upsertImportedAccount(tx, vault, { institutionSlug: input.institutionSlug, durableKey: input.durableKey, name: `${input.name} renamed` }));
      expect(renamed).toMatchObject({ id: created.id, name: `${input.name} renamed`, accountType: created.accountType, currency: created.currency, externalId: created.externalId, brokerAccountRef: created.brokerAccountRef });
    }
  });
});

describe("raw payloads round-trip exactly", () => {
  it("random content and metadata, and a sealed failure reason", async () => {
    const r = rng(11);
    for (let i = 0; i < 20; i += 1) {
      const content = i === 0 ? "" : i === 1 ? "a".repeat(2_000_000) : Array.from({ length: int(r, 50) }, () => text(r)).join(",");
      const metadata = r() < 0.2 ? undefined : (json(r, 1) as Record<string, unknown>);
      const sourceRef = r() < 0.3 ? undefined : text(r);
      const stored = await createRawPayload(prisma, vault, { kind: pick(r, Object.values(RawPayloadKind)), provider: text(r), sourceRef, content, metadata });
      const read = (await getRawPayloadWithContent(prisma, vault, stored.id))!;
      expect(read).toEqual(stored);
      expect(read.content).toBe(content);
      expect(read.sourceRef).toBe(sourceRef ?? null);
      expect(read.metadata).toEqual(metadata === undefined ? null : JSON.parse(JSON.stringify(metadata)));
      expect(read.sizeBytes).toBe(Buffer.byteLength(content, "utf8"));
    }
    const failing = await createRawPayload(prisma, vault, { kind: RawPayloadKind.MANUAL_JSON, provider: "manual", content: "{" });
    expect(await failRawPayload(prisma, vault, failing.id, "Request body must be valid JSON ü")).toBe(true);
    expect(await getRawPayload(prisma, vault, failing.id)).toMatchObject({ replayStatus: "FAILED", errorMessage: "Request body must be valid JSON ü" });
    expect(await failRawPayload(prisma, vault, failing.id, "again")).toBe(false);
  });
});

describe("import batches and rows round-trip exactly", () => {
  it("random canonical rows, errors, and dedupe keys, through a commit-time update", async () => {
    const r = rng(13);
    const raw = await createRawPayload(prisma, vault, { kind: RawPayloadKind.CSV_TEXT, provider: "round-trip", content: "rows" });
    const rows: NewImportRow[] = Array.from({ length: 30 }, (_, i) => ({
      rowNumber: i + 1,
      disposition: pick(r, Object.values(ImportRowDisposition)),
      canonical: json(r),
      errors: r() < 0.5 ? null : [text(r), text(r)],
      dedupKey: r() < 0.2 ? null : `h:${digits(r, 16)}`,
      transactionId: null
    }));
    const filename = r() < 0.5 ? null : text(r);
    const created = await createImportBatch(prisma, vault, { rawPayloadId: raw.id, source: TransactionSource.CSV, filename, counts: { insertedCount: 1, duplicateCount: 2, conflictCount: 3, errorCount: 4 }, rows });
    const read = (await getImportBatchWithRows(prisma, vault, created.id))!;
    expect(read).toEqual(created);
    expect(read.filename).toBe(filename);
    expect(read.rows.map(({ rowNumber, disposition, canonical, errors, dedupKey, transactionId }) => ({ rowNumber, disposition, canonical, errors, dedupKey, transactionId }))).toEqual(rows);
    await updateImportRow(prisma, vault, read.rows[0], { disposition: ImportRowDisposition.CONFLICT, dedupKey: "e:changed", transactionId: null, errors: ["amount"] });
    expect((await getImportBatchWithRows(prisma, vault, created.id))!.rows[0]).toMatchObject({ disposition: "CONFLICT", dedupKey: "e:changed", errors: ["amount"], canonical: rows[0].canonical });
  });
});

describe("broker snapshot sets round-trip exactly", () => {
  it.each([21, 22])("random positions and cash balances, both domains' completeness, explicit empties (seed %i)", async (seed) => {
    const r = rng(seed);
    const instruments = await Promise.all([0, 1, 2].map((i) => prisma.instrument.create({ data: { name: `Evidence round trip ${seed}-${i}`, currency: "GBP" } })));
    for (let i = 0; i < 15; i += 1) {
      const positionsComplete = r() < 0.7;
      const cashComplete = !positionsComplete || r() < 0.5;
      const positions = positionsComplete
        ? Array.from({ length: int(r, 4) }, (_, k) => ({
            instrumentId: instruments[k % instruments.length].id,
            quantity: exactDecimal(r),
            marketValue: nullable(r, () => exactDecimal(r)),
            currency: nullable(r, () => pick(r, ["GBP", "USD", "GBX"]))
          }))
        : [];
      const cashBalances = cashComplete ? Array.from({ length: int(r, 3) }, () => ({ currency: pick(r, ["GBP", "USD", "EUR"]), balance: exactDecimal(r) })) : [];
      const input = { accountId, rawPayloadId: null, source: pick(r, [TransactionSource.CSV, TransactionSource.MANUAL]), asOf: instant(r), positionsComplete, cashComplete, positions, cashBalances };
      const created = await insertSnapshotSet(prisma, vault, input);
      const read = (await getSnapshotSet(prisma, vault, created.id))!;
      expect(read).toEqual(created);
      expect(read).toMatchObject({ accountId, rawPayloadId: null, source: input.source, positionsComplete, cashComplete });
      expect(read.asOf.getTime()).toBe(input.asOf.getTime());
      expect(read.positions.map((p) => [p.instrumentId, p.currency])).toEqual(positions.map((p) => [p.instrumentId, p.currency]));
      for (const [k, position] of read.positions.entries()) {
        sameDecimal(position.quantity, positions[k].quantity);
        sameDecimal(position.marketValue, positions[k].marketValue);
      }
      expect(read.cashBalances.map((c) => c.currency)).toEqual(cashBalances.map((c) => c.currency));
      for (const [k, cash] of read.cashBalances.entries()) sameDecimal(cash.balance, cashBalances[k].balance);
    }
  });
});

describe("reconciliation runs round-trip exactly", () => {
  it("random items with and without evidence, every nullable field", async () => {
    const r = rng(31);
    const instrument = await prisma.instrument.create({ data: { name: "Reconciliation round trip", currency: "GBP" } });
    for (let i = 0; i < 5; i += 1) {
      const items = Array.from({ length: int(r, 12) }, () => ({
        accountId,
        brokerSnapshotSetId: nullable(r, () => `set-${digits(r, 6)}`),
        instrumentId: nullable(r, () => instrument.id),
        kind: pick(r, Object.values(ReconciliationItemKind)),
        currency: nullable(r, () => pick(r, ["GBP", "USD"])),
        ledgerQuantity: nullable(r, () => exactDecimal(r)),
        brokerQuantity: nullable(r, () => exactDecimal(r)),
        ledgerAmount: nullable(r, () => exactDecimal(r)),
        brokerAmount: nullable(r, () => exactDecimal(r)),
        deltaQuantity: nullable(r, () => exactDecimal(r)),
        deltaAmount: nullable(r, () => exactDecimal(r)),
        status: pick(r, Object.values(ReconciliationStatus))
      }));
      const status = pick(r, Object.values(ReconciliationStatus));
      const tolerance = { quantity: "0.000001", cash: "0.01", note: text(r) };
      const created = await createReconciliationRun(prisma, vault, { status, tolerance, items });
      const read = (await listReconciliationRuns(prisma, vault)).find((run) => run.id === created.id)!;
      expect(read).toEqual(created);
      expect(read).toMatchObject({ status, tolerance });
      expect(read.items.map(({ accountId: a, brokerSnapshotSetId, instrumentId, kind, currency, status: st }) => ({ accountId: a, brokerSnapshotSetId, instrumentId, kind, currency, status: st }))).toEqual(
        items.map(({ accountId: a, brokerSnapshotSetId, instrumentId, kind, currency, status: st }) => ({ accountId: a, brokerSnapshotSetId, instrumentId, kind, currency, status: st }))
      );
      for (const [k, item] of read.items.entries()) {
        for (const field of ["ledgerQuantity", "brokerQuantity", "ledgerAmount", "brokerAmount", "deltaQuantity", "deltaAmount"] as const) sameDecimal(item[field], items[k][field]);
      }
    }
  });
});

describe("classification overrides round-trip exactly", () => {
  it("random fields, replaced and deleted by instrument", async () => {
    const r = rng(41);
    const instruments = await Promise.all([0, 1, 2, 3].map((i) => prisma.instrument.create({ data: { name: `Classification round trip ${i}`, currency: "GBP" } })));
    const expected = new Map<string, Record<string, string | null>>();
    for (let i = 0; i < 20; i += 1) {
      const instrumentId = pick(r, instruments).id;
      const fields = { assetClass: nullable(r, () => text(r)), vehicle: nullable(r, () => text(r)), sector: nullable(r, () => text(r)), region: nullable(r, () => text(r)), country: nullable(r, () => pick(r, ["GB", "US", "IE"])) };
      const saved = await saveClassification(prisma, vault, instrumentId, fields);
      expect(saved).toMatchObject({ instrumentId, ...fields });
      expect(await getClassification(prisma, vault, instrumentId)).toEqual(saved);
      expected.set(instrumentId, fields);
    }
    const all = await listClassifications(prisma, vault);
    expect(new Map(all.map(({ instrumentId, assetClass, vehicle, sector, region, country }) => [instrumentId, { assetClass, vehicle, sector, region, country }]))).toEqual(expected);
    expect(all).toHaveLength(expected.size);
    const [first] = expected.keys();
    expect((await listClassifications(prisma, vault, [first])).map((c) => c.instrumentId)).toEqual([first]);
    expect(await deleteClassification(prisma, vault, first)).toBe(true);
    expect(await getClassification(prisma, vault, first)).toBeNull();
    expect(await deleteClassification(prisma, vault, first)).toBe(false);
  });
});

describe("listing choices round-trip exactly", () => {
  it("random choices, replaced by revision and deleted by instrument", async () => {
    const r = rng(47);
    const instruments = await Promise.all([0, 1, 2, 3].map((i) => prisma.instrument.create({ data: { name: `Listing choice round trip ${i}`, currency: "GBP" } })));
    const expected = new Map<string, Awaited<ReturnType<typeof saveListingChoice>>>();
    for (let i = 0; i < 20; i += 1) {
      const instrumentId = pick(r, instruments).id;
      const listing = r() < 0.7;
      const choice = listing ? { kind: "LISTING" as const, provider: "yahoo" as const, symbol: pick(r, ["ABC.L", "XYZ", "BRK B", "RR.", "VWRP.L"]) } : { kind: "NO_MARKET_DATA" as const };
      const before = expected.get(instrumentId) ?? null;
      const saved = await saveListingChoice(prisma, vault, {
        instrumentId,
        choice,
        origin: listing ? pick(r, ["CONFIRMED", "CANDIDATE", "LOOKUP", "SUGGESTION"] as const) : null,
        checkAtChoice: listing ? pick(r, ["PASSED", "FAILED", "NOT_CHECKED"] as const) : null,
        chosenAt: instant(r),
        expectedRevision: before?.revision ?? null
      });
      expect(saved).toMatchObject({ instrumentId, choice });
      if (before) {
        expect(saved.id).toBe(before.id);
        expect(saved.revision).toBe(before.revision + 1);
      } else {
        expectFirstRevision(saved.revision);
      }
      expect(await getListingChoice(prisma, vault, instrumentId)).toEqual(saved);
      expected.set(instrumentId, saved);
    }
    const all = await listListingChoices(prisma, vault);
    expect(new Map(all.map((choice) => [choice.instrumentId, choice]))).toEqual(expected);
    expect(all).toHaveLength(expected.size);
    const [first] = expected.keys();
    expect((await listListingChoices(prisma, vault, [first])).map((c) => c.instrumentId)).toEqual([first]);
    expect(await listListingChoices(prisma, vault, [])).toEqual([]);
    await deleteListingChoice(prisma, vault, first, expected.get(first)!.revision);
    expect(await getListingChoice(prisma, vault, first)).toBeNull();
    await expect(deleteListingChoice(prisma, vault, first, expected.get(first)!.revision)).rejects.toBeInstanceOf(ListingChoiceConflict);
  });

  it("refuses a stale revision and a second create, and the fingerprint aggregate follows every write", async () => {
    const instrument = await prisma.instrument.create({ data: { name: "Listing choice conflict", currency: "GBP" } });
    const input = { instrumentId: instrument.id, choice: { kind: "LISTING" as const, provider: "yahoo" as const, symbol: "ABC.L" }, origin: "CANDIDATE" as const, checkAtChoice: "PASSED" as const, chosenAt: new Date("2024-05-01T09:00:00.000Z") };
    const empty = await listingChoiceAggregates(prisma, { userId: vault.userId });
    const created = await saveListingChoice(prisma, vault, { ...input, expectedRevision: null });
    const afterCreate = await listingChoiceAggregates(prisma, { userId: vault.userId });
    expect(afterCreate).not.toBe(empty);
    await expect(saveListingChoice(prisma, vault, { ...input, expectedRevision: null })).rejects.toBeInstanceOf(ListingChoiceConflict);
    await expect(saveListingChoice(prisma, vault, { ...input, expectedRevision: created.revision + 1 })).rejects.toBeInstanceOf(ListingChoiceConflict);
    // A refused save inside a transaction leaves the transaction usable (no failed statement).
    await prisma.$transaction(async (tx) => {
      await expect(saveListingChoice(tx, vault, { ...input, expectedRevision: null })).rejects.toBeInstanceOf(ListingChoiceConflict);
      expect((await getListingChoice(tx, vault, instrument.id))?.revision).toBe(created.revision);
    });
    const changed = await saveListingChoice(prisma, vault, { ...input, choice: { kind: "NO_MARKET_DATA" }, origin: null, checkAtChoice: null, expectedRevision: created.revision });
    expect(changed).toMatchObject({ id: created.id, revision: created.revision + 1, choice: { kind: "NO_MARKET_DATA" }, origin: null, checkAtChoice: null });
    const afterChange = await listingChoiceAggregates(prisma, { userId: vault.userId });
    expect(afterChange).not.toBe(afterCreate);
    await expect(saveListingChoice(prisma, vault, { ...input, expectedRevision: created.revision })).rejects.toBeInstanceOf(ListingChoiceConflict);
    await expect(deleteListingChoice(prisma, vault, instrument.id, created.revision)).rejects.toBeInstanceOf(ListingChoiceConflict);
    await deleteListingChoice(prisma, vault, instrument.id, changed.revision);
    const afterDelete = await listingChoiceAggregates(prisma, { userId: vault.userId });
    expect(afterDelete).not.toBe(afterChange);
    // Created again: a new row and a new revision, so the fingerprint moves once more.
    await saveListingChoice(prisma, vault, { ...input, expectedRevision: null });
    expect(await listingChoiceAggregates(prisma, { userId: vault.userId })).not.toBe(afterDelete);
  });

  it("a revision read before a choice was cleared and created again does not match the new choice", async () => {
    const instrument = await prisma.instrument.create({ data: { name: "Listing choice generations", currency: "GBP" } });
    const input = { instrumentId: instrument.id, choice: { kind: "LISTING" as const, provider: "yahoo" as const, symbol: "ABC.L" }, origin: "LOOKUP" as const, checkAtChoice: "PASSED" as const, chosenAt: new Date("2024-05-02T09:00:00.000Z") };
    // Window A reads the first choice.
    const readByA = await saveListingChoice(prisma, vault, { ...input, expectedRevision: null });
    expectFirstRevision(readByA.revision);
    // Window B clears it and makes a different choice.
    await deleteListingChoice(prisma, vault, instrument.id, readByA.revision);
    const replacement = await saveListingChoice(prisma, vault, { ...input, choice: { kind: "NO_MARKET_DATA" }, origin: null, checkAtChoice: null, expectedRevision: null });
    expectFirstRevision(replacement.revision);
    expect(replacement.id).not.toBe(readByA.id);
    expect(replacement.revision).not.toBe(readByA.revision);
    // Window A's stale save and stale clear are both refused, and the replacement stays as B left it.
    await expect(saveListingChoice(prisma, vault, { ...input, choice: { kind: "LISTING", provider: "yahoo", symbol: "XYZ" }, expectedRevision: readByA.revision })).rejects.toBeInstanceOf(ListingChoiceConflict);
    await expect(deleteListingChoice(prisma, vault, instrument.id, readByA.revision)).rejects.toBeInstanceOf(ListingChoiceConflict);
    expect(await getListingChoice(prisma, vault, instrument.id)).toEqual(replacement);
  });
});

describe("transfer decisions round-trip exactly", () => {
  it("random ends of links and dismissals, listed in order, by kind, and deleted", async () => {
    const r = rng(53);
    let ends = 0;
    const end = (sign: 1 | -1) => {
      const amount = exactDecimal(r).replace(/^-/, "");
      ends += 1;
      return { accountId: `${text(r)}#${ends}`, dedupKey: `${text(r)}:${digits(r, 6)}`, tradeDate: instant(r), currency: pick(r, ["GBP", "USD", "EUR", "GBX"]), amount: new Decimal(sign < 0 && amount !== "0" ? `-${amount}` : amount) };
    };
    const links = Array.from({ length: 8 }, () => ({ out: end(-1), in: end(1) }));
    const dismissals = Array.from({ length: 5 }, () => ({ out: end(-1), in: end(1) }));
    const linkIds = await insertTransferLinks(prisma, vault, links);
    const dismissalIds = await insertTransferDismissals(prisma, vault, dismissals);
    expect(linkIds).toHaveLength(8);
    expect(dismissalIds).toHaveLength(5);
    const listed = await listTransferDecisions(prisma, vault);
    expect(listed.map((d) => d.id)).toEqual([...linkIds, ...dismissalIds]);
    const expected = [...links.map((p) => ["LINK", p] as const), ...dismissals.map((p) => ["DISMISSAL", p] as const)];
    listed.forEach((decision, i) => {
      const [kind, pair] = expected[i];
      expect(decision.kind).toBe(kind);
      for (const side of ["out", "in"] as const) {
        expect({ ...decision[side], amount: decision[side].amount.toString() }).toEqual({ ...pair[side], amount: pair[side].amount.toString() });
        sameDecimal(decision[side].amount, pair[side].amount.toString());
      }
    });
    expect((await listTransferDecisions(prisma, vault, "DISMISSAL")).map((d) => d.id)).toEqual(dismissalIds);
    expect(await deleteTransferDecisions(prisma, vault, "DISMISSAL", linkIds)).toBe(0);
    expect(await deleteTransferDecisions(prisma, vault, "LINK", [linkIds[0], linkIds[0]])).toBe(1);
    expect(await deleteTransferDecisionsOfAccount(prisma, vault, links[1].in.accountId)).toBe(1);
    expect((await listTransferDecisions(prisma, vault, "LINK")).map((d) => d.id)).toEqual(linkIds.slice(2));
    await deleteTransferDecisions(prisma, vault, "LINK", linkIds);
    await deleteTransferDecisions(prisma, vault, "DISMISSAL", dismissalIds);
  });
});

describe("valuation snapshots round-trip exactly", () => {
  it("random blob bytes and date ranges come back byte for byte, bound to their build", async () => {
    const r = rng(51);
    for (let i = 0; i < 5; i += 1) {
      const buildId = `round-trip-build-${i}`;
      const blob = (n: number) => Buffer.from(Array.from({ length: n }, () => int(r, 256)));
      const write = {
        buildId,
        engineVersion: 1 + int(r, 5),
        inputsHash: fingerprintIndex(vault, digits(r, 64)),
        baseCurrency: pick(r, ["GBP", "USD"]),
        timeZone: pick(r, ["Europe/London", "America/New_York", "Asia/Kolkata"]),
        fromDate: r() < 0.3 ? null : new Date(Date.UTC(2000 + int(r, 20), int(r, 12), 1 + int(r, 28))),
        toDate: new Date(Date.UTC(2025, int(r, 12), 1 + int(r, 28))),
        latestPriceDate: r() < 0.3 ? null : new Date(Date.UTC(2024, int(r, 12), 1 + int(r, 28))),
        buildStartedAt: instant(r),
        builtAt: instant(r),
        durationMs: int(r, 10_000),
        computeMs: int(r, 10_000),
        blobs: { summary: blob(int(r, 500)), accountDays: blob(int(r, 5_000)), positionDays: blob(4 + int(r, 50_000)) }
      };
      expect(await claimBuildLease(prisma, vault.userId, buildId)).toBe(true);
      expect(await storeBuild(prisma, vault, write)).toBe(true);
      const { snapshot } = await readSnapshotState(prisma, vault);
      expect(snapshot).toMatchObject({ id: buildId, userId: vault.userId, engineVersion: write.engineVersion, inputsHash: write.inputsHash, baseCurrency: write.baseCurrency, timeZone: write.timeZone, durationMs: write.durationMs, computeMs: write.computeMs });
      expect(snapshot!.fromDate).toBe(write.fromDate ? write.fromDate.toISOString().slice(0, 10) : null);
      expect(snapshot!.toDate).toBe(write.toDate.toISOString().slice(0, 10));
      expect(snapshot!.latestPriceDate).toBe(write.latestPriceDate ? write.latestPriceDate.toISOString().slice(0, 10) : null);
      const blobs = (await readSnapshotBlobs(prisma, vault, buildId))!;
      for (const name of ["summary", "accountDays", "positionDays"] as const) expect(blobs[name].equals(write.blobs[name])).toBe(true);
      expect(await readSnapshotBlobs(prisma, vault, "another-build")).toBeNull();
    }
  });
});

describe("replay from the stored raw payload", () => {
  it("re-parsing the stored content stages every row as a duplicate of the ledger it built", async () => {
    const csv = [
      "Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),Total,Currency (Total),ID",
      "Deposit,2024-05-01T09:00:00Z,,,,,,GBP,1000.123456789012,GBP,rp-0",
      "Market buy,2024-05-02T10:00:00.123Z,XS0REPLAY004,RPLY,Replay plc,3.333333333333,123.456789,GBP,370.37036,GBP,rp-1"
    ].join("\n");
    const options = { institutionSlug: "replay-broker", accountName: "Replay ISA", accountType: AccountType.ISA, accountCurrency: "GBP", durableAccountKey: "replay-isa" };
    const raw = await createRawPayload(prisma, vault, { kind: RawPayloadKind.CSV_TEXT, provider: "replay-broker", sourceRef: "replay.csv", content: csv });
    const preview = await createImportPreview({ prisma, vault, filename: "replay.csv", rawPayloadId: raw.id, provider: "replay-broker", source: TransactionSource.CSV, transactions: parseTransactionsCsv(csv, options) });
    const committed = await commitImportBatch(prisma, vault, preview.id);
    expect(committed.insertedCount).toBe(2);
    const before = (await listLedger(prisma, vault)).length;

    const stored = (await getRawPayloadWithContent(prisma, vault, committed.rawPayloadId))!;
    expect(stored.content).toBe(csv);
    const again = await createRawPayload(prisma, vault, { kind: stored.kind, provider: stored.provider, sourceRef: "replay-again.csv", content: stored.content });
    const replay = await createImportPreview({ prisma, vault, filename: "replay-again.csv", rawPayloadId: again.id, provider: stored.provider, source: TransactionSource.CSV, transactions: parseTransactionsCsv(stored.content, options) });
    expect(replay.rows.map((row) => row.disposition)).toEqual(["DUPLICATE", "DUPLICATE"]);
    expect((await commitImportBatch(prisma, vault, replay.id)).insertedCount).toBe(0);
    expect((await listLedger(prisma, vault)).length).toBe(before);
  });
});
