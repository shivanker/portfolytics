/**
 * What market data needs to know about the ledger, read server-side only: which instruments
 * appear in transactions and over which dates, their priced trades (for the cross-check),
 * and which are held now. None of it is sent to a provider; requests carry only tickers,
 * identifiers, and date ranges.
 */
import { TransactionType, type PrismaClient } from "@prisma/client";
import { getLedgerHoldings } from "@/lib/ledger/holdings";
import type { Db } from "@/lib/market-data/store";

export type PricedTrade = { tradeDate: Date; price: string; currency: string };

export type InstrumentFacts = {
  instrument: {
    id: string;
    name: string;
    symbol: string | null;
    exchange: string | null;
    currency: string | null;
    figi: string | null;
    isin: string | null;
  };
  firstTransaction: Date;
  lastTransaction: Date;
  trades: PricedTrade[];
  held: boolean;
};

/** Instruments some user holds now (non-zero ledger quantity in any account). */
export async function heldInstrumentIds(prisma: PrismaClient): Promise<Set<string>> {
  const users = await prisma.user.findMany({ select: { id: true } });
  const held = new Set<string>();
  for (const user of users) {
    const { holdings } = await getLedgerHoldings(prisma, user.id);
    for (const holding of holdings) held.add(holding.instrumentId);
  }
  return held;
}

/** Every instrument that appears in a transaction (optionally a subset), with its ledger facts. */
export async function loadInstrumentFacts(
  prisma: PrismaClient,
  options: { instrumentIds?: string[]; held?: Set<string> } = {}
): Promise<Map<string, InstrumentFacts>> {
  const where = options.instrumentIds ? { instrumentId: { in: options.instrumentIds } } : { instrumentId: { not: null } };
  const spans = await prisma.transaction.groupBy({
    by: ["instrumentId"],
    where,
    _min: { tradeDate: true },
    _max: { tradeDate: true }
  });
  const ids = spans.map((row) => row.instrumentId).filter((id): id is string => !!id);
  if (ids.length === 0) return new Map();
  const [instruments, trades] = await Promise.all([
    prisma.instrument.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, symbol: true, exchange: true, currency: true, figi: true, isin: true }
    }),
    prisma.transaction.findMany({
      where: { instrumentId: { in: ids }, type: { in: [TransactionType.BUY, TransactionType.SELL] }, price: { gt: 0 } },
      select: { instrumentId: true, tradeDate: true, price: true, currency: true },
      orderBy: { tradeDate: "asc" }
    })
  ]);
  const held = options.held ?? (await heldInstrumentIds(prisma));
  const tradesById = new Map<string, PricedTrade[]>();
  for (const trade of trades) {
    if (!trade.instrumentId || !trade.price) continue;
    const list = tradesById.get(trade.instrumentId) ?? [];
    list.push({ tradeDate: trade.tradeDate, price: trade.price.toString(), currency: trade.currency });
    tradesById.set(trade.instrumentId, list);
  }
  const spanById = new Map(spans.map((row) => [row.instrumentId, row]));
  const out = new Map<string, InstrumentFacts>();
  for (const instrument of instruments) {
    const span = spanById.get(instrument.id);
    if (!span?._min.tradeDate || !span._max.tradeDate) continue;
    out.set(instrument.id, {
      instrument,
      firstTransaction: span._min.tradeDate,
      lastTransaction: span._max.tradeDate,
      trades: tradesById.get(instrument.id) ?? [],
      held: held.has(instrument.id)
    });
  }
  return out;
}

/** Users with any transaction in the given instruments. */
export async function usersOfInstruments(db: Db, instrumentIds: string[]): Promise<string[]> {
  if (instrumentIds.length === 0) return [];
  const rows = await db.transaction.findMany({
    where: { instrumentId: { in: instrumentIds } },
    select: { userId: true },
    distinct: ["userId"]
  });
  return rows.map((row) => row.userId).sort();
}
