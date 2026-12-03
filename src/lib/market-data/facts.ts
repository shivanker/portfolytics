/**
 * What symbol resolution needs to know about one user's ledger: which instruments it trades,
 * over which dates, at which prices (for the cross-check), and which it holds now. Built from
 * rows the caller loaded for the signed-in user (`src/lib/ledger/instrument-facts.ts`); this
 * module reads nothing. None of it is sent to a provider: requests carry only tickers,
 * identifiers, and date ranges.
 */
import { TransactionType } from "@prisma/client";
import { isFigi, isIsin } from "@/lib/ledger/identifiers";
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
  /**
   * The instrument's market link revision, read before its identifiers
   * (`loadUserInstrumentFacts`): null when it had no link. A resolution publishes only over this
   * revision, so facts read before an identifier was learned (which makes the link due and
   * increments it) are never published after it. Absent: the revision the resolution reads.
   */
  linkRevision?: number | null;
  /** The market identifiers the catalogue knows only as canonical aliases, not as its columns (`withCanonicalIdentifiers`). */
  identifiersFromAliases?: Array<"isin" | "figi">;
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

/** A canonical alias of a catalogue instrument, as `withCanonicalIdentifiers` reads it. */
export type CanonicalIdentifierAlias = { instrumentId: string; aliasType: string; aliasValue: string };

/**
 * The instrument with the ISIN and FIGI the catalogue knows for it: its column, or, when the
 * column is empty, the canonical alias an import attached after the instrument was created (an
 * instrument first known by a broker's contract id gains its ISIN that way). The identifiers must
 * agree: an alias that differs from the column is ignored (the column is the instrument's
 * identifier of record), and aliases that differ from each other with no column give none. Only a
 * value of its identifier's shape is taken (an ISIN whose check digit agrees, a FIGI's twelve
 * characters), as resolution would send nothing else.
 */
export function withCanonicalIdentifiers(instrument: InstrumentFacts["instrument"], aliases: CanonicalIdentifierAlias[]): InstrumentFacts["instrument"] {
  return canonicalIdentifiers(instrument, aliases).instrument;
}

/** `withCanonicalIdentifiers`, and which identifiers came from an alias rather than the column. */
export function canonicalIdentifiers(
  instrument: InstrumentFacts["instrument"],
  aliases: CanonicalIdentifierAlias[]
): { instrument: InstrumentFacts["instrument"]; fromAliases: Array<"isin" | "figi"> } {
  const pick = (field: "isin" | "figi", shape: (value: string) => boolean): string | null => {
    const column = instrument[field];
    if (column?.trim()) return column;
    const values = new Set(
      aliases
        .filter((alias) => alias.instrumentId === instrument.id && alias.aliasType.toLowerCase() === field)
        .map((alias) => alias.aliasValue.trim().toUpperCase())
        .filter(shape)
    );
    return values.size === 1 ? [...values][0] : column;
  };
  const isin = pick("isin", isIsin);
  const figi = pick("figi", isFigi);
  const fromAliases = (["isin", "figi"] as const).filter((field) => !instrument[field]?.trim() && Boolean((field === "isin" ? isin : figi)?.trim()));
  return { instrument: isin === instrument.isin && figi === instrument.figi ? instrument : { ...instrument, isin, figi }, fromAliases };
}
