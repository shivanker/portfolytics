/**
 * TEMPORARY (WP3 transition): proves the decoded snapshot equals the valuation tables it
 * replaces, row for row and field for field, on builds with several accounts, currencies,
 * pence, splits, an unpriced position, and issues. Deleted with the tables.
 */
import { PrismaClient, TransactionSource, type TransactionType } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fromDbDate, toDbDate } from "@/lib/analytics/dates";
import { D } from "@/lib/decimal";
import { rebuildValuation } from "@/lib/valuation/persist";
import { decodeAllRows } from "@/lib/valuation/snapshot";
import { resetReferenceData } from "./helpers/reference-data";

const prisma = new PrismaClient({ datasourceUrl: process.env.TEST_DATABASE_URL });
const NOW = new Date("2024-02-20T12:00:00.000Z");

async function reset() {
  await prisma.user.deleteMany();
  await prisma.instrument.deleteMany();
  await prisma.institution.deleteMany();
  await resetReferenceData(prisma);
}

beforeAll(reset);
afterAll(async () => {
  await reset();
  await prisma.$disconnect();
});

let n = 0;
async function tx(userId: string, accountId: string, type: TransactionType, at: string, amount: string, extra: Partial<{ instrumentId: string; currency: string; quantity: string; price: string; fxRate: string; fees: string }> = {}) {
  n += 1;
  await prisma.transaction.create({
    data: {
      userId,
      accountId,
      type,
      source: TransactionSource.MANUAL,
      tradeDate: new Date(at),
      amount,
      currency: extra.currency ?? "GBP",
      instrumentId: extra.instrumentId ?? null,
      quantity: extra.quantity ?? null,
      price: extra.price ?? null,
      fxRate: extra.fxRate ?? null,
      fees: extra.fees ?? "0",
      dedupKey: `eq-${n}`
    }
  });
}

describe("WP3 transition: snapshot equals the valuation tables", () => {
  it("matches every row and field", async () => {
    const user = await prisma.user.create({ data: { email: "eq@example.test", passwordHash: "x" } });
    const t212 = await prisma.institution.create({ data: { slug: "trading212", name: "Trading 212" } });
    const other = await prisma.institution.create({ data: { slug: "other-broker", name: "Other" } });
    const isa = await prisma.account.create({ data: { userId: user.id, institutionId: t212.id, name: "ISA", currency: "GBP", accountType: "ISA", durableKey: "isa" } });
    const gia = await prisma.account.create({ data: { userId: user.id, institutionId: other.id, name: "GIA", currency: "USD", accountType: "GIA", durableKey: "gia" } });
    const xyz = await prisma.instrument.create({ data: { name: "XYZ", symbol: "XYZ", currency: "USD" } });
    const fund = await prisma.instrument.create({ data: { name: "Fund", symbol: "FND", currency: "GBX" } });
    const gift = await prisma.instrument.create({ data: { name: "Gift", symbol: "GFT", currency: "GBP" } });
    await prisma.marketSymbol.create({ data: { id: "eq-xyz", provider: "yahoo", symbol: "XYZ", quoteCurrency: "USD" } });
    const closes: Record<string, string> = { "2024-01-02": "100.123456789", "2024-01-03": "110", "2024-01-04": "56.3333333333", "2024-01-05": "57", "2024-01-08": "60", "2024-02-01": "61.5" };
    await prisma.marketPrice.createMany({ data: Object.entries(closes).map(([date, close]) => ({ marketSymbolId: "eq-xyz", date: toDbDate(date), close, fetchedAt: new Date() })) });
    await prisma.marketSplit.create({ data: { marketSymbolId: "eq-xyz", exDate: toDbDate("2024-01-04"), numerator: "2", denominator: "1" } });
    await prisma.instrumentMarketLink.create({ data: { instrumentId: xyz.id, marketSymbolId: "eq-xyz", status: "RESOLVED", method: "manual", candidates: [], checkedAt: new Date() } });
    await prisma.instrumentMarketLink.create({ data: { instrumentId: gift.id, marketSymbolId: null, status: "NO_MARKET_DATA", method: "manual", candidates: [], checkedAt: new Date() } });
    for (const [date, usd] of [["2024-01-02", "1.25"], ["2024-01-03", "1.1"], ["2024-01-08", "1.2"], ["2024-02-01", "1.17"]]) {
      await prisma.fxRate.createMany({ data: [{ source: "frankfurter-ecb", base: "EUR", quote: "GBP", date: toDbDate(date), rate: "0.86", fetchedAt: new Date() }, { source: "frankfurter-ecb", base: "EUR", quote: "USD", date: toDbDate(date), rate: usd, fetchedAt: new Date() }] });
    }
    await tx(user.id, isa.id, "DEPOSIT", "2024-01-02T09:00:00Z", "10000");
    await tx(user.id, isa.id, "BUY", "2024-01-02T10:00:00Z", "-1000.37", { instrumentId: xyz.id, currency: "USD", quantity: "10", price: "100", fxRate: "1.2537", fees: "0.37" });
    await tx(user.id, isa.id, "SPLIT", "2024-01-04T08:00:00Z", "0", { instrumentId: xyz.id, currency: "USD", quantity: "10" });
    await tx(user.id, isa.id, "DIVIDEND", "2024-01-05T12:00:00Z", "2.20", { instrumentId: xyz.id, currency: "USD", fxRate: "1.10" });
    await tx(user.id, isa.id, "SELL", "2024-01-08T12:00:00Z", "600", { instrumentId: xyz.id, currency: "USD", quantity: "-10", price: "60", fxRate: "1.20" });
    await tx(user.id, isa.id, "BUY", "2024-01-09T12:00:00Z", "-5000", { instrumentId: fund.id, currency: "GBX", quantity: "10", price: "500" });
    await tx(user.id, isa.id, "TRANSFER_IN", "2024-01-10T12:00:00Z", "0", { instrumentId: gift.id, quantity: "3" });
    await tx(user.id, gia.id, "DEPOSIT", "2024-01-03T12:00:00Z", "333.333333", { currency: "USD" });
    await tx(user.id, gia.id, "BUY", "2024-01-03T13:00:00Z", "-110", { instrumentId: xyz.id, currency: "USD", quantity: "1", price: "110" });
    await tx(user.id, gia.id, "INTEREST", "2024-01-31T12:00:00Z", "0.0123456789", { currency: "USD" });
    await tx(user.id, gia.id, "FEE", "2024-02-02T12:00:00Z", "-1.5", { currency: "USD" });

    const built = await rebuildValuation(prisma, user.id, { now: NOW });
    expect(built.status).toBe("BUILT");
    const row = await prisma.valuationSnapshot.findUniqueOrThrow({ where: { userId: user.id } });
    expect(row.buildId).toBe(built.runId);
    const decoded = decodeAllRows({ summary: Buffer.from(row.summary!), accountDays: Buffer.from(row.accountDays!), positionDays: Buffer.from(row.positionDays!) });

    const days = await prisma.portfolioDay.findMany({ where: { runId: built.runId } });
    const positions = await prisma.positionDay.findMany({ where: { runId: built.runId } });
    const issues = await prisma.valuationIssue.findMany({ where: { runId: built.runId }, orderBy: { id: "asc" } });
    const run = await prisma.valuationRun.findUniqueOrThrow({ where: { id: built.runId } });
    expect(days.length).toBeGreaterThan(40);
    expect(positions.length).toBeGreaterThan(40);
    expect(decoded.portfolioDays).toHaveLength(days.length);
    expect(decoded.positionDays).toHaveLength(positions.length);

    const text = (v: unknown) => (v === null || v === undefined ? null : D(v.toString()).toFixed());
    const dayKey = (a: string, d: string) => `${a}|${d}`;
    const storedDays = new Map(days.map((d) => [dayKey(d.accountId, fromDbDate(d.date)), d]));
    const dayFields = ["holdingsValue", "cashValue", "totalValue", "deposits", "withdrawals", "externalFlow", "dividends", "interest", "fees", "fxEffect", "realisedGain", "costBasis", "marketPricedValue"] as const;
    for (const d of decoded.portfolioDays) {
      const s = storedDays.get(dayKey(d.accountId, d.date))!;
      expect(s).toBeDefined();
      for (const f of dayFields) expect([f, text(d[f])]).toEqual([f, text(s[f])]);
      expect(d.unpricedPositions).toBe(s.unpricedPositions);
    }
    const storedPositions = new Map(positions.map((p) => [`${p.accountId}|${p.instrumentId}|${fromDbDate(p.date)}`, p]));
    const posFields = ["quantity", "value", "tradeCash", "income", "fees", "fxEffect", "realisedGain", "costBasis", "inKindFlow", "price", "fxRate"] as const;
    const sources = new Set<string>();
    for (const p of decoded.positionDays) {
      const s = storedPositions.get(`${p.accountId}|${p.instrumentId}|${p.date}`)!;
      expect(s).toBeDefined();
      for (const f of posFields) expect([f, text(p[f])]).toEqual([f, text(s[f])]);
      expect([p.priceCurrency, p.priceDate, p.priceSource]).toEqual([s.priceCurrency, s.priceDate ? fromDbDate(s.priceDate) : null, s.priceSource]);
      sources.add(p.priceSource);
    }
    expect(sources.size).toBeGreaterThanOrEqual(3);
    expect(decoded.summary.issues.length).toBe(issues.length);
    expect(issues.length).toBeGreaterThan(0);
    decoded.summary.issues.forEach((issue, i) => {
      const s = issues[i];
      expect({ ...issue }).toEqual({ kind: s.kind, severity: s.severity, accountId: s.accountId, instrumentId: s.instrumentId, date: s.date ? fromDbDate(s.date) : null, detail: s.detail });
    });
    const { timings, ...stats } = run.stats as Record<string, unknown>;
    expect(timings).toBeDefined();
    expect(decoded.summary.stats).toEqual(stats);
    expect([decoded.summary.fromDate, decoded.summary.toDate, decoded.summary.latestPriceDate]).toEqual([
      run.fromDate ? fromDbDate(run.fromDate) : null,
      fromDbDate(run.toDate!),
      run.latestPriceDate ? fromDbDate(run.latestPriceDate) : null
    ]);
  });
});
