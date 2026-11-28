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
  /** The price as quoted with its own currency (`LoadedTransaction.priceQuote`); when given, the cross-check uses it instead of `price` in `currency`. */
  priceQuote?: { price: { toString(): string; isZero(): boolean; isNegative(): boolean }; currency: string } | null;
};

/** The price a trade is cross-checked at, with its currency. */
export function tradeQuote(tx: Pick<FactsTransaction, "price" | "currency" | "priceQuote">): { price: string; currency: string } | null {
  const quote = tx.priceQuote !== undefined ? tx.priceQuote : tx.price ? { price: tx.price, currency: tx.currency } : null;
  if (!quote || quote.price.isZero() || quote.price.isNegative()) return null;
  return { price: quote.price.toString(), currency: quote.currency };
}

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
    const quote = tx.type === TransactionType.BUY || tx.type === TransactionType.SELL ? tradeQuote(tx) : null;
    if (quote) facts.trades.push({ tradeDate: tx.tradeDate, price: quote.price, currency: quote.currency });
  }
  for (const facts of out.values()) facts.trades.sort((a, b) => a.tradeDate.getTime() - b.tradeDate.getTime());
  return out;
}
