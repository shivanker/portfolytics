/**
 * Ledger exchange codes and OpenFIGI exchange codes mapped to Yahoo listing suffixes
 * (TECH_PLAN 2.4, candidates 2 to 4). An empty string means a US listing with no suffix;
 * undefined means the exchange is not one we know how to price.
 */
import type { FigiListing } from "@/lib/market-data/providers/types";

const LEDGER_EXCHANGE_SUFFIX: Record<string, string> = {
  XLON: ".L",
  LSE: ".L",
  XETRA: ".DE",
  XETR: ".DE",
  XPAR: ".PA",
  XAMS: ".AS",
  MTA: ".MI",
  XMIL: ".MI",
  EBS: ".SW",
  XSWX: ".SW",
  SIX: ".SW",
  XMAD: ".MC",
  XTSE: ".TO",
  TSX: ".TO",
  XHKG: ".HK",
  XNAS: "",
  NASDAQ: "",
  XNYS: "",
  NYSE: "",
  ARCX: "",
  BATS: "",
  OTCM: "",
  PINX: "",
  // Interactive Brokers' listing-exchange codes, as its statements write them.
  LSEETF: ".L",
  IBIS: ".DE",
  IBIS2: ".DE",
  AEB: ".AS",
  SBF: ".PA",
  BVME: ".MI",
  "BVME.ETF": ".MI",
  SEHK: ".HK",
  ARCA: "",
  AMEX: ""
};

/** Bloomberg exchange codes as OpenFIGI reports them. US exchange-level codes price on the composite. */
const FIGI_EXCH_SUFFIX: Record<string, string> = {
  US: "",
  UN: "",
  UW: "",
  UQ: "",
  UR: "",
  UA: "",
  UP: "",
  UF: "",
  UV: "",
  LN: ".L",
  GY: ".DE",
  GR: ".DE",
  FP: ".PA",
  NA: ".AS",
  IM: ".MI",
  SW: ".SW",
  SE: ".SW",
  CN: ".TO",
  HK: ".HK"
};

/** Suffixes some brokers use that Yahoo spells differently (".SE" is SIX Swiss on Yahoo ".SW"). */
const SUFFIX_REWRITES: Record<string, string> = {
  ".SE": ".SW"
};

export function yahooSuffixForExchange(exchange: string | null | undefined): string | undefined {
  if (!exchange) return undefined;
  return LEDGER_EXCHANGE_SUFFIX[exchange.trim().toUpperCase()];
}

export function yahooSuffixForFigiExchCode(exchCode: string | null | undefined): string | undefined {
  if (!exchCode) return undefined;
  return FIGI_EXCH_SUFFIX[exchCode.trim().toUpperCase()];
}

const PENCE_OR_POUNDS = new Set(["GBP", "GBX", "GBp"]);

/**
 * Candidate 2, `exchange_suffix`: Yahoo symbols derived from the ledger symbol and exchange,
 * excluding the ledger symbol itself (candidate 1 already tried it).
 */
export function exchangeSuffixCandidates(instrument: {
  symbol: string | null;
  exchange: string | null;
  currency: string | null;
}): string[] {
  const symbol = instrument.symbol?.trim();
  if (!symbol) return [];
  const out: string[] = [];
  const dot = symbol.lastIndexOf(".");
  if (dot > 0) {
    const suffix = symbol.slice(dot).toUpperCase();
    const rewrite = SUFFIX_REWRITES[suffix];
    if (rewrite) out.push(`${symbol.slice(0, dot)}${rewrite}`);
    // US share classes: Yahoo writes BRK.B as BRK-B.
    const exchangeSuffix = yahooSuffixForExchange(instrument.exchange);
    if (exchangeSuffix === "" && /^[A-Z]+\.[A-Z]$/.test(symbol)) out.push(symbol.replace(".", "-"));
  } else {
    const suffix = yahooSuffixForExchange(instrument.exchange);
    if (suffix) out.push(`${symbol}${suffix}`);
    else if (suffix === undefined && !instrument.exchange && instrument.currency && PENCE_OR_POUNDS.has(instrument.currency.trim())) {
      out.push(`${symbol}.L`);
    }
  }
  return [...new Set(out)].filter((candidate) => candidate !== symbol);
}

/** A Yahoo symbol for an OpenFIGI listing, or null when its exchange is not priceable. */
export function yahooSymbolForFigiListing(listing: Pick<FigiListing, "ticker" | "exchCode">): string | null {
  const suffix = yahooSuffixForFigiExchCode(listing.exchCode);
  if (suffix === undefined || !listing.ticker) return null;
  // Bloomberg writes share classes with "/" (BT/A); Yahoo uses "-". Spaces never appear in Yahoo symbols.
  const ticker = listing.ticker.trim().replace(/\//g, "-");
  if (!ticker || /\s/.test(ticker)) return null;
  return `${ticker}${suffix}`;
}

/**
 * Yahoo candidates from OpenFIGI listings, best first, by three signals in this order of
 * weight: the listing's ticker is the ledger's, it is on the ledger's exchange, and it is on a
 * market that trades in the instrument's currency (`CURRENCY_SUFFIXES`). Ties keep the
 * provider's order. At most `limit` candidates.
 */
export function figiCandidates(
  listings: FigiListing[],
  instrument: { symbol: string | null; exchange: string | null; currency?: string | null },
  limit = 3
): string[] {
  const ledgerRoot = ledgerTickerRoot(instrument.symbol);
  const ledgerSuffix = yahooSuffixForExchange(instrument.exchange) ?? suffixOf(instrument.symbol);
  const currencySuffixes = currencySuffixesFor(instrument.currency);
  const scored = listings
    .map((listing, index) => {
      const symbol = yahooSymbolForFigiListing(listing);
      if (!symbol) return null;
      const suffix = yahooSuffixForFigiExchCode(listing.exchCode);
      const tickerMatch = ledgerRoot !== null && listing.ticker.trim().toUpperCase() === ledgerRoot;
      const exchangeMatch = ledgerSuffix !== undefined && suffix === ledgerSuffix;
      const currencyMatch = currencySuffixes === undefined || (suffix !== undefined && currencySuffixes.includes(suffix));
      const score = (tickerMatch ? 0 : 4) + (exchangeMatch ? 0 : 2) + (currencyMatch ? 0 : 1);
      return { symbol, score, index };
    })
    .filter((entry): entry is { symbol: string; score: number; index: number } => entry !== null)
    .sort((a, b) => a.score - b.score || a.index - b.index);
  const out: string[] = [];
  for (const entry of scored) {
    if (!out.includes(entry.symbol)) out.push(entry.symbol);
    if (out.length >= limit) break;
  }
  return out;
}

/** Yahoo suffixes where a listing in this currency plausibly trades. */
const CURRENCY_SUFFIXES: Record<string, string[]> = {
  GBP: [".L"],
  GBX: [".L"],
  USD: [""],
  EUR: [".DE", ".PA", ".AS", ".MI", ".MC"],
  CHF: [".SW"],
  CAD: [".TO"],
  HKD: [".HK"]
};

function currencySuffixesFor(currency: string | null | undefined): string[] | undefined {
  const code = currency?.trim() === "GBp" ? "GBX" : currency?.trim().toUpperCase();
  return code ? CURRENCY_SUFFIXES[code] : undefined;
}

function ledgerTickerRoot(symbol: string | null | undefined): string | null {
  return symbol?.split(".")[0]?.trim().toUpperCase() || null;
}

/** Every non-US Yahoo venue suffix the maps above name (".L", ".DE", ...). */
const YAHOO_VENUE_SUFFIXES: ReadonlySet<string> = new Set(
  [...Object.values(LEDGER_EXCHANGE_SUFFIX), ...Object.values(FIGI_EXCH_SUFFIX), ...Object.values(SUFFIX_REWRITES)].filter((suffix) => suffix !== "")
);

/**
 * Whether a Yahoo symbol is the instrument's own listing: the ledger's whole ticker, share
 * class included, on the ledger's exchange when the instrument has one that maps to a Yahoo
 * suffix. A ledger ticker's class separator (`QRS.B`, `QRS B`, `QRS/B`) is compared in Yahoo's
 * spelling (`QRS-B`), so `QRS` is never the own listing of `QRS.B`. A ledger ticker written with
 * a Yahoo venue suffix (`VUSA.L`, or `.SE` for `.SW`) names that listing, unless the ledger's
 * exchange is another venue (then the suffix reads as a class); a trailing dot (`RR.`) is not part
 * of the ticker. `undefined` when the instrument has no ticker to compare with.
 */
export function ownListingTest(instrument: { symbol?: string | null; exchange?: string | null }): ((symbol: string) => boolean) | undefined {
  const ledger = instrument.symbol?.trim().toUpperCase().replace(/\.$/, "");
  if (!ledger) return undefined;
  const exchangeSuffix = yahooSuffixForExchange(instrument.exchange)?.toUpperCase();
  const dot = ledger.lastIndexOf(".");
  const written = dot > 0 ? SUFFIX_REWRITES[ledger.slice(dot)] ?? ledger.slice(dot) : undefined;
  const writtenSuffix = written !== undefined && YAHOO_VENUE_SUFFIXES.has(written) && (exchangeSuffix === undefined || exchangeSuffix === written) ? written : undefined;
  const ledgerTicker = (writtenSuffix === undefined ? ledger : ledger.slice(0, dot)).replace(/[ ./]+/g, "-");
  const venue = writtenSuffix ?? exchangeSuffix;
  return (symbol) => {
    const candidate = symbol.trim().toUpperCase();
    const at = candidate.lastIndexOf(".");
    const ticker = at > 0 ? candidate.slice(0, at) : candidate;
    const suffix = at > 0 ? candidate.slice(at) : "";
    return ticker === ledgerTicker && (venue === undefined || suffix === venue);
  };
}

/**
 * `ownListingTest` when the instrument's exchange maps to a Yahoo suffix, so its own listing is
 * known with its venue (the ledger's ticker with that suffix); `undefined` when the exchange is
 * unknown or unmapped, or there is no ticker.
 */
export function ownListingOnExchangeTest(instrument: { symbol?: string | null; exchange?: string | null }): ((symbol: string) => boolean) | undefined {
  return yahooSuffixForExchange(instrument.exchange) === undefined ? undefined : ownListingTest(instrument);
}

/**
 * The own-listing test for the rule that a listing in the trades' currency beats one that needs a
 * conversion (`chooseCandidate`): the ledger's ticker with its venue when the exchange maps to a
 * Yahoo suffix; the ledger's ticker on any venue only when the instrument states no exchange at
 * all (the currency the trades were priced in then names the line); `undefined`, so the rule is
 * off, when it states an exchange that maps to no suffix, because the file did say where it trades.
 */
export function ownListingInTradeCurrencyTest(instrument: { symbol?: string | null; exchange?: string | null }): ((symbol: string) => boolean) | undefined {
  return instrument.exchange?.trim() ? ownListingOnExchangeTest(instrument) : ownListingTest(instrument);
}

/**
 * Candidate 4 (`openfigi_isin`) keeps ISIN listings on the instrument's exchange, in a market
 * that trades in its currency, or under the ledger's own ticker (a fund that trades in dollars
 * in London is still found under its London ticker). With no exchange or currency known, every
 * priceable listing stays.
 */
export function listingsMatchingInstrument(
  listings: FigiListing[],
  instrument: { symbol?: string | null; exchange: string | null; currency: string | null }
): FigiListing[] {
  const exchangeSuffix = yahooSuffixForExchange(instrument.exchange);
  const currencySuffixes = currencySuffixesFor(instrument.currency);
  if (exchangeSuffix === undefined && !currencySuffixes) return listings;
  const ledgerRoot = ledgerTickerRoot(instrument.symbol);
  return listings.filter((listing) => {
    const suffix = yahooSuffixForFigiExchCode(listing.exchCode);
    if (suffix === undefined) return false;
    if (ledgerRoot !== null && listing.ticker.trim().toUpperCase() === ledgerRoot) return true;
    return suffix === exchangeSuffix || (currencySuffixes?.includes(suffix) ?? false);
  });
}

function suffixOf(symbol: string | null): string | undefined {
  if (!symbol) return undefined;
  const dot = symbol.lastIndexOf(".");
  if (dot <= 0) return undefined;
  const suffix = symbol.slice(dot).toUpperCase();
  return SUFFIX_REWRITES[suffix] ?? suffix;
}
