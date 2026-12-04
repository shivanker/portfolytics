/**
 * The instrument review (WP28, docs/PLAN.md "The page"): for each instrument in the signed-in
 * user's ledger, the listing that prices it for this user (their own choice, else the shared
 * link), the user's own check of that listing and of the shared link's other candidates against
 * their trades, and whether it wants a look ("To review", `reviewStateOf`).
 *
 * Everything is read in the user's request. The ledger comes through the ledger loader; the shared
 * catalogue, links, listings, closes, and FX are shared reference data. The checks run as the
 * valuation's do (`applyUserPriceChecks`): the user's priced trades against stored closes with no
 * session range, reading only closes on and up to four days before the trade dates. The figures
 * go back in this request's answer only and are never stored. Nothing here writes or fetches.
 *
 * Counts cover instruments the user holds now: a closed position shows its state under a filter
 * and is not counted (Decision 10).
 */
import type { MarketLinkStatus, PrismaClient } from "@prisma/client";
import { addDays, fromDbDate, todayIn, toDbDate } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import { D, type Decimal } from "@/lib/decimal";
import { env } from "@/lib/env";
import { computeLedgerHoldings, loadLedgerInputs } from "@/lib/ledger/holdings";
import { instrumentToken } from "@/lib/ledger/instrument-token";
import { loadListingChoices } from "@/lib/ledger/loader";
import { crossCheckTrades, type PriceCheck } from "@/lib/market-data/cross-check";
import { majorCurrency, normalizeQuoteCurrency } from "@/lib/market-data/currency";
import { buildInstrumentFacts, type PricedTrade } from "@/lib/market-data/facts";
import { createEcbLookup, loadEcbRows, type EcbLookup } from "@/lib/market-data/fx";
import { suggestionsLeftUnchecked, type CandidateMethod, type CandidateRecord } from "@/lib/market-data/resolution";
import { listingCurrencyOrigin, YAHOO } from "@/lib/market-data/store";
import { storedListings, suggestionFactsOf, suggestionIsFresh, suggestionRequestDigest } from "@/lib/market-data/suggestions";
import { evidenceOf } from "@/lib/listings/evidence";
import { ListingRouteError } from "@/lib/listings/errors";
import { listingSuggestionsEnabled } from "@/lib/listings/flags";
import { needsAttention, reviewStateOf } from "@/lib/listings/review-state";
import type { InstrumentReviewPage, InstrumentReviewRow, ListingAlternative, ListingEvidence, ListingSummary, ReviewState } from "@/lib/listings/types";
import { getValuationState } from "@/lib/valuation/persist";
import type { VaultContext } from "@/lib/vault/context";
import type { ListingCheckOutcome, VaultListingChoice } from "@/lib/vault/repos/listing-choices";
import { getImportBatch } from "@/lib/vault/repos/import-batches";
import { transactionIdsOfBatch } from "@/lib/vault/repos/transactions";

/** A trade on a day with no close is compared with the close at most this many days before (`CROSS_CHECK_CLOSE_CARRY_DAYS`), and its exchange-local day can differ from its UTC day by one. */
const CLOSE_WINDOW_BEFORE_DAYS = 5;
const CLOSE_WINDOW_AFTER_DAYS = 1;
/** The post-import summary names at most this many instruments the client may ask the model about. */
const MAX_SUMMARY_SUGGESTIBLE = 5;

/** The fixed text a link candidate's source is shown with (`ListingAlternative.foundBy`). */
export function foundByOf(method: CandidateMethod | string | null): string {
  switch (method) {
    case "openfigi_figi":
    case "openfigi_isin":
    case "manual":
      return "identifier";
    case "yahoo_isin":
      return "fund search";
    case "ledger_symbol":
    case "exchange_suffix":
      return "the file's ticker";
    case "model_suggestion":
      return "model suggestion";
    default:
      return "your search";
  }
}

type StoredListing = {
  id: string;
  symbol: string;
  quoteCurrency: string | null;
  providerCurrencyRaw: string | null;
  currencyInferred: boolean;
  exchangeName: string | null;
  exchangeTimezone: string | null;
  historyTo: Date | null;
};

const LISTING_SELECT = {
  id: true,
  symbol: true,
  quoteCurrency: true,
  providerCurrencyRaw: true,
  currencyInferred: true,
  exchangeName: true,
  exchangeTimezone: true,
  historyTo: true
} as const;

/** A listing's currency that valuation reads its closes in: a provider's or an admin's, never an earlier build's inference. */
export function usableCurrency(listing: Pick<StoredListing, "quoteCurrency" | "providerCurrencyRaw" | "currencyInferred">): string | null {
  const origin = listingCurrencyOrigin(listing);
  return origin === "provider" || origin === "admin" ? listing.quoteCurrency : null;
}

/** The outcome a check records (`ListingCheckOutcome`). */
export function checkOutcomeOf(check: PriceCheck | null): ListingCheckOutcome {
  if (!check || check.anchors === 0 || check.passed === null) return "NOT_CHECKED";
  return check.passed ? "PASSED" : "FAILED";
}

/** The UTC days whose closes a check of these trades can read. */
export function closeWindowDays(trades: ReadonlyArray<Pick<PricedTrade, "tradeDate">>): LocalDate[] {
  const days = new Set<LocalDate>();
  for (const trade of trades) {
    const day = todayIn("UTC", trade.tradeDate);
    for (let offset = -CLOSE_WINDOW_BEFORE_DAYS; offset <= CLOSE_WINDOW_AFTER_DAYS; offset += 1) days.add(addDays(day, offset));
  }
  return [...days].sort();
}

/** The currencies (major, never EUR) a check of these trades against these quote currencies may convert between. */
export function fxQuotesFor(trades: ReadonlyArray<Pick<PricedTrade, "currency">>, quoteCurrencies: Iterable<string>): string[] {
  const codes = new Set<string>();
  for (const trade of trades) codes.add(majorCurrency(normalizeQuoteCurrency(trade.currency) ?? trade.currency));
  for (const quote of quoteCurrencies) codes.add(majorCurrency(quote));
  codes.delete("EUR");
  return [...codes].filter((code) => /^[A-Z]{3}$/.test(code)).sort();
}

/** Stored closes of listings on the given UTC days, by listing id, ascending. */
export async function loadClosesOnDays(prisma: Pick<PrismaClient, "marketPrice">, listingIds: string[], days: LocalDate[]): Promise<Map<string, Array<{ date: LocalDate; close: Decimal }>>> {
  const out = new Map<string, Array<{ date: LocalDate; close: Decimal }>>();
  if (listingIds.length === 0 || days.length === 0) return out;
  const rows = await prisma.marketPrice.findMany({
    where: { marketSymbolId: { in: listingIds }, date: { in: days.map(toDbDate) } },
    select: { marketSymbolId: true, date: true, close: true },
    orderBy: [{ marketSymbolId: "asc" }, { date: "asc" }]
  });
  for (const row of rows) {
    let list = out.get(row.marketSymbolId);
    if (!list) out.set(row.marketSymbolId, (list = []));
    list.push({ date: fromDbDate(row.date), close: D(row.close.toString()) });
  }
  return out;
}

/** One user's trades against one stored listing's closes, as the valuation checks them. */
export function storedCheck(
  trades: PricedTrade[],
  listing: Pick<StoredListing, "id" | "exchangeTimezone"> & { currency: string },
  closes: Map<string, Array<{ date: LocalDate; close: Decimal }>>,
  fx: () => EcbLookup
): PriceCheck {
  return crossCheckTrades({
    trades,
    closes: closes.get(listing.id) ?? [],
    quoteCurrency: listing.currency,
    timeZone: listing.exchangeTimezone ?? "UTC",
    fx: fx()
  });
}

type ReviewData = {
  rows: InstrumentReviewRow[];
  /** Instrument id of each row, in the same order. */
  ids: string[];
};

/**
 * Builds the review rows for the user's instruments (all, or `only`). Rows are sorted as the page
 * shows them: attention first, then pending, then held, then closed; by name within each.
 */
async function buildReview(prisma: PrismaClient, vault: VaultContext, options: { only?: ReadonlySet<string>; now: Date }): Promise<ReviewData> {
  const { transactions, inputs, catalogue } = await loadLedgerInputs(prisma, vault);
  const { holdings } = computeLedgerHoldings(inputs);
  const held = new Set(holdings.map((holding) => holding.instrumentId));
  const facts = buildInstrumentFacts(transactions, [...catalogue.values()], held);
  const ids = [...facts.keys()].filter((id) => !options.only || options.only.has(id));
  if (ids.length === 0) return { rows: [], ids: [] };

  // The accounts each instrument has rows in (the user's own accounts; names from the ledger load).
  const accountsByInstrument = new Map<string, Map<string, string>>();
  transactions.forEach((tx, index) => {
    if (!tx.instrumentId) return;
    let accounts = accountsByInstrument.get(tx.instrumentId);
    if (!accounts) accountsByInstrument.set(tx.instrumentId, (accounts = new Map()));
    accounts.set(tx.accountId, inputs[index].account.name);
  });

  const [choices, instruments] = await Promise.all([
    loadListingChoices(prisma, vault, ids),
    prisma.instrument.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        name: true,
        symbol: true,
        isin: true,
        currency: true,
        exchange: true,
        assetType: true,
        marketLink: { select: { status: true, priceCheckPassed: true, manualByUserId: true, candidates: true, marketSymbol: { select: LISTING_SELECT } } }
      }
    })
  ]);
  const choiceById = new Map<string, VaultListingChoice>(choices.map((choice) => [choice.instrumentId, choice]));
  const candidatesOf = (value: unknown): CandidateRecord[] =>
    Array.isArray(value) ? (value as CandidateRecord[]).filter((entry) => entry && typeof entry.symbol === "string") : [];

  // Every listing a row may show: chosen ones and the shared link's candidates (shared rows, by provider and symbol).
  const symbols = new Set<string>();
  for (const choice of choices) if (choice.choice.kind === "LISTING") symbols.add(choice.choice.symbol);
  for (const instrument of instruments) for (const candidate of candidatesOf(instrument.marketLink?.candidates)) symbols.add(candidate.symbol);
  const listings = new Map<string, StoredListing>();
  for (const instrument of instruments) if (instrument.marketLink?.marketSymbol) listings.set(instrument.marketLink.marketSymbol.symbol, instrument.marketLink.marketSymbol);
  const missing = [...symbols].filter((symbol) => !listings.has(symbol));
  if (missing.length > 0) {
    for (const listing of await prisma.marketSymbol.findMany({ where: { provider: YAHOO, symbol: { in: missing } }, select: LISTING_SELECT })) listings.set(listing.symbol, listing);
  }

  const allTrades = ids.flatMap((id) => facts.get(id)!.trades);
  const listingIds = [...new Set([...listings.values()].filter((listing) => usableCurrency(listing) !== null).map((listing) => listing.id))];
  const closes = await loadClosesOnDays(prisma, listingIds, closeWindowDays(allTrades));
  // FX only when some trade is in another currency than a listing it is checked against.
  const quotes = fxQuotesFor(allTrades, [...listings.values()].map((listing) => usableCurrency(listing)).filter((code): code is string => code !== null));
  let lookup: EcbLookup | null = null;
  const firstTrade = allTrades.reduce<Date | null>((first, trade) => (!first || trade.tradeDate < first ? trade.tradeDate : first), null);
  const fxRows = quotes.length > 0 && firstTrade ? await loadEcbRows(prisma, quotes, todayIn("UTC", firstTrade)) : [];
  const fx = () => (lookup ??= createEcbLookup(fxRows));

  const evidenceFor = (instrumentId: string, listing: StoredListing | undefined, sharedOutcome?: CandidateRecord["outcome"]): { evidence: ListingEvidence; check: PriceCheck | null; usable: boolean } => {
    const trades = facts.get(instrumentId)!.trades;
    const currency = listing ? usableCurrency(listing) : null;
    if (!listing) {
      // Never stored: what the provider said when resolution tried it, else not checked yet.
      if (sharedOutcome === "not_found") return { evidence: evidenceOf({ check: null, failure: "not_found", pricedTrades: trades.length }), check: null, usable: false };
      if (sharedOutcome === "no_currency") return { evidence: evidenceOf({ check: null, failure: "no_currency", pricedTrades: trades.length }), check: null, usable: false };
      return { evidence: evidenceOf({ check: null, failure: "not_fetched", pricedTrades: trades.length }), check: null, usable: false };
    }
    if (!currency) return { evidence: evidenceOf({ check: null, failure: "no_currency", pricedTrades: trades.length }), check: null, usable: false };
    if (listing.historyTo === null) return { evidence: evidenceOf({ check: null, failure: "no_bars_in_range", pricedTrades: trades.length }), check: null, usable: false };
    const check = trades.length > 0 ? storedCheck(trades, { ...listing, currency }, closes, fx) : null;
    return { evidence: evidenceOf({ check, pricedTrades: trades.length }), check, usable: true };
  };

  const rows: Array<{ row: InstrumentReviewRow; id: string; name: string }> = [];
  const suggestionsOn = listingSuggestionsEnabled();
  const askable: Array<{ id: string; row: InstrumentReviewRow; candidates: CandidateRecord[] }> = [];
  for (const instrument of instruments) {
    const id = instrument.id;
    const entry = facts.get(id)!;
    const link = instrument.marketLink;
    const choice = choiceById.get(id) ?? null;
    let listing: InstrumentReviewRow["listing"] = null;
    let evidence: ListingEvidence | null = null;
    let userCheck: ListingCheckOutcome | null = null;
    let listingUsable = false;
    let listingStored = false;
    let effectiveSymbol: string | null = null;

    if (choice?.choice.kind === "LISTING") {
      effectiveSymbol = choice.choice.symbol;
      const stored = listings.get(choice.choice.symbol);
      listingStored = stored !== undefined;
      const outcome = evidenceFor(id, stored);
      listing = {
        symbol: choice.choice.symbol,
        exchange: stored?.exchangeName ?? null,
        quoteCurrency: stored ? usableCurrency(stored) : null,
        source: "YOUR_CHOICE",
        lastCloseDate: stored?.historyTo ? fromDbDate(stored.historyTo) : null
      };
      evidence = outcome.evidence;
      listingUsable = outcome.usable;
      userCheck = outcome.usable ? checkOutcomeOf(outcome.check) : null;
    } else if (!choice && link?.marketSymbol && (link.status === "RESOLVED" || link.status === "RESOLVED_UNVERIFIED" || link.status === "MANUAL")) {
      const stored = link.marketSymbol;
      effectiveSymbol = stored.symbol;
      const outcome = evidenceFor(id, stored);
      listing = {
        symbol: stored.symbol,
        exchange: stored.exchangeName,
        quoteCurrency: usableCurrency(stored),
        source: link.status === "MANUAL" ? "ADMIN" : "AUTOMATIC",
        lastCloseDate: stored.historyTo ? fromDbDate(stored.historyTo) : null
      };
      evidence = outcome.evidence;
      listingUsable = outcome.usable;
      userCheck = outcome.usable ? checkOutcomeOf(outcome.check) : null;
    }

    const { state, reason } = reviewStateOf({
      choice: choice ? { kind: choice.choice.kind, listingStored } : null,
      link: link ? { status: link.status as MarketLinkStatus, priceCheckPassed: link.priceCheckPassed } : null,
      listingUsable,
      userCheck
    });

    // The shared link's other candidates, in the order resolution tried them.
    const alternatives: ListingAlternative[] = [];
    const seen = new Set<string>(effectiveSymbol ? [effectiveSymbol] : []);
    for (const candidate of candidatesOf(link?.candidates)) {
      if (seen.has(candidate.symbol) || candidate.method === "manual") continue;
      seen.add(candidate.symbol);
      const stored = listings.get(candidate.symbol);
      alternatives.push({
        symbol: candidate.symbol,
        exchange: stored?.exchangeName ?? null,
        quoteCurrency: stored ? usableCurrency(stored) : null,
        origin: "CANDIDATE",
        foundBy: foundByOf(candidate.method),
        evidence: evidenceFor(id, stored, candidate.outcome).evidence
      });
    }
    // With a choice, the shared link's own listing is an alternative too (the user may go back to it).
    if (choice && link?.marketSymbol && !seen.has(link.marketSymbol.symbol) && (link.status === "RESOLVED" || link.status === "RESOLVED_UNVERIFIED" || link.status === "MANUAL")) {
      const stored = link.marketSymbol;
      alternatives.unshift({
        symbol: stored.symbol,
        exchange: stored.exchangeName,
        quoteCurrency: usableCurrency(stored),
        origin: "CANDIDATE",
        foundBy: link.status === "MANUAL" ? "identifier" : foundByOf(candidatesOf(link.candidates).find((entry) => entry.symbol === stored.symbol)?.method ?? null),
        evidence: evidenceFor(id, stored).evidence
      });
    }

    const accounts = [...(accountsByInstrument.get(id) ?? new Map<string, string>()).entries()].map(([accountId, name]) => ({ id: accountId, name }));
    rows.push({
      id,
      name: instrument.name,
      row: {
        instrumentToken: instrumentToken(vault, id),
        file: { name: instrument.name, symbol: instrument.symbol, isin: instrument.isin, currency: instrument.currency, exchange: instrument.exchange, assetType: instrument.assetType },
        accounts,
        held: entry.held,
        listing,
        evidence,
        state,
        reason,
        attention: needsAttention(state, entry.held),
        choice: choice
          ? { kind: choice.choice.kind, origin: choice.origin, revision: choice.revision, chosenAt: choice.chosenAt.toISOString() }
          : null,
        alternatives,
        // Filled below, for the rows the model may be asked about (WP29).
        suggestible: false
      }
    });
    const row = rows[rows.length - 1].row;
    if (suggestionsOn && row.attention && (reason === "NO_LISTING" || reason === "PRICE_CHECK_FAILED") && (!link || link.status === "UNRESOLVED" || link.status === "PRICE_CHECK_FAILED")) askable.push({ id, row, candidates: candidatesOf(link?.candidates) });
  }

  // A row is suggestible while the shared cache holds no fresh answer for its catalogue facts, or
  // holds one whose listings the run that asked had no time to fetch.
  if (askable.length > 0) {
    const cached = new Map((await prisma.listingSuggestion.findMany({ where: { instrumentId: { in: askable.map((entry) => entry.id) } } })).map((entry) => [entry.instrumentId, entry]));
    for (const entry of askable) {
      const answer = cached.get(entry.id);
      const fresh = answer !== undefined && suggestionIsFresh(answer, options.now) && answer.requestDigest === suggestionRequestDigest(await suggestionFactsOf(prisma, entry.id));
      const unchecked = fresh && answer.outcome === "SUGGESTED" && suggestionsLeftUnchecked(storedListings(answer.suggestions).map((listing) => listing.symbol), entry.candidates);
      entry.row.suggestible = !fresh || unchecked;
    }
  }

  const group = (row: InstrumentReviewRow): number => (row.attention ? 0 : row.state === "PENDING" ? 1 : row.held ? 2 : 3);
  rows.sort((a, b) => group(a.row) - group(b.row) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return { rows: rows.map((entry) => entry.row), ids: rows.map((entry) => entry.id) };
}

/** Counts over the rows of instruments the user holds now (closed positions are not counted). */
export function countRows(rows: readonly InstrumentReviewRow[]): InstrumentReviewPage["counts"] {
  const counted = rows.filter((row) => row.held);
  const count = (state: ReviewState) => counted.filter((row) => row.state === state).length;
  return {
    total: counted.length,
    attention: counted.filter((row) => row.attention).length,
    matched: count("MATCHED"),
    chosen: count("CHOSEN"),
    noMarketPrice: count("NO_MARKET_PRICE"),
    pending: count("PENDING")
  };
}

export async function loadInstrumentReview(prisma: PrismaClient, vault: VaultContext, opts?: { now?: Date }): Promise<InstrumentReviewPage> {
  const now = opts?.now ?? new Date();
  const [{ rows }, valuation] = await Promise.all([buildReview(prisma, vault, { now }), getValuationState(prisma, vault, { now })]);
  return {
    counts: countRows(rows),
    rows,
    marketDataEnabled: env.MARKET_DATA_ENABLED === true,
    suggestionsEnabled: listingSuggestionsEnabled(),
    valuationStale: !valuation.isCurrent
  };
}

/**
 * The post-import summary: the user's whole ledger, or the instruments of one committed batch of
 * theirs (`batchId`; another user's batch, an unknown one, or one not committed is 404).
 */
export async function loadListingSummary(prisma: PrismaClient, vault: VaultContext, opts?: { batchId?: string; now?: Date }): Promise<ListingSummary> {
  const now = opts?.now ?? new Date();
  let only: Set<string> | undefined;
  if (opts?.batchId !== undefined) {
    const batch = await getImportBatch(prisma, vault, opts.batchId);
    if (!batch || batch.status !== "COMMITTED") throw new ListingRouteError("Import not found", 404, "INVALID_REQUEST");
    const transactionIds = new Set(await transactionIdsOfBatch(prisma, vault, batch.id));
    const { transactions } = await loadLedgerInputs(prisma, vault);
    only = new Set(transactions.filter((tx) => transactionIds.has(tx.id) && tx.instrumentId !== null).map((tx) => tx.instrumentId!));
  }
  const { rows } = only && only.size === 0 ? { rows: [] } : await buildReview(prisma, vault, { only, now });
  const counts = countRows(rows);
  return {
    scope: opts?.batchId !== undefined ? "BATCH" : "LEDGER",
    total: counts.total,
    matched: counts.total - counts.attention - counts.pending,
    attention: counts.attention,
    pending: counts.pending,
    suggestible: rows.filter((row) => row.suggestible).slice(0, MAX_SUMMARY_SUGGESTIBLE).map((row) => row.instrumentToken)
  };
}

/** One row, after a check or a choice (404 `INSTRUMENT_NOT_FOUND` when the user has no transaction in it). */
export async function loadReviewRow(prisma: PrismaClient, vault: VaultContext, instrumentId: string): Promise<InstrumentReviewRow> {
  const { rows } = await buildReview(prisma, vault, { only: new Set([instrumentId]), now: new Date() });
  const row = rows[0];
  if (!row) throw new ListingRouteError("Instrument not found", 404, "INSTRUMENT_NOT_FOUND");
  return row;
}
