/**
 * The at-rest guardrail with market data on (review finding 1; docs/PRIVACY_MODEL.md
 * "Guardrail tests"). The at-rest canary test runs with market data off, so symbol resolution
 * never runs there; this test runs it through the real paths with a provider that returns bars:
 *
 * - a user imports trades on distinctive dates, in a currency other than the listing's (so the
 *   cross-check needs exchange rates), and resolution runs in that user's request;
 * - an instrument whose listing has no closes in the user's ledger range (a candidate that
 *   used to record the user's first and last dates);
 * - an admin links a third instrument by hand, cross-checked against the admin's own trades.
 *
 * Then the shared tables are dumped and searched: they hold no trade date (nor the dates a
 * margin around one gives), no cross-check ratio or deviation, and no anchor count. The links'
 * dates are their need (1 January of the first trade year) and the day they were checked. The
 * figures do come back in the response of the request that ran the check (a positive control).
 *
 * All values are synthetic.
 */
import { AccountType, MarketLinkStatus, PrismaClient, RawPayloadKind, TransactionSource, UserRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isTestDatabase } from "./helpers/test-database";
import { addDays, eachDay, fromDbDate } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import { D } from "@/lib/decimal";
import { parseTransactionsCsv } from "@/lib/import/csv";
import { commitImportBatch, createImportPreview } from "@/lib/ledger/ingestion";
import { loadUserInstrumentFacts } from "@/lib/ledger/instrument-facts";
import { setManualMarketLink, type ManualLinkResult } from "@/lib/market-data/links";
import type { DailyBarsResult, DailyPriceProvider, FigiJob, FxProvider, FxResult, IdentifierProvider, MarketDataProviders, RawExchange } from "@/lib/market-data/providers/types";
import { resolveInstrumentLinks, type LinkResolutionReport } from "@/lib/market-data/resolution";
import { storeRawPayload } from "@/lib/raw-payloads";
import { sharedModels } from "@/lib/vault/manifest";
import type { VaultContext } from "@/lib/vault/context";
import { clearMarketData, seedReferenceData } from "./helpers/reference-data";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl || !isTestDatabase(new URL(testDatabaseUrl).pathname.replace(/^\//, ""))) {
  throw new Error("TEST_DATABASE_URL must point to the portfolytics_test database");
}
const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

const NOW = new Date("2022-11-15T23:00:00Z");
const TODAY: LocalDate = "2022-11-15";
const EMAILS = ["md-at-rest-owner@example.test", "md-at-rest-admin@example.test"];
const INSTITUTION = "trading212";

// The owner's trades: bought in USD, the listing quotes in GBP (USD→GBP is 0.8 in the fake
// rates), on dates distinctive enough to search for.
const BUY_DATE: LocalDate = "2022-05-17";
const SELL_DATE: LocalDate = "2022-08-23";
const BUY_PRICE = "125.4321"; // 100.34568 GBP against a close of 100: ratio 1.003457
const SELL_PRICE = "101.0101"; // 80.80808 GBP against a close of 81
const OUT_OF_RANGE_DATE: LocalDate = "2022-06-08";
const ADMIN_TRADE_DATE: LocalDate = "2022-07-19";
const ADMIN_PRICE = "57.1234";

/** Dates a user's trades would put in a shared row: each trade date, and margins of 3 and 7 days. */
const USER_DATES = [BUY_DATE, SELL_DATE, OUT_OF_RANGE_DATE, ADMIN_TRADE_DATE].flatMap((date) => [date, addDays(date, -3), addDays(date, 3), addDays(date, -7), addDays(date, 7)]);

function raw(status: number, body: string, url: string): RawExchange {
  return { url, status, body, startedAt: new Date(), durationMs: 1, attempts: 1 };
}

const weekdays = (from: LocalDate, to: LocalDate) => [...eachDay(from, to)].filter((day) => ![0, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay()));

class BarsProvider implements DailyPriceProvider {
  readonly id = "yahoo" as const;
  readonly series = new Map<string, { closes: Map<LocalDate, string>; currency: string }>();
  async fetchDaily(symbol: string, range: { from: LocalDate; to: LocalDate }): Promise<DailyBarsResult> {
    const series = this.series.get(symbol);
    const url = `https://prices.example.invalid/chart/${symbol}`;
    if (!series) return { kind: "not_found", raw: raw(404, '{"chart":{"result":null}}', url) };
    const bars = [...series.closes].filter(([date]) => date >= range.from && date <= range.to).map(([date, close]) => ({ date, adjustedClose: close }));
    return {
      kind: "ok",
      symbol,
      meta: { currencyRaw: series.currency, exchangeName: "LSE", exchangeTimezone: "Europe/London", instrumentType: "EQUITY", firstTradeDate: null, regularSessionEnd: null },
      bars,
      splits: [],
      raw: raw(200, JSON.stringify({ symbol, bars: bars.length }), url)
    };
  }
}

class RatesProvider implements FxProvider {
  readonly id = "frankfurter" as const;
  readonly calls: Array<{ from: LocalDate; to: LocalDate }> = [];
  async fetchRange(range: { from: LocalDate; to: LocalDate }, quotes: string[]): Promise<FxResult> {
    this.calls.push(range);
    const table: Record<string, string> = { GBP: "0.85", USD: "1.0625" };
    const rates = weekdays(range.from, range.to).flatMap((date) => quotes.filter((quote) => table[quote]).map((quote) => ({ date, quote, rate: table[quote] })));
    return { kind: "ok", base: "EUR", rates, raw: raw(200, JSON.stringify({ rows: rates.length }), "https://rates.example.invalid/"), missingQuotes: [] };
  }
}

class NoIdentifiers implements IdentifierProvider {
  readonly id = "openfigi" as const;
  async map(jobs: FigiJob[]) {
    return { results: jobs.map(() => []), raw: [raw(200, "[]", "https://ids.example.invalid/")] };
  }
}

async function importCsv(vault: VaultContext, durableKey: string, rows: string[]) {
  const csv = ["Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),Total,Currency (Total),ID", ...rows].join("\n");
  const raw = await storeRawPayload({ prisma, vault, kind: RawPayloadKind.CSV_TEXT, provider: INSTITUTION, sourceRef: "statement.csv", content: csv, metadata: {} });
  const transactions = parseTransactionsCsv(csv, { institutionSlug: INSTITUTION, accountName: "Synthetic ISA", accountType: AccountType.ISA, accountCurrency: "GBP", durableAccountKey: durableKey });
  const preview = await createImportPreview({ prisma, vault, filename: "statement.csv", rawPayloadId: raw.id, provider: INSTITUTION, source: TransactionSource.CSV, transactions });
  return commitImportBatch(prisma, vault, preview.id);
}

const ISINS = { traded: "XS0MDREST018", outOfRange: "XS0MDREST026", manual: "XS0MDREST034" };

async function reset() {
  await prisma.user.deleteMany({ where: { email: { in: EMAILS } } });
  await prisma.instrument.deleteMany({ where: { isin: { in: Object.values(ISINS) } } });
  await clearMarketData(prisma);
  await seedReferenceData(prisma);
}

let report: LinkResolutionReport;
let manual: ManualLinkResult;
let rates: RatesProvider;
let shared: Map<string, string[]>;
const ids: Record<keyof typeof ISINS, string> = { traded: "", outOfRange: "", manual: "" };

beforeAll(async () => {
  await reset();
  const owner = (await createVaultUser(prisma, { email: EMAILS[0] })).vault;
  const admin = await createVaultUser(prisma, { email: EMAILS[1], role: UserRole.ADMIN });
  const qty = (n: string, price: string) => D(n).mul(price).toFixed();
  await importCsv(owner, "owner-isa", [
    `Deposit,2022-05-02T09:00:00Z,,,,,,GBP,100000,GBP,d-1`,
    `Market buy,${BUY_DATE}T10:00:00Z,${ISINS.traded},MDRA,MD Rest Traded plc,10,${BUY_PRICE},USD,${qty("10", BUY_PRICE)},USD,b-1`,
    `Market sell,${SELL_DATE}T10:00:00Z,${ISINS.traded},MDRA,MD Rest Traded plc,4,${SELL_PRICE},USD,${qty("4", SELL_PRICE)},USD,s-1`,
    `Market buy,${OUT_OF_RANGE_DATE}T10:00:00Z,${ISINS.outOfRange},MDRB,MD Rest Old plc,3,20,GBP,60,GBP,b-2`
  ]);
  await importCsv(admin.vault, "admin-isa", [
    `Deposit,2022-07-01T09:00:00Z,,,,,,GBP,10000,GBP,d-2`,
    `Market buy,${ADMIN_TRADE_DATE}T10:00:00Z,${ISINS.manual},MDRC,MD Rest Manual plc,5,${ADMIN_PRICE},GBP,${qty("5", ADMIN_PRICE)},GBP,b-3`
  ]);
  for (const key of Object.keys(ISINS) as Array<keyof typeof ISINS>) ids[key] = (await prisma.instrument.findFirstOrThrow({ where: { isin: ISINS[key] } })).id;

  const prices = new BarsProvider();
  rates = new RatesProvider();
  const providers: MarketDataProviders = { prices, fx: rates, ids: new NoIdentifiers() };
  const days = weekdays("2021-11-01", TODAY);
  prices.series.set("MDRA", { closes: new Map(days.map((day) => [day, day === SELL_DATE ? "81" : "100"])), currency: "GBP" });
  // MDRB's listing ends before the user's first trade there.
  prices.series.set("MDRB", { closes: new Map(weekdays("2021-11-01", "2022-01-31").map((day) => [day, "20"])), currency: "GBP" });
  prices.series.set("MDRC.L", { closes: new Map(days.map((day) => [day, "57"])), currency: "GBP" });

  // What the post-import backfill and the prepare route run in the owner's request.
  report = await resolveInstrumentLinks({ prisma, providers, now: NOW, facts: await loadUserInstrumentFacts(prisma, owner) });
  const adminFacts = await loadUserInstrumentFacts(prisma, admin.vault);
  manual = await setManualMarketLink({ prisma, providers, actor: admin.user, instrumentId: ids.manual, input: { symbol: "MDRC.L" }, now: NOW, facts: adminFacts.get(ids.manual) });

  shared = new Map();
  for (const model of sharedModels()) {
    const rows = await prisma.$queryRawUnsafe<Array<{ row: string }>>(`SELECT row_to_json(t)::text AS row FROM "${model}" t`);
    shared.set(model, rows.map((r) => r.row));
  }
}, 60_000);

afterAll(async () => {
  await reset();
  await prisma.$disconnect();
});

/** Shared tables, minus the provider's own date-keyed series (closes and rates on every weekday). */
function sharedText(): string {
  return [...shared].filter(([model]) => model !== "MarketPrice" && model !== "FxRate").flatMap(([, rows]) => rows).join("\n");
}

describe("shared market data after resolution with real bars", () => {
  it("resolved the traded instrument with an FX cross-check, and returned the figures to the request (positive control)", () => {
    const result = report.results.find((entry) => entry.instrumentId === ids.traded)!;
    expect(result.status).toBe(MarketLinkStatus.RESOLVED);
    expect(result.priceCheck).toMatchObject({ anchors: 2, passed: true, currencyPath: "USD→GBP via ECB" });
    expect(result.candidates[0].detail).toContain("median ratio to close");
    const outOfRange = report.results.find((entry) => entry.instrumentId === ids.outOfRange)!;
    expect(outOfRange.candidates[0]).toMatchObject({ outcome: "no_bars_in_range", detail: expect.stringContaining("ledger activity") });
    expect(manual.priceCheck).toMatchObject({ anchors: 1, passed: true });
  });

  it("stores no cross-check figure in a shared row", () => {
    const text = sharedText();
    const figures = [report.results.find((entry) => entry.instrumentId === ids.traded)!.priceCheck!, manual.priceCheck!];
    for (const check of figures) {
      for (const value of [check.medianRatio, check.medianDeviation, check.maxDeviation]) {
        expect(value).toBeTruthy();
        expect(text).not.toContain(value!);
      }
    }
    for (const word of ["anchors", "withinBand", "medianRatio", "deviation", "ratio to close", "ledger activity", "ledger trades", "inferred from"]) expect(text).not.toContain(word);
  });

  it("stores no date a user's trades give, in any shared table but the provider's own daily series", () => {
    const text = sharedText();
    for (const date of USER_DATES) expect(text, date).not.toContain(date);
  });

  it("a link holds its status, listing, method, provider hints, a pass or fail flag, and fixed-text candidates", async () => {
    const links = await prisma.instrumentMarketLink.findMany({ where: { instrumentId: { in: Object.values(ids) } } });
    const byId = new Map(links.map((link) => [link.instrumentId, link]));
    expect(byId.get(ids.traded)).toMatchObject({ status: MarketLinkStatus.RESOLVED, method: "ledger_symbol", priceCheckPassed: true });
    expect(byId.get(ids.traded)!.candidates).toEqual([{ symbol: "MDRA", method: "ledger_symbol", outcome: "passed", detail: "price check passed" }]);
    expect(byId.get(ids.outOfRange)).toMatchObject({ status: MarketLinkStatus.UNRESOLVED, priceCheckPassed: null });
    expect((byId.get(ids.outOfRange)!.candidates as Array<{ outcome: string; detail: string }>)[0]).toEqual({
      symbol: "MDRB",
      method: "ledger_symbol",
      outcome: "no_bars_in_range",
      detail: "listing has closes 2021-12-02..2022-01-31"
    });
    expect(byId.get(ids.manual)).toMatchObject({ status: MarketLinkStatus.MANUAL, priceCheckPassed: true });
    // Review finding 2: no exact time a resolution in one user's request could set.
    for (const table of ["InstrumentMarketLink", "Instrument", "InstrumentAlias", "Institution"]) {
      for (const row of shared.get(table) ?? []) expect(row, table).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    }
    // Each link's dates: its need (1 January of the first trade year) and the day it was checked.
    for (const link of links) {
      expect(fromDbDate(link.neededFrom!)).toBe("2022-01-01");
      expect(link.checkedAt.toISOString().slice(0, 10)).toBe(TODAY);
    }
  });

  it("asked for exchange rates from the instrument's need, not from a trade's date", () => {
    expect(rates.calls.length).toBeGreaterThan(0);
    for (const call of rates.calls) expect(call.from < "2022-01-01").toBe(true);
    const audit = (shared.get("MarketDataFetch") ?? []).filter((row) => row.includes('"provider":"frankfurter"'));
    expect(audit.length).toBeGreaterThan(0);
  });
});
