/**
 * The cron path touches shared reference data only (docs/PRIVACY_MODEL.md "Rules for code" 6;
 * docs/PLAN.md WP3). The scheduled refresh runs through a Prisma client that records every
 * model operation and every raw SQL statement, inside transactions too, after a user's own
 * request has resolved and backfilled an instrument, so there is real work for the cron to do.
 */
import { PrismaClient, TransactionSource, TransactionType } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eachDay } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import { loadUserInstrumentFacts } from "@/lib/ledger/instrument-facts";
import { backfillNewInstruments, runScheduledMarketData } from "@/lib/market-data/jobs";
import { addNeeds, emptyNeeds, recordMarketDataNeeds } from "@/lib/market-data/needs";
import type { DailyBarsResult, MarketDataProviders, RawExchange } from "@/lib/market-data/providers/types";
import { resetReferenceData, SEEDED_BENCHMARKS } from "./helpers/reference-data";
import { seedAccount, seedTransaction } from "./helpers/ledger-seed";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl || new URL(testDatabaseUrl).pathname.replace(/^\//, "") !== "portfolytics_test") {
  throw new Error("TEST_DATABASE_URL must point to the portfolytics_test database");
}

const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });

/** Shared reference data: the only models the cron may touch. */
const SHARED_MODELS = new Set(["Institution", "Instrument", "InstrumentAlias", "MarketSymbol", "MarketPrice", "MarketSplit", "FxRate", "FxCurrencyNeed", "InstrumentMarketLink", "Benchmark", "MarketDataFetch"]);
/** Every other table: a user's rows or a user's preferences. */
const PRIVATE_TABLES = ["User", "Account", "RawPayload", "ImportBatch", "ImportRow", "Transaction", "BrokerSnapshotSet", "PositionSnapshot", "CashBalanceSnapshot", "ReconciliationRun", "ReconciliationItem", "UserInstrumentClassification", "UserAnalyticsSettings", "ValuationSnapshot"];

function raw(status: number, body: string): RawExchange {
  return { url: "https://fake.test/", status, body, startedAt: new Date(), durationMs: 1, attempts: 1 };
}

function weekdays(from: LocalDate, to: LocalDate): LocalDate[] {
  return [...eachDay(from, to)].filter((day) => ![0, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay()));
}

function fakeProviders(): MarketDataProviders {
  const series = new Map<string, { currency: string; close: string }>([["SYNQ", { currency: "USD", close: "40" }], ...SEEDED_BENCHMARKS.map((b) => [b.symbol, { currency: "GBp", close: "1000" }] as const)]);
  return {
    prices: {
      id: "yahoo",
      async fetchDaily(symbol, range): Promise<DailyBarsResult> {
        const entry = series.get(symbol);
        if (!entry) return { kind: "not_found", raw: raw(404, "{}") };
        const bars = weekdays(range.from, range.to).filter((d) => d <= "2024-03-01").map((date) => ({ date, adjustedClose: entry.close }));
        return { kind: "ok", symbol, meta: { currencyRaw: entry.currency, exchangeName: "FAKE", exchangeTimezone: "UTC", instrumentType: "EQUITY", firstTradeDate: null, regularSessionEnd: null }, bars, splits: [], raw: raw(200, JSON.stringify({ symbol, range })) };
      }
    },
    fx: {
      id: "frankfurter",
      async fetchRange(range, quotes) {
        const rates = weekdays(range.from, range.to).flatMap((date) => quotes.map((quote) => ({ date, quote, rate: "1.1" })));
        return { kind: "ok", base: "EUR", rates, raw: raw(200, "{}"), missingQuotes: [] };
      }
    },
    ids: { id: "openfigi", async map(jobs) { return { results: jobs.map(() => []), raw: [raw(200, "[]")] }; } }
  };
}

function sqlText(args: unknown): string {
  if (Array.isArray(args)) return args.map(sqlText).join(" ");
  if (args && typeof args === "object") {
    const value = args as { strings?: unknown; sql?: unknown };
    if (Array.isArray(value.strings)) return value.strings.join("?");
    if (typeof value.sql === "string") return value.sql;
    return Object.values(args).map(sqlText).join(" ");
  }
  return typeof args === "string" ? args : "";
}

/** A client that records the models and raw SQL every query touches. */
function recordingClient(base: PrismaClient) {
  const models = new Set<string>();
  const statements: string[] = [];
  const client = base.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, args, query }) {
          models.add(model);
          return query(args);
        }
      },
      async $queryRaw({ args, query }) {
        statements.push(sqlText(args));
        return query(args);
      },
      async $executeRaw({ args, query }) {
        statements.push(sqlText(args));
        return query(args);
      },
      async $queryRawUnsafe({ args, query }) {
        statements.push(sqlText(args));
        return query(args);
      },
      async $executeRawUnsafe({ args, query }) {
        statements.push(sqlText(args));
        return query(args);
      }
    }
  });
  return { client: client as unknown as PrismaClient, models, statements };
}

beforeAll(async () => {
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
  await prisma.institution.deleteMany();
  await resetReferenceData(prisma);
});

afterAll(async () => {
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
  await prisma.institution.deleteMany();
  await resetReferenceData(prisma);
  await prisma.$disconnect();
});

vi.spyOn(console, "log").mockImplementation(() => undefined);

describe("the market-data cron", () => {
  it("reads and writes shared reference data only", async () => {
    const { user, vault } = await createVaultUser(prisma, { email: "cron-privacy@example.test" });
    const institution = await prisma.institution.create({ data: { slug: "cron-privacy", name: "Cron Privacy Broker" } });
    const account = await seedAccount(prisma, vault, { institutionSlug: institution.slug, name: "Synthetic", currency: "GBP", durableKey: "cron-privacy" });
    const instrument = await prisma.instrument.create({ data: { name: "Synthetic Q", symbol: "SYNQ", exchange: "NASDAQ", currency: "USD" } });
    const tradeDate = new Date("2024-01-03T15:00:00Z");
    await seedTransaction(prisma, vault, { accountId: account.id, instrumentId: instrument.id, source: TransactionSource.MANUAL, type: TransactionType.BUY, tradeDate, currency: "USD", quantity: "10", price: "40", amount: "-400", dedupKey: "cron-privacy-1" });
    const needs = emptyNeeds();
    addNeeds(needs, { instrumentId: instrument.id, tradeDate, currencies: ["USD", "GBP"] });
    await recordMarketDataNeeds(prisma, needs);
    const providers = fakeProviders();

    // The user's own request resolves the instrument against the user's trades.
    const resolved = await backfillNewInstruments({ prisma, providers, now: () => new Date("2024-02-01T23:00:00Z"), clock: () => 0 }, await loadUserInstrumentFacts(prisma, vault));
    expect(resolved.status).toBe("COMPLETE");

    // A day later the cron refreshes, with no user key.
    const { client, models, statements } = recordingClient(prisma);
    const result = await runScheduledMarketData({ prisma: client, providers, now: () => new Date("2024-03-02T23:00:00Z"), clock: () => 0 });
    expect(result.refresh.status).toBe("COMPLETE");
    if (!("report" in result.refresh)) throw new Error("expected a report");
    expect(result.refresh.report.listingsFetched).toBe(5);
    expect(result.refresh.report.fx?.rowsWritten).toBeGreaterThan(0);

    expect(models.size).toBeGreaterThan(3);
    expect([...models].filter((model) => !SHARED_MODELS.has(model))).toEqual([]);
    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) {
      for (const table of PRIVATE_TABLES) expect(statement.includes(`"${table}"`), `${table} in ${statement.slice(0, 80)}`).toBe(false);
    }

    // The recorder sees private access when it happens (so the checks above can fail).
    await client.transaction.count({ where: { userId: user.id } });
    await client.$queryRaw`SELECT count(*) FROM "Account"`;
    expect(models.has("Transaction")).toBe(true);
    expect(statements.some((statement) => statement.includes('"Account"'))).toBe(true);
  });
});
