/**
 * What symbol resolution needs to know about one user's ledger: which instruments it trades,
 * over which dates, at which prices (for the cross-check), and which it holds now. Built from
 * rows the caller loaded for the signed-in user (`src/lib/ledger/instrument-facts.ts`); this
 * module reads nothing. None of it is sent to a provider: requests carry only tickers,
 * identifiers, and date ranges.
 */
import { TransactionType } from "@prisma/client";
import { neededFromDate } from "@/lib/market-data/needs";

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
  /** 1 January of the first transaction's year: how far back this user needs prices. */
  neededFrom: Date;
  trades: PricedTrade[];
  held: boolean;
};

export type FactsTransaction = {
  instrumentId: string | null;
  type: TransactionType;
  tradeDate: Date;
  price: { toString(): string; isZero(): boolean; isNegative(): boolean } | null;
  currency: string;
};

/**
 * Facts for every instrument in `transactions` (ascending by trade date) that the catalogue
 * has. `held` names the instruments the user holds now.
 */
export function buildInstrumentFacts(
  transactions: FactsTransaction[],
  catalogue: Array<InstrumentFacts["instrument"]>,
  held: Set<string>
): Map<string, InstrumentFacts> {
  const byId = new Map(catalogue.map((instrument) => [instrument.id, instrument]));
  const out = new Map<string, InstrumentFacts>();
  for (const tx of transactions) {
    if (!tx.instrumentId) continue;
    const instrument = byId.get(tx.instrumentId);
    if (!instrument) continue;
    let facts = out.get(tx.instrumentId);
    if (!facts) {
      facts = { instrument, firstTransaction: tx.tradeDate, lastTransaction: tx.tradeDate, neededFrom: neededFromDate(tx.tradeDate), trades: [], held: held.has(tx.instrumentId) };
      out.set(tx.instrumentId, facts);
    }
    if (tx.tradeDate < facts.firstTransaction) {
      facts.firstTransaction = tx.tradeDate;
      facts.neededFrom = neededFromDate(tx.tradeDate);
    }
    if (tx.tradeDate > facts.lastTransaction) facts.lastTransaction = tx.tradeDate;
    if ((tx.type === TransactionType.BUY || tx.type === TransactionType.SELL) && tx.price && !tx.price.isZero() && !tx.price.isNegative()) {
      facts.trades.push({ tradeDate: tx.tradeDate, price: tx.price.toString(), currency: tx.currency });
    }
  }
  for (const facts of out.values()) facts.trades.sort((a, b) => a.tradeDate.getTime() - b.tradeDate.getTime());
  return out;
}
