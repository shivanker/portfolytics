/**
 * TEMPORARY (WP3 transition): every analytics reader over the snapshot returns exactly what
 * its SQL predecessor returned over the valuation tables, on the large latency portfolio and
 * on an engine-built portfolio with several currencies, an unpriced position, and closed
 * positions, for several scopes, dates, and windows. Deleted with the SQL readers.
 */
import { Prisma, PrismaClient, TransactionSource, type TransactionType } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", async () => {
  const { PrismaClient: Client } = await import("@prisma/client");
  return { prisma: new Client({ datasourceUrl: process.env.TEST_DATABASE_URL }) };
});

import { addDays, fromDbDate, toDbDate } from "@/lib/analytics/dates";
import { analyticsDeps } from "@/lib/analytics/services/deps";
import * as fresh from "@/lib/analytics/services/load";
import * as legacy from "@/lib/analytics/services/load-sql";
import { resolveAnalyticsContext, type AnalyticsContext } from "@/lib/analytics/services/query";
import type { AnalyticsQueryInput, LocalDate } from "@/lib/analytics/types";
import { Decimal } from "@/lib/decimal";
import { prisma } from "@/lib/prisma";
import { rebuildValuation } from "@/lib/valuation/persist";
import { seedLatencyPortfolio } from "./helpers/analytics-seed";
import { resetReferenceData } from "./helpers/reference-data";

const local = prisma as unknown as PrismaClient;

async function reset() {
  await local.user.deleteMany();
  await local.instrument.deleteMany();
  await local.institution.deleteMany();
  await resetReferenceData(local);
}

function norm(value: unknown): unknown {
  if (Decimal.isDecimal(value)) return `D:${(value as Decimal).toFixed()}`;
  if (value instanceof Map) return [...value.entries()].map(([k, v]) => [k, norm(v)]).sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1));
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(norm);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, norm(v)]));
  return value;
}

/** Keeps Map order (for readers whose iteration order is meaningful). */
function ordered(value: Map<string, unknown>): unknown {
  return [...value.entries()].map(([k, v]) => [k, norm(v)]);
}

async function contexts(userId: string, input: AnalyticsQueryInput): Promise<{ a: AnalyticsContext; b: AnalyticsContext }> {
  const deps = {
    ...analyticsDeps(),
    prisma,
    getValuationState: async (db: PrismaClient, id: string) => {
      const state = await db.valuationState.findUnique({ where: { userId: id }, include: { activeRun: true } });
      const run = state?.activeRun ?? null;
      return { activeRun: run, currentHash: run?.inputsHash ?? "", isCurrent: run !== null, running: false };
    }
  };
  return { a: await resolveAnalyticsContext(userId, input, deps), b: await resolveAnalyticsContext(userId, input, deps) };
}

async function legacyInstrumentDays(ctx: AnalyticsContext, instrumentId: string, end: LocalDate) {
  const rows = await ctx.prisma.$queryRaw<Array<{ accountId: string; date: Date; quantity: string; value: string; cost: string; trade_cash: string; income: string; in_kind: string; price: string | null; priceCurrency: string | null; priceSource: string; fx_rate: string | null }>>(Prisma.sql`
    SELECT "accountId", "date", quantity::text AS quantity, value::text AS value, "costBasis"::text AS cost, "tradeCash"::text AS trade_cash,
      income::text AS income, "inKindFlow"::text AS in_kind, price::text AS price, "priceCurrency", "priceSource", "fxRate"::text AS fx_rate
    FROM "PositionDay"
    WHERE "runId" = ${ctx.run!.id} AND "userId" = ${ctx.userId} AND "instrumentId" = ${instrumentId}
      AND "accountId" IN (${Prisma.join(ctx.query.accountIds)}) AND "date" <= ${end}::date
    ORDER BY "date", "accountId"`);
  return rows.map((r) => [r.accountId, fromDbDate(r.date), new Decimal(r.quantity).toFixed(), new Decimal(r.value).toFixed(), new Decimal(r.cost).toFixed(), new Decimal(r.trade_cash).toFixed(), new Decimal(r.income).toFixed(), new Decimal(r.in_kind).toFixed(), r.price === null ? null : new Decimal(r.price).toFixed(), r.priceCurrency, r.priceSource, r.fx_rate === null ? null : new Decimal(r.fx_rate).toFixed()]);
}

async function compareAll(userId: string, input: AnalyticsQueryInput, dates: LocalDate[], windows: Array<[LocalDate, LocalDate]>) {
  const { a, b } = await contexts(userId, input);
  expect(a.query.accountIds).toEqual(b.query.accountIds);
  expect(norm(await fresh.loadScopeSeries(b))).toEqual(norm(await legacy.loadScopeSeries(a)));
  expect(norm(await fresh.loadFlagEstimates(b))).toEqual(norm(await legacy.loadFlagEstimates(a)));
  expect(ordered(await fresh.loadAccountSeries(b))).toEqual(ordered(await legacy.loadAccountSeries(a)));
  expect(norm(await fresh.loadAccountCashAt(b, dates))).toEqual(norm(await legacy.loadAccountCashAt(a, dates)));
  expect(norm(await fresh.loadFlowEntries(b))).toEqual(norm(await legacy.loadFlowEntries(a)));
  const tracksA = await legacy.loadPositionTracks(a);
  expect(ordered(await fresh.loadPositionTracks(b))).toEqual(ordered(tracksA));
  expect(norm(await fresh.loadSnapshots(b, dates))).toEqual(norm(await legacy.loadSnapshots(a, dates)));
  const someInstruments = [...new Set([...tracksA.values()].map((t) => t.instrumentId))].slice(0, 2);
  expect(norm(await fresh.loadSnapshots(b, dates, someInstruments))).toEqual(norm(await legacy.loadSnapshots(a, dates, someInstruments)));
  for (const [start, end] of windows) {
    expect(norm(await fresh.loadWindowEstimates(b, start, end))).toEqual(norm(await legacy.loadWindowEstimates(a, start, end)));
  }
  expect(norm(await fresh.loadLedger(b))).toEqual(norm(await legacy.loadLedger(a)));
  for (const instrumentId of someInstruments) {
    for (const end of [dates[dates.length - 1], dates[0]]) {
      const freshDays = (await fresh.loadInstrumentDays(b, instrumentId, end)).map((r) => [r.accountId, r.date, r.quantity.toFixed(), r.value.toFixed(), r.costBasis.toFixed(), r.tradeCash.toFixed(), r.income.toFixed(), r.inKindFlow.toFixed(), r.price?.toFixed() ?? null, r.priceCurrency, r.priceSource, r.fxRate?.toFixed() ?? null]);
      expect(freshDays).toEqual(await legacyInstrumentDays(a, instrumentId, end));
    }
  }
  return { tracks: tracksA.size };
}

let n = 0;
async function tx(userId: string, accountId: string, type: TransactionType, at: string, amount: string, extra: Partial<{ instrumentId: string; currency: string; quantity: string; price: string; fxRate: string; fees: string }> = {}) {
  n += 1;
  await local.transaction.create({
    data: { userId, accountId, type, source: TransactionSource.MANUAL, tradeDate: new Date(at), amount, currency: extra.currency ?? "GBP", instrumentId: extra.instrumentId ?? null, quantity: extra.quantity ?? null, price: extra.price ?? null, fxRate: extra.fxRate ?? null, fees: extra.fees ?? "0", dedupKey: `rq-${n}` }
  });
}

beforeAll(reset, 120_000);
afterAll(async () => {
  await reset();
  await local.$disconnect();
});

describe("WP3 transition: snapshot readers equal the SQL readers", () => {
  it("on the latency portfolio", async () => {
    const seeded = await seedLatencyPortfolio(local);
    const accounts = (await local.account.findMany({ where: { userId: seeded.userId }, orderBy: { durableKey: "asc" } })).map((a) => a.id);
    const dates: LocalDate[] = ["2019-01-15", "2020-02-29", "2021-06-30", "2023-12-31", "2026-11-19", "2026-11-20"];
    const windows: Array<[LocalDate, LocalDate]> = [["2019-01-01", "2026-11-20"], ["2025-11-21", "2026-11-20"], ["2021-02-01", "2021-02-28"], ["2020-03-01", "2022-06-30"]];
    const all = await compareAll(seeded.userId, {}, dates, windows);
    expect(all.tracks).toBeGreaterThan(15);
    await compareAll(seeded.userId, { accounts: { accountIds: [accounts[0]] } }, dates, windows);
    await compareAll(seeded.userId, { accounts: { accountIds: [accounts[1], accounts[4]] } }, dates, windows);
    await compareAll(seeded.userId, { accounts: { wrapper: "GIA" } }, dates, windows);
  }, 300_000);

  it("on an engine-built portfolio", async () => {
    await reset();
    const user = await local.user.create({ data: { email: "rq@example.test", passwordHash: "x" } });
    const t212 = await local.institution.create({ data: { slug: "trading212", name: "Trading 212" } });
    const other = await local.institution.create({ data: { slug: "other-broker", name: "Other" } });
    const isa = await local.account.create({ data: { userId: user.id, institutionId: t212.id, name: "ISA", currency: "GBP", accountType: "ISA", durableKey: "isa" } });
    const gia = await local.account.create({ data: { userId: user.id, institutionId: other.id, name: "GIA", currency: "USD", accountType: "GIA", durableKey: "gia" } });
    const xyz = await local.instrument.create({ data: { name: "XYZ", symbol: "XYZ", currency: "USD" } });
    const fund = await local.instrument.create({ data: { name: "Fund", symbol: "FND", currency: "GBX" } });
    const gift = await local.instrument.create({ data: { name: "Gift", symbol: "GFT", currency: "GBP" } });
    await local.marketSymbol.create({ data: { id: "rq-xyz", provider: "yahoo", symbol: "XYZ", quoteCurrency: "USD" } });
    const closes: Record<string, string> = { "2024-01-02": "100.123456789", "2024-01-03": "110", "2024-01-04": "56.3333333333", "2024-01-05": "57", "2024-01-08": "60", "2024-02-01": "61.5" };
    await local.marketPrice.createMany({ data: Object.entries(closes).map(([date, close]) => ({ marketSymbolId: "rq-xyz", date: toDbDate(date), close, fetchedAt: new Date() })) });
    await local.marketSplit.create({ data: { marketSymbolId: "rq-xyz", exDate: toDbDate("2024-01-04"), numerator: "2", denominator: "1" } });
    await local.instrumentMarketLink.create({ data: { instrumentId: xyz.id, marketSymbolId: "rq-xyz", status: "RESOLVED", method: "manual", candidates: [], checkedAt: new Date() } });
    await local.instrumentMarketLink.create({ data: { instrumentId: gift.id, marketSymbolId: null, status: "NO_MARKET_DATA", method: "manual", candidates: [], checkedAt: new Date() } });
    for (const [date, usd] of [["2024-01-02", "1.25"], ["2024-01-03", "1.1"], ["2024-01-08", "1.2"], ["2024-02-01", "1.17"]]) {
      await local.fxRate.createMany({ data: [{ source: "frankfurter-ecb", base: "EUR", quote: "GBP", date: toDbDate(date), rate: "0.86", fetchedAt: new Date() }, { source: "frankfurter-ecb", base: "EUR", quote: "USD", date: toDbDate(date), rate: usd, fetchedAt: new Date() }] });
    }
    await tx(user.id, isa.id, "DEPOSIT", "2024-01-02T09:00:00Z", "10000");
    await tx(user.id, isa.id, "BUY", "2024-01-02T10:00:00Z", "-1000.37", { instrumentId: xyz.id, currency: "USD", quantity: "10", price: "100", fxRate: "1.2537", fees: "0.37" });
    await tx(user.id, isa.id, "SPLIT", "2024-01-04T08:00:00Z", "0", { instrumentId: xyz.id, currency: "USD", quantity: "10" });
    await tx(user.id, isa.id, "DIVIDEND", "2024-01-05T12:00:00Z", "2.20", { instrumentId: xyz.id, currency: "USD", fxRate: "1.10" });
    await tx(user.id, isa.id, "SELL", "2024-01-08T12:00:00Z", "600", { instrumentId: xyz.id, currency: "USD", quantity: "-10", price: "60", fxRate: "1.20" });
    await tx(user.id, isa.id, "BUY", "2024-01-08T13:00:00Z", "-300", { instrumentId: xyz.id, currency: "USD", quantity: "5", price: "60", fxRate: "1.20" });
    await tx(user.id, isa.id, "BUY", "2024-01-09T12:00:00Z", "-5000", { instrumentId: fund.id, currency: "GBX", quantity: "10", price: "500" });
    await tx(user.id, isa.id, "SELL", "2024-01-20T12:00:00Z", "5100", { instrumentId: fund.id, currency: "GBX", quantity: "-10", price: "510" });
    await tx(user.id, isa.id, "TRANSFER_IN", "2024-01-10T12:00:00Z", "0", { instrumentId: gift.id, quantity: "3" });
    await tx(user.id, isa.id, "WITHDRAWAL", "2024-01-25T12:00:00Z", "-50");
    await tx(user.id, gia.id, "DEPOSIT", "2024-01-03T12:00:00Z", "333.333333", { currency: "USD" });
    await tx(user.id, gia.id, "BUY", "2024-01-03T13:00:00Z", "-110", { instrumentId: xyz.id, currency: "USD", quantity: "1", price: "110" });
    await tx(user.id, gia.id, "INTEREST", "2024-01-31T12:00:00Z", "0.0123456789", { currency: "USD" });
    await tx(user.id, gia.id, "FEE", "2024-02-02T12:00:00Z", "-1.5", { currency: "USD" });
    expect((await rebuildValuation(local, user.id, { now: new Date("2024-02-20T12:00:00.000Z") })).status).toBe("BUILT");
    const dates: LocalDate[] = ["2024-01-02", "2024-01-08", "2024-01-15", "2024-01-31", "2024-02-20"];
    const windows: Array<[LocalDate, LocalDate]> = [["2024-01-02", "2024-02-20"], ["2024-01-05", "2024-01-20"], [addDays("2024-02-20", -9), "2024-02-20"]];
    const all = await compareAll(user.id, {}, dates, windows);
    expect(all.tracks).toBeGreaterThanOrEqual(4);
    await compareAll(user.id, { accounts: { accountIds: [isa.id] } }, dates, windows);
    await compareAll(user.id, { accounts: { accountIds: [gia.id] } }, dates, windows);
  });
});
