import { ImportBatchStatus, PrismaClient, RawPayloadKind, TransactionSource, type MarketLinkStatus, type TransactionType } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import type { LocalDate } from "@/lib/analytics/types";
import { toDbDate } from "@/lib/analytics/dates";
import { getLedgerHoldings } from "@/lib/ledger/holdings";
import { rollbackImportBatch } from "@/lib/ledger/ingestion";
import { storeBrokerSnapshots } from "@/lib/ledger/snapshots";
import { storeRawPayload } from "@/lib/raw-payloads";
import { checkClosingAgainstLedger, checkDailyIdentity } from "@/lib/valuation/checks";
import { computeValuation } from "@/lib/valuation/engine";
import { computeValuationInputsHash } from "@/lib/valuation/fingerprint";
import { loadValuationInputs } from "@/lib/valuation/inputs";
import { getValuationState, rebuildValuation } from "@/lib/valuation/persist";
import { loadBaseCurrencySeries } from "@/lib/valuation/reference-series";
import { decodeAllRows } from "@/lib/valuation/snapshot";
import { listLedger } from "@/lib/vault/repos/transactions";
import { readSnapshotBlobs, readSnapshotState } from "@/lib/valuation/snapshot-store";
import { VALUATION_ENGINE_VERSION } from "@/lib/valuation/version";
import { rebuildAfterLedgerChange } from "@/lib/valuation/jobs";
import { env } from "@/lib/env";
import { resetReferenceData } from "./helpers/reference-data";
import type { VaultContext } from "@/lib/vault/context";
import { seedAccount, seedCommittedBatch, seedTransaction } from "./helpers/ledger-seed";
import { createVaultUser } from "./helpers/vault-user";
import { deleteAccountIfEmpty } from "@/lib/vault/repos/accounts";
import { deleteListingChoice, listListingChoices, saveListingChoice, type ListingChoiceValue } from "@/lib/vault/repos/listing-choices";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) {
  throw new Error("TEST_DATABASE_URL must point to a dedicated integration-test database");
}
const databaseName = new URL(testDatabaseUrl).pathname.replace(/^\//, "");
if (!isTestDatabase(databaseName)) {
  throw new Error(`Refusing to run integration tests against database '${databaseName}'`);
}

const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

/** Valuation day 2024-01-10 in Europe/London. */
const NOW = new Date("2024-01-10T12:00:00.000Z");
const LISTING = "test-wp2-mkt-XYZ";

async function resetDatabase() {
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
  await prisma.institution.deleteMany();
  // Global market data through the shared helper: clears listings, prices, links and FX
  // (benchmarks first, since Benchmark restricts deletes) and re-seeds the benchmark listings.
  await resetReferenceData(prisma);
}

beforeAll(async () => {
  await prisma.$connect();
  const [database] = await prisma.$queryRaw<Array<{ name: string }>>`SELECT current_database() AS name`;
  if (!isTestDatabase(database?.name)) {
    throw new Error(`Refusing to run integration tests against database '${database?.name}'`);
  }
});

beforeEach(resetDatabase);

afterAll(async () => {
  await resetDatabase();
  await prisma.$disconnect();
});

let dedup = 0;

async function createUser(email: string) {
  const { user, vault } = await createVaultUser(prisma, { email });
  return Object.assign(user, { vault });
}

async function createT212Account(vault: VaultContext, key = "t212") {
  const institution = await prisma.institution.upsert({
    where: { slug: "trading212" },
    create: { slug: "trading212", name: "Trading 212" },
    update: {}
  });
  return seedAccount(prisma, vault, { institutionSlug: institution.slug, name: "Trading 212 ISA", currency: "GBP", accountType: "ISA", durableKey: key });
}

async function createInstrument(symbol: string, currency = "USD") {
  return prisma.instrument.create({ data: { name: `${symbol} Corp`, symbol, currency } });
}

async function addTransaction(params: {
  vault: VaultContext;
  accountId: string;
  instrumentId?: string | null;
  type: TransactionType;
  date?: LocalDate;
  at?: string;
  currency?: string;
  quantity?: string | null;
  price?: string | null;
  priceCurrency?: string | null;
  amount: string;
  fxRate?: string | null;
  importBatchId?: string;
}) {
  dedup += 1;
  return seedTransaction(prisma, params.vault, {
      accountId: params.accountId,
      instrumentId: params.instrumentId ?? null,
      importBatchId: params.importBatchId,
      source: TransactionSource.MANUAL,
      type: params.type,
      tradeDate: new Date(params.at ?? `${params.date}T12:00:00.000Z`),
      currency: params.currency ?? "GBP",
      quantity: params.quantity ?? null,
      price: params.price ?? null,
      priceCurrency: params.priceCurrency ?? null,
      amount: params.amount,
      fxRate: params.fxRate ?? null,
      dedupKey: `wp2-${dedup}`
  });
}

async function createListing(id: string, symbol: string, quoteCurrency: string | null, closes: Record<LocalDate, string>) {
  await prisma.marketSymbol.create({ data: { id, provider: "yahoo", symbol, quoteCurrency } });
  const fetchedAt = new Date();
  await prisma.marketPrice.createMany({
    data: Object.entries(closes).map(([date, close]) => ({ marketSymbolId: id, date: toDbDate(date), close, fetchedAt }))
  });
}

async function linkInstrument(instrumentId: string, marketSymbolId: string | null, status: MarketLinkStatus = "RESOLVED") {
  await prisma.instrumentMarketLink.create({
    data: { instrumentId, marketSymbolId, status, method: "manual", candidates: [], checkedAt: new Date() }
  });
}

async function addFx(byDate: Record<LocalDate, Record<string, string>>) {
  const fetchedAt = new Date();
  for (const [date, quotes] of Object.entries(byDate)) {
    await prisma.fxRate.createMany({
      data: Object.entries(quotes).map(([quote, rate]) => ({ source: "frankfurter-ecb", base: "EUR", quote, date: toDbDate(date), rate, fetchedAt }))
    });
  }
}

/** The TECH_PLAN 8.1 golden portfolio, written to the database. */
async function seedGolden(email = "golden@example.com") {
  const user = await createUser(email);
  const account = await createT212Account(user.vault);
  const xyz = await createInstrument("XYZ");
  await createListing(LISTING, "XYZ", "USD", {
    "2024-01-02": "100",
    "2024-01-03": "110",
    "2024-01-04": "56",
    "2024-01-05": "57",
    "2024-01-08": "60"
  });
  await prisma.marketSplit.create({ data: { marketSymbolId: LISTING, exDate: toDbDate("2024-01-04"), numerator: "2", denominator: "1" } });
  await linkInstrument(xyz.id, LISTING);
  await addFx({
    "2024-01-02": { GBP: "1", USD: "1.25" },
    "2024-01-03": { GBP: "1", USD: "1.10" },
    "2024-01-08": { GBP: "1", USD: "1.20" },
    "2024-01-09": { GBP: "1", USD: "1.20" }
  });
  const base = { vault: user.vault, accountId: account.id };
  await addTransaction({ ...base, type: "DEPOSIT", date: "2024-01-02", amount: "10000" });
  await addTransaction({ ...base, instrumentId: xyz.id, type: "BUY", date: "2024-01-02", currency: "USD", quantity: "10", price: "100", amount: "-1000", fxRate: "1.25" });
  await addTransaction({ ...base, instrumentId: xyz.id, type: "SPLIT", at: "2024-01-04T08:00:00.000Z", currency: "USD", quantity: "10", amount: "0" });
  await addTransaction({ ...base, instrumentId: xyz.id, type: "DIVIDEND", date: "2024-01-05", currency: "USD", amount: "2.20", fxRate: "1.10" });
  await addTransaction({ ...base, instrumentId: xyz.id, type: "SELL", date: "2024-01-08", currency: "USD", quantity: "-20", price: "60", amount: "1200", fxRate: "1.20" });
  return { user, account, xyz };
}

/** The id of the user's stored build (the run the routes report), or null. */
async function activeRunId(vault: VaultContext) {
  return (await readSnapshotState(prisma, vault)).snapshot?.id ?? null;
}

/** The decoded rows of one stored build, ordered by date; null when it is not the stored build. */
async function storedRows(vault: VaultContext, buildId: string | undefined) {
  const blobs = buildId ? await readSnapshotBlobs(prisma, vault, buildId) : null;
  if (!blobs) return null;
  const rows = decodeAllRows(blobs);
  const byDate = <T extends { date: string }>(list: T[]) => [...list].sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
  return { days: byDate(rows.portfolioDays), positions: byDate(rows.positionDays), issues: rows.summary.issues, summary: rows.summary };
}

describe.sequential("valuation against Postgres", () => {
  it("prices an unpriced holding from sealed broker evidence (market value over quantity, on the report's day)", async () => {
    const user = await createUser("evidence-price@example.com");
    const account = await createT212Account(user.vault);
    const fund = await createInstrument("FUNDX", "GBP");
    await linkInstrument(fund.id, null, "NO_MARKET_DATA");
    const base = { vault: user.vault, accountId: account.id };
    await addTransaction({ ...base, type: "DEPOSIT", date: "2024-01-02", amount: "1000" });
    await addTransaction({ ...base, instrumentId: fund.id, type: "BUY", date: "2024-01-02", quantity: "10", price: "50", amount: "-500" });
    const raw = await storeRawPayload({ prisma, vault: user.vault, kind: RawPayloadKind.MANUAL_JSON, provider: "manual", content: "{}" });
    await storeBrokerSnapshots({
      prisma,
      vault: user.vault,
      rawPayloadId: raw.id,
      provider: "manual",
      source: TransactionSource.MANUAL,
      accountId: account.id,
      asOf: new Date("2024-01-08T12:00:00.000Z"),
      positionsComplete: true,
      cashComplete: false,
      positions: [{ instrumentId: fund.id, quantity: "10", marketValue: "712.5", currency: "GBP" }],
      cashBalances: []
    });

    const result = await rebuildValuation(prisma, user.vault, { now: NOW });
    const rows = (await storedRows(user.vault, result.runId))!;
    const day = rows.positions.find((row) => row.date === "2024-01-08")!;
    expect(day.priceSource).toBe("BROKER_SNAPSHOT");
    expect(day.price?.toString()).toBe("71.25");
    expect(day.value.toString()).toBe("712.5");
  });

  // Review finding 4: a link someone else resolved is a market price for this user only when
  // this user's own priced trades agree with it.
  it("values a user from a shared link only when their own trades pass the cross-check", async () => {
    const shared = await createInstrument("SHRD", "GBP");
    await createListing("test-wp9-mkt-SHRD", "SHRD.L", "GBP", { "2024-01-02": "100", "2024-01-03": "101", "2024-01-04": "102", "2024-01-05": "103", "2024-01-08": "104", "2024-01-09": "105" });
    await linkInstrument(shared.id, "test-wp9-mkt-SHRD");
    const buyer = async (email: string, price: string | null, type: TransactionType = "BUY") => {
      const user = await createUser(email);
      const account = await createT212Account(user.vault);
      const base = { vault: user.vault, accountId: account.id };
      await addTransaction({ ...base, type: "DEPOSIT", date: "2024-01-02", amount: "5000" });
      await addTransaction({ ...base, instrumentId: shared.id, type, date: "2024-01-03", quantity: "10", price, amount: price ? `-${Number(price) * 10}` : "0" });
      const result = await rebuildValuation(prisma, user.vault, { now: NOW });
      return (await storedRows(user.vault, result.runId))!;
    };

    // The user whose trades agree (as the resolving user's did) is valued at market.
    const agrees = await buyer("shared-agrees@example.com", "101.4");
    expect(agrees.positions.find((row) => row.date === "2024-01-09")).toMatchObject({ priceSource: "MARKET" });
    expect(agrees.positions.find((row) => row.date === "2024-01-09")!.price?.toString()).toBe("105");
    expect(agrees.issues.filter((issue) => issue.kind === "PRICE_CHECK_FAILED")).toEqual([]);

    // A user whose own trades say the listing is another security: an estimate with an issue.
    const disagrees = await buyer("shared-disagrees@example.com", "252.5");
    const last = disagrees.positions.find((row) => row.date === "2024-01-09")!;
    expect(last.priceSource).not.toBe("MARKET");
    expect(last.price?.toString()).toBe("252.5");
    const issue = disagrees.issues.find((entry) => entry.kind === "PRICE_CHECK_FAILED")!;
    expect(issue).toMatchObject({ severity: "warn", instrumentId: shared.id, detail: expect.objectContaining({ reason: "USER_PRICE_CHECK_FAILED", linkStatus: "PRICE_CHECK_FAILED" }) });
    // The shared link itself is unchanged for everyone else.
    expect((await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: shared.id } })).status).toBe("RESOLVED");

    // With no priced trade to compare (shares transferred in), the link is used as before.
    const transferred = await buyer("shared-transferred@example.com", null, "TRANSFER_IN");
    expect(transferred.positions.find((row) => row.date === "2024-01-09")).toMatchObject({ priceSource: "MARKET" });
    // ... and the valuation says so (review 2, remaining gap of earlier finding 4); the user whose
    // trades were checked gets no such notice.
    expect(transferred.issues.filter((entry) => entry.kind === "PRICE_NOT_CHECKED")).toEqual([
      expect.objectContaining({ severity: "info", instrumentId: shared.id, detail: expect.objectContaining({ reason: "NOT_CHECKED_AGAINST_YOUR_TRADES" }) })
    ]);
    expect(agrees.issues.filter((entry) => entry.kind === "PRICE_NOT_CHECKED")).toEqual([]);
  });

  // Review 2, remaining gap of earlier finding 4: a Trading 212 row keeps the price quoted in the
  // share's own currency, so the cross-check can compare it; nothing else reads that price.
  it("checks a foreign share bought in a sterling account in its own currency, and changes no cash, cost, or value", async () => {
    const foreign = await createInstrument("FRGN", "USD");
    await createListing("test-wp10-mkt-FRGN", "FRGN", "USD", { "2024-01-02": "100", "2024-01-03": "101", "2024-01-04": "102", "2024-01-05": "103", "2024-01-08": "104", "2024-01-09": "105" });
    await linkInstrument(foreign.id, "test-wp10-mkt-FRGN");
    await addFx({ "2024-01-02": { GBP: "0.86", USD: "1.10" }, "2024-01-09": { GBP: "0.86", USD: "1.10" } });
    const buyer = async (email: string, price: string | null, priceCurrency: string | null) => {
      const user = await createUser(email);
      const account = await createT212Account(user.vault);
      const base = { vault: user.vault, accountId: account.id };
      await addTransaction({ ...base, type: "DEPOSIT", date: "2024-01-02", amount: "5000" });
      await addTransaction({ ...base, instrumentId: foreign.id, type: "BUY", date: "2024-01-03", currency: "GBP", quantity: "10", price, priceCurrency, amount: "-801.27", fxRate: "1.2605" });
      const result = await rebuildValuation(prisma, user.vault, { now: NOW });
      return { user, rows: (await storedRows(user.vault, result.runId))!, holdings: await getLedgerHoldings(prisma, user.vault) };
    };

    // Before WP10 the quoted USD price was not kept at all: no anchor, nothing checked.
    const unpriced = await buyer("foreign-unpriced@example.com", null, null);
    const agrees = await buyer("foreign-agrees@example.com", "101.2", "USD");
    const disagrees = await buyer("foreign-disagrees@example.com", "252.5", "USD");

    // The row stores the quoted price with its currency; readers other than the cross-check see none.
    const [stored] = (await listLedger(prisma, agrees.user.vault)).filter((tx) => tx.type === "BUY");
    expect([stored.price?.toFixed(), stored.priceCurrency, stored.currency]).toEqual(["101.2", "USD", "GBP"]);

    // Cash, cost, holdings, and every valuation figure are those of the row without the price.
    // Each user's own row ids aside (accounts and transactions are per user), everything is compared.
    const plain = (value: unknown) => JSON.parse(JSON.stringify(value, (key, v: unknown) => (key === "accountId" || key === "transactionId" || key === "transactionIds" ? undefined : v))) as unknown;
    expect(plain(agrees.holdings)).toEqual(plain(unpriced.holdings));
    expect(plain(agrees.rows.days)).toEqual(plain(unpriced.rows.days));
    expect(plain(agrees.rows.positions)).toEqual(plain(unpriced.rows.positions));

    // What changes: the check now runs. Agreeing prices raise no notice; the unpriced row says it was not checked.
    expect(agrees.rows.issues.map((issue) => issue.kind)).not.toContain("PRICE_NOT_CHECKED");
    expect(unpriced.rows.issues.map((issue) => issue.kind)).toContain("PRICE_NOT_CHECKED");
    // A quoted price that disagrees: valued from ledger prices instead (an estimate), with the warning.
    expect(disagrees.rows.issues.find((issue) => issue.kind === "PRICE_CHECK_FAILED")).toMatchObject({ severity: "warn", detail: expect.objectContaining({ reason: "USER_PRICE_CHECK_FAILED" }) });
    expect(disagrees.rows.positions.find((row) => row.date === "2024-01-09")!.priceSource).not.toBe("MARKET");
    expect(plain(disagrees.holdings)).toEqual(plain(unpriced.holdings));
  });

  it("builds the golden portfolio through rebuildValuation and stores the unit expectations", async () => {
    const { user, xyz } = await seedGolden();
    const result = await rebuildValuation(prisma, user.vault, { now: NOW });
    expect(result.status).toBe("BUILT");
    expect(await activeRunId(user.vault)).toBe(result.runId);

    const { snapshot: run } = await readSnapshotState(prisma, user.vault);
    expect(run).toMatchObject({ id: result.runId, baseCurrency: "GBP", timeZone: "Europe/London", engineVersion: VALUATION_ENGINE_VERSION });
    expect(run!.fromDate).toBe("2024-01-02");
    expect(run!.toDate).toBe("2024-01-10");
    expect(run!.latestPriceDate).toBeNull();
    const stored = (await storedRows(user.vault, result.runId))!;
    expect(stored.summary.stats).toMatchObject({ portfolioDayRows: 9, positionDayRows: 7, splitCheck: { matched: 1, missingInLedger: 0, missingInMarketData: 0 } });

    const days = stored.days;
    const positions = stored.positions;
    expect(days).toHaveLength(9);
    expect(positions).toHaveLength(7);
    const dayOn = (date: string) => days.find((d) => d.date === date)!;
    const positionOn = (date: string) => positions.find((p) => p.date === date)!;

    expect(dayOn("2024-01-02").totalValue.toString()).toBe("10000");
    expect(dayOn("2024-01-03").holdingsValue.toString()).toBe("1000");
    expect(dayOn("2024-01-03").fxEffect.toString()).toBe("120");
    expect(dayOn("2024-01-04").holdingsValue.toString()).toBe("1018.181818181818");
    expect(dayOn("2024-01-05").dividends.toString()).toBe("2");
    expect(dayOn("2024-01-08").realisedGain.toString()).toBe("200");
    expect(dayOn("2024-01-08").fxEffect.toString()).toBe("-90.909090909091");
    expect(dayOn("2024-01-10").totalValue.toString()).toBe("10202");
    expect(positionOn("2024-01-03")).toMatchObject({ instrumentId: xyz.id, priceSource: "MARKET", priceCurrency: "USD" });
    expect(positionOn("2024-01-03").fxRate?.toString()).toBe("0.9090909091");
    expect(positionOn("2024-01-06").priceDate).toBe("2024-01-05");
    expect(positionOn("2024-01-08").tradeCash.toString()).toBe("1000");

    // Stored rows equal the in-memory computation and satisfy the identity exactly.
    const memory = computeValuation(await loadValuationInputs(prisma, user.vault, { valuationDate: "2024-01-10" }));
    expect(days.map((d) => [d.date, d.totalValue.toFixed(), d.fxEffect.toFixed()])).toEqual(
      memory.portfolioDays.map((d) => [d.date, d.totalValue.toFixed(), d.fxEffect.toFixed()])
    );
    expect(checkDailyIdentity({ portfolioDays: days, positionDays: positions })).toEqual([]);
    expect(checkClosingAgainstLedger(memory, await getLedgerHoldings(prisma, user.vault), "GBP")).toEqual([]);
    expect(stored.issues).toHaveLength(0);
  });

  it("skips an unchanged rebuild and reports the state as current", async () => {
    const { user } = await seedGolden();
    const first = await rebuildValuation(prisma, user.vault, { now: NOW });
    const second = await rebuildValuation(prisma, user.vault, { now: NOW });
    expect(second).toEqual({ status: "SKIPPED_UNCHANGED", runId: first.runId });
    const state = await getValuationState(prisma, user.vault, { now: NOW });
    expect(state).toMatchObject({ isCurrent: true, running: false });
    expect(state.snapshot?.id).toBe(first.runId);

    const forced = await rebuildValuation(prisma, user.vault, { now: NOW, force: true });
    expect(forced.status).toBe("BUILT");
    expect(forced.runId).not.toBe(first.runId);
    // The superseded build and its content are gone.
    expect(await activeRunId(user.vault)).toBe(forced.runId);
    expect(await storedRows(user.vault, first.runId)).toBeNull();
    // A new valuation date changes the hash.
    expect(await computeValuationInputsHash(prisma, user.id, "2024-01-11")).not.toBe(state.currentHash);
  });

  it("computes under the settings its fingerprint and metadata name, even when they change and change back while it runs", async () => {
    const { user } = await seedGolden();
    const setBase = (baseCurrency: string) => prisma.user.update({ where: { id: user.id }, data: { baseCurrency } });
    const built = await rebuildValuation(prisma, user.vault, {
      now: NOW,
      hooks: {
        // After the fingerprint is read and before the inputs are: dollars.
        afterFingerprint: async () => void (await setBase("USD")),
        // Back to pounds before the build is stored, so the fingerprint matches again.
        beforeStore: async () => void (await setBase("GBP"))
      }
    });
    expect(built.status).toBe("BUILT");
    const { snapshot } = await readSnapshotState(prisma, user.vault);
    expect(snapshot).toMatchObject({ baseCurrency: "GBP" });
    expect((await getValuationState(prisma, user.vault, { now: NOW })).isCurrent).toBe(true);
    // The figures are the pounds figures the metadata and fingerprint name.
    const stored = (await storedRows(user.vault, built.runId))!;
    expect(stored.days.find((d) => d.date === "2024-01-10")!.totalValue.toString()).toBe("10202");
  });

  it("stores no figure of rows committed and rolled back while it runs, though the fingerprint returns to what it read", async () => {
    const { user, account } = await seedGolden();
    let added: { batchId: string; accountId: string } | null = null;
    const built = await rebuildValuation(prisma, user.vault, {
      now: NOW,
      hooks: {
        // After the fingerprint is read and before the inputs are: an import opens a new
        // account with a deposit.
        afterFingerprint: async () => {
          const raw = await storeRawPayload({ prisma, vault: user.vault, kind: RawPayloadKind.CSV_TEXT, provider: "test", content: "extra" });
          const batch = await seedCommittedBatch(prisma, user.vault, raw.id);
          const extra = await createT212Account(user.vault, "t212-extra");
          await addTransaction({ vault: user.vault, accountId: extra.id, type: "DEPOSIT", date: "2024-01-09", amount: "5000", importBatchId: batch.id });
          added = { batchId: batch.id, accountId: extra.id };
        },
        // Before the build is stored, the import is rolled back and the empty account deleted:
        // every count and newest timestamp the fingerprint reads is as it was.
        beforeStore: async () => {
          await rollbackImportBatch(prisma, user.vault, added!.batchId);
          expect(await deleteAccountIfEmpty(prisma, user.vault, added!.accountId)).toBe(true);
        }
      }
    });
    expect(built.status).toBe("BUILT");
    expect(added).not.toBeNull();
    // The build is current, so its figures must be those of the ledger it names: no deposit.
    expect((await getValuationState(prisma, user.vault, { now: NOW })).isCurrent).toBe(true);
    const stored = (await storedRows(user.vault, built.runId))!;
    expect(stored.days.some((d) => d.accountId === added!.accountId)).toBe(false);
    expect(new Set(stored.days.map((d) => d.accountId))).toEqual(new Set([account.id]));
    expect(stored.days.find((d) => d.date === "2024-01-10")!.totalValue.toString()).toBe("10202");
  });

  it("builds byte-identical content twice from the same inputs", async () => {
    const { user } = await seedGolden();
    const first = await rebuildValuation(prisma, user.vault, { now: NOW });
    const firstBlobs = (await readSnapshotBlobs(prisma, user.vault, first.runId!))!;
    const second = await rebuildValuation(prisma, user.vault, { now: NOW, force: true });
    expect(second.runId).not.toBe(first.runId);
    const secondBlobs = (await readSnapshotBlobs(prisma, user.vault, second.runId!))!;
    for (const blob of ["summary", "accountDays", "positionDays"] as const) expect(secondBlobs[blob].equals(firstBlobs[blob])).toBe(true);
    expect(decodeAllRows(secondBlobs)).toEqual(decodeAllRows(firstBlobs));
  });

  // WP28: a user's own listing choice replaces the shared link for that user only.
  it("values a user from their own listing choice, never writes the shared link, and changes the fingerprint on every save", async () => {
    const shared = await createInstrument("CHSN", "GBP");
    const days = { "2024-01-02": "100", "2024-01-03": "101", "2024-01-04": "102", "2024-01-05": "103", "2024-01-08": "104", "2024-01-09": "105" };
    await createListing("test-wp28-mkt-SHARED", "CHSN.L", "GBP", days);
    await createListing("test-wp28-mkt-ALT", "CHSNA.L", "GBP", { "2024-01-02": "250", "2024-01-03": "252", "2024-01-04": "254", "2024-01-05": "256", "2024-01-08": "258", "2024-01-09": "260" });
    await linkInstrument(shared.id, "test-wp28-mkt-SHARED");
    const linkBefore = await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: shared.id } });
    const user = await createUser("chooser@example.com");
    const account = await createT212Account(user.vault);
    const base = { vault: user.vault, accountId: account.id };
    await addTransaction({ ...base, type: "DEPOSIT", date: "2024-01-02", amount: "5000" });
    // The user's trade price disagrees with the shared listing and agrees with the other one.
    await addTransaction({ ...base, instrumentId: shared.id, type: "BUY", date: "2024-01-03", quantity: "10", price: "252.5", amount: "-2525" });
    const lastDay = async () => {
      const result = await rebuildValuation(prisma, user.vault, { now: NOW });
      expect(result.status).toBe("BUILT");
      const rows = (await storedRows(user.vault, result.runId))!;
      const issues = rows.issues.filter((issue) => issue.instrumentId === shared.id && ["UNRESOLVED_SYMBOL", "PRICE_CHECK_FAILED", "PRICE_NOT_CHECKED"].includes(issue.kind));
      return { position: rows.positions.filter((row) => row.instrumentId === shared.id).at(-1)!, issues };
    };
    const hash = () => computeValuationInputsHash(prisma, user.id, "2024-01-10");
    const initial = await hash();
    const hashes = new Set<string>([initial]);
    let revision: number | null = null;
    const choose = async (choice: ListingChoiceValue) => {
      const saved = await saveListingChoice(prisma, user.vault, {
        instrumentId: shared.id,
        choice,
        origin: choice.kind === "LISTING" ? "LOOKUP" : null,
        checkAtChoice: choice.kind === "LISTING" ? "NOT_CHECKED" : null,
        chosenAt: NOW,
        expectedRevision: revision
      });
      revision = saved.revision;
      const next = await hash();
      expect(hashes.has(next)).toBe(false);
      hashes.add(next);
    };

    // Without a choice: the shared listing fails this user's check, so ledger prices.
    const before = await lastDay();
    expect(before.position.priceSource).not.toBe("MARKET");
    expect(before.issues.map((issue) => issue.detail.reason)).toEqual(["USER_PRICE_CHECK_FAILED"]);

    // A chosen listing the trades agree with prices the position, with no issue.
    await choose({ kind: "LISTING", provider: "yahoo", symbol: "CHSNA.L" });
    const agrees = await lastDay();
    expect(agrees.position).toMatchObject({ priceSource: "MARKET" });
    expect(agrees.position.price?.toString()).toBe("260");
    expect(agrees.issues).toEqual([]);

    // The shared listing chosen explicitly: it prices the position although the trades disagree, with a warning.
    await choose({ kind: "LISTING", provider: "yahoo", symbol: "CHSN.L" });
    const disagrees = await lastDay();
    expect(disagrees.position).toMatchObject({ priceSource: "MARKET" });
    expect(disagrees.position.price?.toString()).toBe("105");
    expect(disagrees.issues).toEqual([expect.objectContaining({ kind: "PRICE_CHECK_FAILED", severity: "warn", detail: expect.objectContaining({ reason: "CHOSEN_LISTING_DISAGREES", symbol: "CHSN.L" }) })]);

    // A listing that is not stored: ledger prices, with an issue naming it.
    await choose({ kind: "LISTING", provider: "yahoo", symbol: "CHSNX.L" });
    const missing = await lastDay();
    expect(missing.position.priceSource).not.toBe("MARKET");
    expect(missing.issues).toEqual([expect.objectContaining({ kind: "UNRESOLVED_SYMBOL", detail: expect.objectContaining({ reason: "CHOSEN_LISTING_MISSING", symbol: "CHSNX.L" }) })]);

    // No market price: valued from the user's own trade prices, as information.
    await choose({ kind: "NO_MARKET_DATA" });
    const none = await lastDay();
    expect(none.position.priceSource).not.toBe("MARKET");
    expect(none.position.price?.toString()).toBe("252.5");
    expect(none.issues).toEqual([expect.objectContaining({ kind: "UNRESOLVED_SYMBOL", severity: "info", detail: expect.objectContaining({ reason: "CHOSEN_NO_MARKET_DATA" }) })]);

    // Clearing the choice returns to the shared link, and to the fingerprint of no choice.
    const withChoice = await hash();
    await deleteListingChoice(prisma, user.vault, shared.id, revision!);
    expect(await hash()).not.toBe(withChoice);
    expect(await hash()).toBe(initial);
    expect((await lastDay()).issues.map((issue) => issue.detail.reason)).toEqual(["USER_PRICE_CHECK_FAILED"]);

    // No choice ever wrote the shared link.
    expect(await prisma.instrumentMarketLink.findUniqueOrThrow({ where: { instrumentId: shared.id } })).toEqual(linkBefore);
  });

  it("keeps a choice through a rollback and re-import of its rows: ignored while the ledger holds none, applied again after", async () => {
    const user = await createUser("choice-rollback@example.com");
    const account = await createT212Account(user.vault);
    const fund = await createInstrument("RLBK", "GBP");
    await createListing("test-wp28-mkt-RLBK", "RLBK.L", "GBP", { "2024-01-02": "10", "2024-01-09": "11" });
    const base = { vault: user.vault, accountId: account.id };
    await addTransaction({ ...base, type: "DEPOSIT", date: "2024-01-02", amount: "1000" });
    const importRows = async () => {
      const raw = await storeRawPayload({ prisma, vault: user.vault, kind: RawPayloadKind.CSV_TEXT, provider: "test", content: `rlbk-${dedup}` });
      const batch = await seedCommittedBatch(prisma, user.vault, raw.id);
      await addTransaction({ ...base, instrumentId: fund.id, type: "BUY", date: "2024-01-02", quantity: "5", price: "10", amount: "-50", importBatchId: batch.id });
      return batch;
    };
    const batch = await importRows();
    await saveListingChoice(prisma, user.vault, { instrumentId: fund.id, choice: { kind: "LISTING", provider: "yahoo", symbol: "RLBK.L" }, origin: "LOOKUP", checkAtChoice: "PASSED", chosenAt: NOW, expectedRevision: null });
    const priced = async () => {
      const result = await rebuildValuation(prisma, user.vault, { now: NOW });
      return (await storedRows(user.vault, result.runId))!.positions.filter((row) => row.instrumentId === fund.id);
    };
    expect((await priced()).at(-1)).toMatchObject({ priceSource: "MARKET" });

    await rollbackImportBatch(prisma, user.vault, batch.id);
    expect(await listListingChoices(prisma, user.vault)).toEqual([expect.objectContaining({ instrumentId: fund.id, choice: { kind: "LISTING", provider: "yahoo", symbol: "RLBK.L" } })]);
    expect(await priced()).toEqual([]);
    expect((await loadValuationInputs(prisma, user.vault, { valuationDate: "2024-01-10" })).links.has(fund.id)).toBe(false);

    await importRows();
    expect((await priced()).at(-1)).toMatchObject({ priceSource: "MARKET" });
    expect((await loadValuationInputs(prisma, user.vault, { valuationDate: "2024-01-10" })).links.get(fund.id)).toMatchObject({ origin: "USER_LISTING", status: "MANUAL" });
  });

  it("rebuilds after an import batch is rolled back, with its rows gone", async () => {
    const { user, account } = await seedGolden();
    const extra = await createInstrument("ABC", "GBP");
    const raw = await storeRawPayload({ prisma, vault: user.vault, kind: RawPayloadKind.CSV_TEXT, provider: "test", content: "abc" });
    const batch = await seedCommittedBatch(prisma, user.vault, raw.id);
    await addTransaction({ vault: user.vault, accountId: account.id, instrumentId: extra.id, type: "BUY", date: "2024-01-09", quantity: "5", price: "10", amount: "-50", importBatchId: batch.id });

    const before = await rebuildValuation(prisma, user.vault, { now: NOW });
    expect(before.status).toBe("BUILT");
    expect((await storedRows(user.vault, before.runId))!.positions.filter((p) => p.instrumentId === extra.id)).toHaveLength(2);
    const hashBefore = (await getValuationState(prisma, user.vault, { now: NOW })).currentHash;

    await rollbackImportBatch(prisma, user.vault, batch.id);
    const state = await getValuationState(prisma, user.vault, { now: NOW });
    expect(state.currentHash).not.toBe(hashBefore);
    expect(state.isCurrent).toBe(false);

    const after = await rebuildValuation(prisma, user.vault, { now: NOW });
    expect(after.status).toBe("BUILT");
    const rebuilt = (await storedRows(user.vault, after.runId))!;
    expect(rebuilt.positions.filter((p) => p.instrumentId === extra.id)).toHaveLength(0);
    expect(rebuilt.days.find((d) => d.date === "2024-01-10")!.totalValue.toString()).toBe("10202");
  });

  it("changes the hash when a market price row arrives, with or without a lastChangedAt bump", async () => {
    const { user } = await seedGolden();
    const built = await rebuildValuation(prisma, user.vault, { now: NOW });
    const hash = await computeValuationInputsHash(prisma, user.id, "2024-01-10");

    await prisma.marketPrice.create({ data: { marketSymbolId: LISTING, date: toDbDate("2024-01-09"), close: "61", fetchedAt: new Date() } });
    const afterRow = await computeValuationInputsHash(prisma, user.id, "2024-01-10");
    expect(afterRow).not.toBe(hash);

    await prisma.marketSymbol.update({ where: { id: LISTING }, data: { lastChangedAt: new Date(Date.now() + 1_000) } });
    expect(await computeValuationInputsHash(prisma, user.id, "2024-01-10")).not.toBe(afterRow);

    const rebuilt = await rebuildValuation(prisma, user.vault, { now: NOW });
    expect(rebuilt.status).toBe("BUILT");
    expect(rebuilt.runId).not.toBe(built.runId);
  });

  it("returns BUSY while another build runs, and readers keep seeing the old build until the swap", async () => {
    const { user } = await seedGolden();
    const old = await rebuildValuation(prisma, user.vault, { now: NOW });
    const oldRows = (await storedRows(user.vault, old.runId))!.days.length;

    let observed: { active: string | null; oldRows: number; newStored: boolean; running: boolean; concurrent: string } | null = null;
    const next = await rebuildValuation(prisma, user.vault, {
      now: NOW,
      force: true,
      hooks: {
        beforeStore: async (buildId) => {
          const concurrent = await rebuildValuation(prisma, user.vault, { now: NOW, force: true });
          observed = {
            active: await activeRunId(user.vault),
            oldRows: (await storedRows(user.vault, (await activeRunId(user.vault)) ?? undefined))?.days.length ?? 0,
            newStored: (await storedRows(user.vault, buildId)) !== null,
            running: (await getValuationState(prisma, user.vault, { now: NOW })).running,
            concurrent: concurrent.status
          };
        }
      }
    });
    expect(next.status).toBe("BUILT");
    expect(observed).toEqual({ active: old.runId, oldRows, newStored: false, running: true, concurrent: "BUSY" });
    expect(await activeRunId(user.vault)).toBe(next.runId);
    expect((await storedRows(user.vault, next.runId))!.days).toHaveLength(oldRows);
    expect((await getValuationState(prisma, user.vault, { now: NOW })).running).toBe(false);
  });

  it("a failed build leaves the previous build in place and stores nothing of its own", async () => {
    const { user } = await seedGolden();
    const old = await rebuildValuation(prisma, user.vault, { now: NOW });
    let failedRunId = "";
    await expect(
      rebuildValuation(prisma, user.vault, {
        now: NOW,
        force: true,
        hooks: {
          beforeStore: (buildId) => {
            failedRunId = buildId;
            throw new Error("simulated failure before store");
          }
        }
      })
    ).rejects.toThrow("simulated failure before store");
    expect(await activeRunId(user.vault)).toBe(old.runId);
    const state = await getValuationState(prisma, user.vault, { now: NOW });
    // The failure is recorded (the trust strip shows FAILED once inputs change) and the lease released.
    expect(state).toMatchObject({ running: false, isCurrent: true });
    expect(state.lastFailedAt).toBeInstanceOf(Date);
    expect(await storedRows(user.vault, failedRunId)).toBeNull();
    expect((await storedRows(user.vault, old.runId))!.days).toHaveLength(9);
    // The next build is not blocked by the failed one, and its success clears the failure.
    expect((await rebuildValuation(prisma, user.vault, { now: NOW, force: true })).status).toBe("BUILT");
    expect((await getValuationState(prisma, user.vault, { now: NOW })).lastFailedAt).toBeNull();
  });

  it("keeps tenants apart: shared instrument and prices, separate rows, cascading deletes", async () => {
    const { user: alice, xyz } = await seedGolden("alice@example.com");
    const bob = await createUser("bob@example.com");
    const bobAccount = await createT212Account(bob.vault, "t212-bob");
    await addTransaction({ vault: bob.vault, accountId: bobAccount.id, type: "DEPOSIT", date: "2024-01-03", amount: "500" });
    await addTransaction({ vault: bob.vault, accountId: bobAccount.id, instrumentId: xyz.id, type: "BUY", date: "2024-01-03", currency: "USD", quantity: "1", price: "110", amount: "-110", fxRate: "1.10" });

    const aliceRun = await rebuildValuation(prisma, alice.vault, { now: NOW });
    const bobRun = await rebuildValuation(prisma, bob.vault, { now: NOW });
    expect(aliceRun.status).toBe("BUILT");
    expect(bobRun.status).toBe("BUILT");

    const bobRows = (await storedRows(bob.vault, bobRun.runId))!;
    const aliceRows = (await storedRows(alice.vault, aliceRun.runId))!;
    expect([...new Set(bobRows.days.map((d) => d.accountId))]).toEqual([bobAccount.id]);
    expect([...new Set(bobRows.positions.map((p) => p.accountId))]).toEqual([bobAccount.id]);
    // Bob's ledger has no SPLIT row, so the shared provider split is flagged for Bob only.
    const bobLast = bobRows.positions.find((p) => p.date === "2024-01-04")!;
    expect(bobLast.quantity.toString()).toBe("1");
    expect(bobRows.issues.filter((i) => i.kind === "SPLIT_MISSING_IN_LEDGER")).toHaveLength(1);
    expect(aliceRows.issues.filter((i) => i.kind === "SPLIT_MISSING_IN_LEDGER")).toHaveLength(0);

    await prisma.user.delete({ where: { id: alice.id } });
    expect(await prisma.valuationSnapshot.count({ where: { userId: alice.id } })).toBe(0);
    expect(await prisma.valuationSnapshot.count({ where: { userId: bob.id } })).toBe(1);
    expect((await storedRows(bob.vault, bobRun.runId))!.positions.length).toBeGreaterThan(0);
  });

  it("takes over a build lease abandoned for more than 15 minutes", async () => {
    const { user } = await seedGolden();
    await prisma.valuationSnapshot.create({ data: { userId: user.id, pendingBuildId: "abandoned", buildingSince: new Date(Date.now() - 20 * 60 * 1_000) } });
    expect((await getValuationState(prisma, user.vault, { now: NOW })).running).toBe(false);

    const result = await rebuildValuation(prisma, user.vault, { now: NOW });
    expect(result.status).toBe("BUILT");
    const row = await prisma.valuationSnapshot.findUniqueOrThrow({ where: { userId: user.id } });
    expect(row).toMatchObject({ buildId: result.runId, pendingBuildId: null, buildingSince: null });
  });

  it("a fresh build lease blocks with BUSY and shows as running", async () => {
    const { user } = await seedGolden();
    await prisma.valuationSnapshot.create({ data: { userId: user.id, pendingBuildId: "running", buildingSince: new Date() } });
    expect(await rebuildValuation(prisma, user.vault, { now: NOW })).toEqual({ status: "BUSY" });
    expect((await getValuationState(prisma, user.vault, { now: NOW })).running).toBe(true);
  });

  it("the post-import rebuild builds without market data, and skips an unchanged ledger", async () => {
    const user = await createUser("handler@example.com");
    const account = await createT212Account(user.vault);
    const fund = await createInstrument("FND", "GBX");
    await addTransaction({ vault: user.vault, accountId: account.id, type: "DEPOSIT", date: "2026-11-01", amount: "100" });
    await addTransaction({ vault: user.vault, accountId: account.id, instrumentId: fund.id, type: "BUY", date: "2026-11-02", currency: "GBX", quantity: "10", price: "500", amount: "-5000" });

    // Market data is disabled under test (no providers are bound), so the backfill is skipped
    // and the build values the fund from its trade price.
    const now = () => new Date("2026-11-21T09:30:00.000Z");
    const firstOutcome = await rebuildAfterLedgerChange(prisma, user.vault, { backfill: true, now });
    expect(firstOutcome.marketData).toMatchObject({ status: "DISABLED", listingsFetched: 0 });
    const first = firstOutcome.valuation;
    expect(first.status).toBe("BUILT");
    if (first.status === "FAILED") throw new Error("unreachable");

    const firstRows = (await storedRows(user.vault, first.runId))!;
    const positions = [...firstRows.positions].reverse().slice(0, 1);
    expect(positions[0]).toMatchObject({ priceSource: "TRADE_CARRIED", priceCurrency: "GBX" });
    expect(positions[0].value.toString()).toBe("50");
    const issues = firstRows.issues.map((issue) => ({ kind: issue.kind, severity: issue.severity }));
    expect(issues).toEqual([{ kind: "UNRESOLVED_SYMBOL", severity: "warn" }]);

    const second = await rebuildAfterLedgerChange(prisma, user.vault, { backfill: false, now });
    expect(second).toEqual({ marketData: null, valuation: { status: "SKIPPED_UNCHANGED", runId: first.runId } });
  });

  it("the import commit's follow-up counts pending instruments with no provider request (WP32 phase 1)", async () => {
    const user = await createUser("pending-count@example.com");
    const account = await createT212Account(user.vault);
    const fund = await createInstrument("PND", "GBP");
    const other = await createInstrument("PNE", "GBP");
    await addTransaction({ vault: user.vault, accountId: account.id, type: "DEPOSIT", date: "2026-11-01", amount: "200" });
    await addTransaction({ vault: user.vault, accountId: account.id, instrumentId: fund.id, type: "BUY", date: "2026-11-02", quantity: "1", price: "50", amount: "-50" });
    await addTransaction({ vault: user.vault, accountId: account.id, instrumentId: other.id, type: "BUY", date: "2026-11-02", quantity: "1", price: "40", amount: "-40" });
    const now = () => new Date("2026-11-21T09:30:00.000Z");
    const saved = { MARKET_DATA_ENABLED: env.MARKET_DATA_ENABLED, ANALYTICS_DEMO_DATA: env.ANALYTICS_DEMO_DATA };
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      // Off under test: DISABLED, and nothing read.
      const off = await rebuildAfterLedgerChange(prisma, user.vault, { backfill: false, countPending: true, now });
      expect(off.marketData).toEqual({ status: "DISABLED", instrumentsPending: 0 });
      expect(off.valuation.status).toBe("BUILT");

      Object.assign(env, { MARKET_DATA_ENABLED: true, ANALYTICS_DEMO_DATA: false });
      // Neither instrument has a link: both pending, by the resolver's own rule.
      const pending = await rebuildAfterLedgerChange(prisma, user.vault, { backfill: false, countPending: true, now });
      expect(pending.marketData).toEqual({ status: "ON_NEXT_VISIT", instrumentsPending: 2 });

      // A decision that is never due leaves one pending; both decided leaves none.
      await linkInstrument(fund.id, null, "NO_MARKET_DATA");
      expect((await rebuildAfterLedgerChange(prisma, user.vault, { backfill: false, countPending: true, now })).marketData).toEqual({ status: "ON_NEXT_VISIT", instrumentsPending: 1 });
      await linkInstrument(other.id, null, "NO_MARKET_DATA");
      expect((await rebuildAfterLedgerChange(prisma, user.vault, { backfill: false, countPending: true, now })).marketData).toEqual({ status: "NOTHING_TO_DO", instrumentsPending: 0 });

      // No link was written, and nothing left the host.
      expect(await prisma.instrumentMarketLink.count({ where: { instrumentId: { in: [fund.id, other.id] }, method: { not: "manual" } } })).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      Object.assign(env, saved);
      fetchSpy.mockRestore();
    }
  });

  it("stores UNPRICED rows with null price fields and counts them on the account", async () => {
    const user = await createUser("unpriced@example.com");
    const account = await createT212Account(user.vault);
    const gift = await createInstrument("GFT", "GBP");
    await linkInstrument(gift.id, null, "NO_MARKET_DATA");
    await addTransaction({ vault: user.vault, accountId: account.id, instrumentId: gift.id, type: "TRANSFER_IN", date: "2024-01-08", quantity: "3", amount: "0" });
    const built = await rebuildValuation(prisma, user.vault, { now: NOW });
    expect(built.status).toBe("BUILT");
    const builtRows = (await storedRows(user.vault, built.runId))!;
    const rows = builtRows.positions;
    expect(rows).toHaveLength(3);
    expect(rows[2]).toMatchObject({ priceSource: "UNPRICED", price: null, priceCurrency: null, priceDate: null, fxRate: null });
    expect(rows[2].value.toString()).toBe("0");
    const last = builtRows.days.find((d) => d.date === "2024-01-10")!;
    expect(last.unpricedPositions).toBe(1);
    const kinds = builtRows.issues.map((i) => `${i.kind}:${i.severity}`).sort();
    expect(kinds).toEqual(["IN_KIND_TRANSFER:info", "UNPRICED_POSITION:error"]);
  });

  it("loads a benchmark series in base currency from pence closes and FX", async () => {
    await createListing("test-wp2-mkt-BENCH", "BENCH.L", "GBX", { "2024-01-02": "1000", "2024-01-04": "1010" });
    await createListing("test-wp2-mkt-USBENCH", "USBENCH", "USD", { "2024-01-01": "50" });
    await addFx({ "2024-01-01": { GBP: "0.8", USD: "1.0" } });
    const series = await loadBaseCurrencySeries(prisma, "test-wp2-mkt-BENCH", "GBP", "2024-01-01", "2024-01-05");
    expect(series.map((p) => [p.date, p.close.toString(), p.stale])).toEqual([
      ["2024-01-02", "10", false],
      ["2024-01-03", "10", false],
      ["2024-01-04", "10.1", false],
      ["2024-01-05", "10.1", false]
    ]);
    const usd = await loadBaseCurrencySeries(prisma, "test-wp2-mkt-USBENCH", "GBP", "2024-01-03", "2024-01-03");
    expect(usd.map((p) => [p.date, p.close.toString()])).toEqual([["2024-01-03", "40"]]);
    expect(await loadBaseCurrencySeries(prisma, "mkt_yahoo_VWRP_L", "GBP", "2024-01-01", "2024-01-05")).toEqual([]);
  });
});
