/**
 * Seeds valuation builds directly for the analytics integration tests: the user's
 * ValuationSnapshot (account-days, position-days, and issues, encoded exactly as a build
 * stores them), plus the ledger transactions the services read for inception, flow counts,
 * cash by currency, and holding detail. The helpers keep the shape of the predecessor's
 * row-by-row seeding: a "run" is one snapshot build, and every insert re-encodes it.
 */
import { randomUUID } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { AccountType, TransactionSource, type Prisma, type PrismaClient, type TransactionType } from "@prisma/client";
import type { PriceSource } from "@/lib/analytics/types";
import { D } from "@/lib/decimal";
import type { PortfolioDayRow, PositionDayRow } from "@/lib/valuation/engine";
import type { ValuationIssueRow } from "@/lib/valuation/issues";
import { encodeValuationSnapshot, type LiveFxUse, type LiveQuoteUse } from "@/lib/valuation/snapshot";
import { claimBuildLease, storeBuild } from "@/lib/valuation/snapshot-store";
import type { VaultContext } from "@/lib/vault/context";
import { seedAccount, seedTransactions, type TransactionSeed } from "./ledger-seed";
import { createVaultUser } from "./vault-user";

export type DayValues = Partial<{
  holdingsValue: string;
  cashValue: string;
  totalValue: string;
  deposits: string;
  withdrawals: string;
  externalFlow: string;
  dividends: string;
  interest: string;
  fees: string;
  fxEffect: string;
  realisedGain: string;
  costBasis: string;
  marketPricedValue: string;
  unpricedPositions: number;
}>;

export type PositionValues = {
  quantity: string;
  value: string;
  costBasis: string;
  price?: string | null;
  priceCurrency?: string | null;
  priceSource?: PriceSource;
  /** Session date of the close used; defaults to the row's own date when it has a price. */
  priceDate?: string | null;
  fxRate?: string | null;
  tradeCash?: string;
  income?: string;
  fees?: string;
  fxEffect?: string;
  realisedGain?: string;
  inKindFlow?: string;
};

export function dayList(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

export const dbDate = (d: string) => new Date(`${d}T00:00:00.000Z`);

type SeededBuild = {
  userId: string;
  vault: VaultContext;
  fromDate: string;
  toDate: string;
  latestPriceDate: string | null;
  timeZone: string;
  active: boolean;
  portfolioDays: PortfolioDayRow[];
  positionDays: PositionDayRow[];
  issues: ValuationIssueRow[];
  /** Set by `storeSummaryAsFormat4`: the summary is stored in format 4 with these additions. */
  format4?: SummaryFormat4;
};

/** What a WP31 build adds to its summary (format 4): its live quotes and rates, and stats. */
export type SummaryFormat4 = { liveQuotes?: LiveQuoteUse[]; liveFx?: LiveFxUse[]; stats?: Record<string, unknown> };

/**
 * Today's writer stores format 3; a WP31 build stores format 4. The summary is JSON text, raw
 * DEFLATE compressed (`snapshot.ts`), so the seed edits what the writer made, as a WP31 writer
 * would have written it.
 */
function asFormat4(summary: Buffer, extras: SummaryFormat4): Buffer {
  const value = JSON.parse(inflateRawSync(summary).toString("utf8")) as Record<string, unknown>;
  value.format = 4;
  if (extras.liveQuotes?.length) value.liveQuotes = extras.liveQuotes;
  if (extras.liveFx?.length) value.liveFx = extras.liveFx;
  if (extras.stats) value.stats = extras.stats;
  return deflateRawSync(Buffer.from(JSON.stringify(value), "utf8"));
}

/** Seeded builds by run id; each insert re-encodes and stores the user's snapshot. */
const seeded = new Map<string, SeededBuild>();

async function writeSnapshot(prisma: PrismaClient, runId: string) {
  const build = seeded.get(runId)!;
  if (!build.active) return;
  const blobs = encodeValuationSnapshot({
    fromDate: build.fromDate,
    toDate: build.toDate,
    latestPriceDate: build.latestPriceDate,
    portfolioDays: build.portfolioDays,
    positionDays: build.positionDays,
    issues: build.issues,
    stats: {} as never
  });
  if (build.format4) blobs.summary = asFormat4(blobs.summary, build.format4);
  // Stored through the snapshot store, sealed exactly as a build stores it.
  if (!(await claimBuildLease(prisma, build.userId, runId))) throw new Error("seeded snapshot: the build lease is held");
  const stored = await storeBuild(prisma, build.vault, {
    buildId: runId,
    engineVersion: 1,
    inputsHash: `hash-${build.userId}`,
    baseCurrency: "GBP",
    timeZone: build.timeZone,
    fromDate: dbDate(build.fromDate),
    toDate: dbDate(build.toDate),
    latestPriceDate: build.latestPriceDate ? dbDate(build.latestPriceDate) : null,
    buildStartedAt: new Date("2026-01-01T06:00:00.000Z"),
    builtAt: new Date("2026-01-01T06:00:05.000Z"),
    durationMs: 5000,
    computeMs: 1,
    blobs
  });
  if (!stored) throw new Error("seeded snapshot: not stored");
}

const dec = (value: string) => D(value);
const decOrNull = (value: string | null | undefined) => (value === null || value === undefined ? null : D(value));

/** Stores the seeded run's summary in format 4 (WP31) with these additions, from now on. */
export async function storeSummaryAsFormat4(prisma: PrismaClient, runId: string, extras: SummaryFormat4) {
  seeded.get(runId)!.format4 = extras;
  await writeSnapshot(prisma, runId);
}

/** Seeds valuation issues for a seeded run, in the order given (the engine's order). */
export async function insertIssues(prisma: PrismaClient, runId: string, issues: ValuationIssueRow[]) {
  seeded.get(runId)!.issues.push(...issues);
  await writeSnapshot(prisma, runId);
}

/** Starts a seeded build for the user; `activate: false` keeps it out of the user's snapshot. */
export async function createRun(prisma: PrismaClient, vault: VaultContext, opts: { fromDate: string; toDate: string; latestPriceDate?: string; activate?: boolean; timeZone?: string }) {
  const run = { id: randomUUID() };
  seeded.set(run.id, { userId: vault.userId, vault, fromDate: opts.fromDate, toDate: opts.toDate, latestPriceDate: opts.latestPriceDate ?? null, timeZone: opts.timeZone ?? "Europe/London", active: opts.activate !== false, portfolioDays: [], positionDays: [], issues: [] });
  await writeSnapshot(prisma, run.id);
  return run;
}

export async function insertPortfolioDays(prisma: PrismaClient, runId: string, userId: string, accountId: string, rows: Array<{ date: string } & DayValues>) {
  const data = rows.map((r) => ({
    runId,
    userId,
    accountId,
    date: dbDate(r.date),
    holdingsValue: r.holdingsValue ?? "0",
    cashValue: r.cashValue ?? "0",
    totalValue: r.totalValue ?? "0",
    deposits: r.deposits ?? "0",
    withdrawals: r.withdrawals ?? "0",
    externalFlow: r.externalFlow ?? "0",
    dividends: r.dividends ?? "0",
    interest: r.interest ?? "0",
    fees: r.fees ?? "0",
    fxEffect: r.fxEffect ?? "0",
    realisedGain: r.realisedGain ?? "0",
    costBasis: r.costBasis ?? "0",
    marketPricedValue: r.marketPricedValue ?? r.holdingsValue ?? "0",
    unpricedPositions: r.unpricedPositions ?? 0
  }));
  seeded.get(runId)!.portfolioDays.push(
    ...data.map((r) => ({
      accountId,
      date: r.date.toISOString().slice(0, 10),
      holdingsValue: dec(r.holdingsValue),
      cashValue: dec(r.cashValue),
      totalValue: dec(r.totalValue),
      deposits: dec(r.deposits),
      withdrawals: dec(r.withdrawals),
      externalFlow: dec(r.externalFlow),
      dividends: dec(r.dividends),
      interest: dec(r.interest),
      fees: dec(r.fees),
      fxEffect: dec(r.fxEffect),
      realisedGain: dec(r.realisedGain),
      costBasis: dec(r.costBasis),
      marketPricedValue: dec(r.marketPricedValue),
      unpricedPositions: r.unpricedPositions,
      otherCash: D(0)
    }))
  );
  await writeSnapshot(prisma, runId);
}

export async function insertPositionDays(
  prisma: PrismaClient,
  runId: string,
  userId: string,
  accountId: string,
  instrumentId: string,
  rows: Array<{ date: string } & PositionValues>
) {
  const data = rows.map((r) => ({
    runId,
    userId,
    accountId,
    instrumentId,
    date: dbDate(r.date),
    quantity: r.quantity,
    price: r.price === undefined ? null : r.price,
    priceCurrency: r.priceCurrency ?? (r.price ? "GBP" : null),
    priceDate: r.priceDate !== undefined ? (r.priceDate === null ? null : dbDate(r.priceDate)) : r.price ? dbDate(r.date) : null,
    priceSource: r.priceSource ?? "MARKET",
    fxRate: r.fxRate === undefined ? (r.price ? "1" : null) : r.fxRate,
    value: r.value,
    tradeCash: r.tradeCash ?? "0",
    income: r.income ?? "0",
    fees: r.fees ?? "0",
    fxEffect: r.fxEffect ?? "0",
    realisedGain: r.realisedGain ?? "0",
    costBasis: r.costBasis,
    inKindFlow: r.inKindFlow ?? "0"
  }));
  seeded.get(runId)!.positionDays.push(
    ...data.map((r) => ({
      accountId,
      instrumentId,
      date: r.date.toISOString().slice(0, 10),
      quantity: dec(r.quantity),
      price: decOrNull(r.price),
      priceCurrency: r.priceCurrency,
      priceDate: r.priceDate ? r.priceDate.toISOString().slice(0, 10) : null,
      priceSource: r.priceSource,
      fxRate: decOrNull(r.fxRate),
      value: dec(r.value),
      tradeCash: dec(r.tradeCash),
      income: dec(r.income),
      fees: dec(r.fees),
      fxEffect: dec(r.fxEffect),
      realisedGain: dec(r.realisedGain),
      costBasis: dec(r.costBasis),
      inKindFlow: dec(r.inKindFlow)
    }))
  );
  await writeSnapshot(prisma, runId);
}

export type TxSpec = {
  accountId: string;
  type: TransactionType;
  date: string; // London calendar day; stored at 12:00 UTC
  amount: string;
  currency?: string;
  instrumentId?: string | null;
  quantity?: string | null;
  price?: string | null;
  fees?: string;
};

export async function insertTransactions(prisma: PrismaClient, vault: VaultContext, txs: TxSpec[]) {
  await seedTransactions(
    prisma,
    vault,
    txs.map((t, i) => ({
      accountId: t.accountId,
      instrumentId: t.instrumentId ?? null,
      source: TransactionSource.MANUAL,
      type: t.type,
      tradeDate: new Date(`${t.date}T12:00:00.000Z`),
      currency: t.currency ?? "GBP",
      quantity: t.quantity ?? null,
      price: t.price ?? null,
      amount: t.amount,
      fees: t.fees ?? "0",
      dedupKey: `seed-${t.accountId}-${i}`
    }))
  );
}

const LATENCY_START = "2019-01-01";
export const LATENCY_END = "2026-11-20";
const ACCOUNTS = 7;
const POSITIONS = 3;
const INSTRUMENTS = 20;

const dayIndex = (d: string) => Math.round((Date.parse(`${d}T00:00:00Z`) - Date.parse(`${LATENCY_START}T00:00:00Z`)) / 86_400_000);
const pence = (p: number) => (p / 100).toFixed(2);
const priceP = (i: number, t: number) => 10000 + Math.round(3000 * Math.sin(t / 40 + i)) + 3 * t + i * 500;

/**
 * A large synthetic build for latency checks: seven accounts × about 2,800 days, three
 * positions each (about 54,000 position-days), monthly deposits and purchases, quarterly
 * dividends, and some closed positions. Prices are a deterministic wave in whole pence, so
 * every row is exactly consistent.
 */
export async function seedLatencyPortfolio(prisma: PrismaClient) {
  const { user, vault } = await createVaultUser(prisma, { email: "analytics-latency@example.test" });
  const institution = await prisma.institution.create({ data: { slug: "latency-broker", name: "Latency Broker" } });
  const instruments = await Promise.all(
    Array.from({ length: INSTRUMENTS }, (_, i) => prisma.instrument.create({ data: { name: `Latency Instrument ${i}`, symbol: `LAT${i}.L`, currency: "GBP" } }))
  );
  const run = await createRun(prisma, vault, { fromDate: LATENCY_START, toDate: LATENCY_END, latestPriceDate: LATENCY_END });
  let sampleAccount = "";
  const days = dayList(LATENCY_START, LATENCY_END);
  const portfolioRows: Array<{ accountId: string; date: Date; unpricedPositions: number } & Record<"holdingsValue" | "cashValue" | "totalValue" | "deposits" | "withdrawals" | "externalFlow" | "dividends" | "interest" | "fees" | "fxEffect" | "realisedGain" | "costBasis" | "marketPricedValue", string> & { runId: string; userId: string }> = [];
  const positionRows: Array<{ runId: string; userId: string; accountId: string; instrumentId: string; date: Date; price: string | null; priceCurrency: string | null; priceDate: Date | null; priceSource: PriceSource; fxRate: string | null } & Record<"quantity" | "value" | "tradeCash" | "income" | "fees" | "fxEffect" | "realisedGain" | "costBasis" | "inKindFlow", string>> = [];
  const txRows: TransactionSeed[] = [];
  for (let k = 0; k < ACCOUNTS; k++) {
    const account = await seedAccount(prisma, vault, { institutionSlug: institution.slug, name: `Latency ${k}`, accountType: k % 2 ? AccountType.GIA : AccountType.ISA, currency: "GBP", durableKey: `latency-${k}` });
    if (k === 0) sampleAccount = account.id;
    const accountStart = 30 * k;
    let cash = 0;
    const qty = new Array(POSITIONS).fill(0);
    const cost = new Array(POSITIONS).fill(0);
    let tx = 0;
    const addTx = (date: string, type: TransactionSeed["type"], amountP: number, instrumentId?: string, quantity?: number) =>
      txRows.push({
        accountId: account.id,
        instrumentId: instrumentId ?? null,
        source: "MANUAL",
        type,
        tradeDate: new Date(`${date}T12:00:00.000Z`),
        currency: "GBP",
        quantity: quantity === undefined ? null : String(quantity),
        amount: pence(amountP),
        dedupKey: `latency-${k}-${tx++}`
      });
    for (const date of days) {
      const t = dayIndex(date);
      if (t < accountStart) continue;
      let deposits = 0;
      let dividends = 0;
      let realised = 0;
      if (t === accountStart) deposits += 2_000_000;
      else if (date.endsWith("-01")) deposits += 300_000;
      if (deposits) {
        cash += deposits;
        addTx(date, "DEPOSIT", deposits);
      }
      let holdings = 0;
      let costTotal = 0;
      for (let j = 0; j < POSITIONS; j++) {
        const i = (k * 3 + j) % INSTRUMENTS;
        const start = accountStart + j * 7;
        const closeAt = k % 2 === 0 && j === POSITIONS - 1 ? start + 730 : Infinity;
        const price = priceP(i, t);
        let tradeCash = 0;
        let income = 0;
        let realisedGain = 0;
        if (t === start) {
          qty[j] += 100;
          tradeCash -= 100 * price;
        } else if (t > start && t < closeAt && date.endsWith("-01")) {
          qty[j] += 10;
          tradeCash -= 10 * price;
        } else if (t === closeAt && qty[j] > 0) {
          tradeCash += qty[j] * price;
          realisedGain = qty[j] * price - cost[j];
          addTx(date, "SELL", qty[j] * price, instruments[i].id, -qty[j]);
          qty[j] = 0;
          cost[j] = 0;
        }
        if (tradeCash < 0) {
          cost[j] -= tradeCash;
          addTx(date, "BUY", tradeCash, instruments[i].id, -tradeCash / price);
        }
        if (j === 0 && qty[j] > 0 && /-(01|04|07|10)-15$/.test(date)) {
          income = qty[j] * 20;
          addTx(date, "DIVIDEND", income, instruments[i].id);
        }
        cash += tradeCash + income;
        dividends += income;
        realised += realisedGain;
        const active = qty[j] !== 0 || tradeCash !== 0 || income !== 0;
        if (t >= start && active) {
          positionRows.push({
            runId: run.id,
            userId: user.id,
            accountId: account.id,
            instrumentId: instruments[i].id,
            date: dbDate(date),
            quantity: String(qty[j]),
            price: pence(price),
            priceCurrency: "GBP",
            priceDate: dbDate(date),
            priceSource: "MARKET",
            fxRate: "1",
            value: pence(qty[j] * price),
            tradeCash: pence(tradeCash),
            income: pence(income),
            fees: "0",
            fxEffect: "0",
            realisedGain: pence(realisedGain),
            costBasis: pence(cost[j]),
            inKindFlow: "0"
          });
        }
        holdings += qty[j] * price;
        costTotal += cost[j];
      }
      portfolioRows.push({
        runId: run.id,
        userId: user.id,
        accountId: account.id,
        date: dbDate(date),
        holdingsValue: pence(holdings),
        cashValue: pence(cash),
        totalValue: pence(holdings + cash),
        deposits: pence(deposits),
        withdrawals: "0",
        externalFlow: pence(deposits),
        dividends: pence(dividends),
        interest: "0",
        fees: "0",
        fxEffect: "0",
        realisedGain: pence(realised),
        costBasis: pence(costTotal),
        marketPricedValue: pence(holdings),
        unpricedPositions: 0
      });
    }
  }
  const build = seeded.get(run.id)!;
  const day = (d: Date | string) => (d instanceof Date ? d.toISOString().slice(0, 10) : d.slice(0, 10));
  const s = (v: unknown) => dec(String(v));
  build.portfolioDays = portfolioRows.map((r) => ({
    accountId: r.accountId as string,
    date: day(r.date),
    holdingsValue: s(r.holdingsValue), cashValue: s(r.cashValue), totalValue: s(r.totalValue), deposits: s(r.deposits), withdrawals: s(r.withdrawals),
    externalFlow: s(r.externalFlow), dividends: s(r.dividends), interest: s(r.interest), fees: s(r.fees), fxEffect: s(r.fxEffect),
    realisedGain: s(r.realisedGain), costBasis: s(r.costBasis), marketPricedValue: s(r.marketPricedValue), unpricedPositions: r.unpricedPositions ?? 0, otherCash: D(0)
  }));
  build.positionDays = positionRows.map((r) => ({
    accountId: r.accountId as string,
    instrumentId: r.instrumentId as string,
    date: day(r.date),
    quantity: s(r.quantity), price: decOrNull(r.price as string | null), priceCurrency: r.priceCurrency ?? null,
    priceDate: r.priceDate ? day(r.priceDate as Date) : null, priceSource: r.priceSource, fxRate: decOrNull(r.fxRate as string | null),
    value: s(r.value), tradeCash: s(r.tradeCash), income: s(r.income), fees: s(r.fees), fxEffect: s(r.fxEffect),
    realisedGain: s(r.realisedGain), costBasis: s(r.costBasis), inKindFlow: s(r.inKindFlow)
  }));
  await writeSnapshot(prisma, run.id);
  await seedTransactions(prisma, vault, txRows);
  return { userId: user.id, vault, sampleAccount, sampleInstrument: instruments[0].id, portfolioDays: portfolioRows.length, positionDays: positionRows.length, transactions: txRows.length };
}

