import type { AccountType, MarketLinkStatus, Prisma, PrismaClient } from "@prisma/client";
import type { LocalDate } from "@/lib/analytics/types";
import { fromDbDate, todayIn, toDbDate, toLocalDate } from "@/lib/analytics/dates";
import { D, Decimal } from "@/lib/decimal";
import { loadAccounts, loadListingChoices, loadPositionEvidence, loadTransactions, loadTransferDecisions } from "@/lib/ledger/loader";
import { applicableLinks, cashRowsOf, reviewTransfers, type TransferReview } from "@/lib/ledger/transfer-links";
import { crossCheckTrades } from "@/lib/market-data/cross-check";
import type { PricedTrade } from "@/lib/market-data/facts";
import { createEcbLookup } from "@/lib/market-data/fx";
import { listingCurrencyOrigin } from "@/lib/market-data/store";
import type { ValuationLiveRate } from "@/lib/valuation/live-fx";
import type { ValuationQuote } from "@/lib/valuation/live-quote";
import type { LedgerTransactionInput } from "@/lib/ledger/stepper";
import type { VaultContext } from "@/lib/vault/context";
import { applyListingChoices, chosenListingKey, type ChosenListing } from "@/lib/valuation/listing-choices";

/** The default for users without a `UserAnalyticsSettings` row (TECH_PLAN 1.2). */
export const DEFAULT_VALUATION_TIME_ZONE = "Europe/London";
/** The FX source WP1 stores (ECB reference rates through Frankfurter, EUR base). */
export const ECB_FX_SOURCE = "frankfurter-ecb";

/** A ledger transaction as the engine needs it: the stepper input plus its calendar day. */
export type ValuationTransaction = LedgerTransactionInput & {
  id: string;
  tradeDate: Date;
  /** `tradeDate` as a calendar day in the user's time zone. */
  localDate: LocalDate;
};

export type ValuationAccount = {
  name: string;
  currency: string | null;
  institutionSlug: string;
  accountType: AccountType;
};

export type ValuationInstrument = { name: string; symbol: string | null; isin: string | null };

export type ValuationLink = {
  marketSymbolId: string | null;
  status: MarketLinkStatus;
  quoteCurrency: string | null;
  /**
   * The listing's quote currency was stated by the provider (`listingCurrencyOrigin` "provider"),
   * not by an admin: a live quote that states no currency is accepted only then (WP31).
   */
  quoteCurrencyFromProvider?: boolean;
  /** The provider symbol of the linked listing (for issue text and `explain`). */
  symbol?: string | null;
  /**
   * Set when this user's own priced trades disagree with the listing a shared link names (the
   * link's status is then reported as PRICE_CHECK_FAILED for this user only, so the position is
   * valued from ledger prices, an estimate, with an issue). `NOT_CHECKED` when this user has no
   * trade price the listing can be compared with: the position is still valued from the link, with
   * an information-level issue saying so. See `applyUserPriceChecks`.
   */
  userPriceCheck?: "FAILED" | "NOT_CHECKED";
  /**
   * Where the link comes from: the shared link (absent means `SHARED`), or this user's own
   * listing choice (`applyListingChoices`): a chosen listing, or no market price. A chosen listing
   * prices the position even when the user's own trades disagree with it (`userPriceCheck`
   * `FAILED`, status kept `MANUAL`), with a warning.
   */
  origin?: "SHARED" | "USER_LISTING" | "USER_NO_MARKET_DATA";
};

export type ValuationInputs = {
  userId: string;
  baseCurrency: string;
  timeZone: string;
  valuationDate: LocalDate;
  /** Ordered by trade date, then id (insertion order), as `getLedgerHoldings()` orders them. */
  transactions: ValuationTransaction[];
  accounts: Map<string, ValuationAccount>;
  instruments: Map<string, ValuationInstrument>;
  links: Map<string, ValuationLink>;
  /** Un-adjusted closes by `marketSymbolId`, ascending by session date. */
  prices: Map<string, Array<{ date: LocalDate; close: Decimal }>>;
  /** Provider splits by `marketSymbolId`, ascending; ratio = numerator / denominator. */
  providerSplits: Map<string, Array<{ exDate: LocalDate; ratio: Decimal }>>;
  /** ECB rows: units of `quote` per 1 EUR. */
  fxRows: Array<{ date: LocalDate; quote: string; rate: Decimal }>;
  /**
   * Live quotes by listing id, for the same listings as `prices` (WP31): used on `valuationDate`
   * only (`decideQuote`). Absent or empty: no live quote.
   */
  quotes?: Map<string, ValuationQuote>;
  /** Live euro rates by currency (WP31): used on `valuationDate` only (`decideLiveRate`). Absent or empty: none. */
  liveRates?: Map<string, ValuationLiveRate>;
  /** Broker position evidence used for price only: marketValue / quantity on the set's day. */
  snapshotAnchors: Array<{ instrumentId: string; date: LocalDate; price: Decimal; currency: string }>;
  /**
   * Movements of money between two of the user's own accounts, each named by its two ledger
   * rows: the recorded links whose rows are both in `transactions` and still one movement
   * (`applicableLinks`). They change no account-day or position-day figure; the engine reports
   * each leg's day and base-currency value in `ValuationResult.transfers`.
   */
  transferLinks?: Array<{ linkId: string; outTransactionId: string; inTransactionId: string }>;
  /** The user's recorded links, including those whose rows are gone or no longer match. */
  transferLinksRecorded?: number;
  /**
   * The user's transfer decisions checked against this ledger, and the pairs suggested for
   * review (`reviewTransfers`). Not read by the engine: the build stores it with the snapshot
   * (`transferSummaryOf` in `src/lib/valuation/snapshot.ts`).
   */
  transferReview?: TransferReview;
};

/** Link statuses whose listing is used for market prices (TECH_PLAN 3.1). */
export const MARKET_LINK_STATUSES: ReadonlySet<MarketLinkStatus> = new Set<MarketLinkStatus>([
  "RESOLVED",
  "RESOLVED_UNVERIFIED",
  "MANUAL"
]);

export function isMarketLink(link: ValuationLink | undefined): link is ValuationLink & { marketSymbolId: string } {
  return Boolean(link && link.marketSymbolId && MARKET_LINK_STATUSES.has(link.status));
}

/** The settings a valuation is computed under. */
export type ValuationSettings = { baseCurrency: string; timeZone: string };

/** The settings as stored (the user's base currency, the settings row's time zone or null) in the form a valuation uses. */
export function valuationSettingsOf(stored: { baseCurrency: string; timeZone: string | null | undefined }): ValuationSettings {
  return { baseCurrency: stored.baseCurrency.trim().toUpperCase(), timeZone: stored.timeZone ?? DEFAULT_VALUATION_TIME_ZONE };
}

/** The user's base currency and valuation time zone (settings row optional). */
export async function loadValuationSettings(prisma: PrismaClient | Prisma.TransactionClient, userId: string): Promise<ValuationSettings> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { baseCurrency: true, analyticsSettings: { select: { timeZone: true } } }
  });
  if (!user) throw new Error(`User ${userId} not found`);
  return valuationSettingsOf({ baseCurrency: user.baseCurrency, timeZone: user.analyticsSettings?.timeZone });
}

/**
 * Reads everything one user's valuation needs: the user's ledger through the ledger loader
 * (`src/lib/ledger/loader.ts`), and shared reference data (the instrument catalogue, links,
 * closes, splits, FX) for the instruments that ledger references. Nothing here writes.
 *
 * `settings`: the settings to compute under, as the caller read them. A build passes those its
 * fingerprint was made from (`readValuationFingerprint`), so the figures, the stored metadata,
 * and the fingerprint all name one read of them; without it they are read here.
 */
export async function loadValuationInputs(
  prisma: PrismaClient | Prisma.TransactionClient,
  vault: VaultContext,
  opts?: { valuationDate?: LocalDate; settings?: ValuationSettings }
): Promise<ValuationInputs> {
  const userId = vault.userId;
  const { baseCurrency, timeZone } = opts?.settings ?? (await loadValuationSettings(prisma, userId));
  const valuationDate = opts?.valuationDate ?? todayIn(timeZone);
  const priceCutoff = toDbDate(valuationDate);

  const [rows, accountRows, evidenceRows, decisions, choices] = await Promise.all([
    loadTransactions(prisma, vault),
    loadAccounts(prisma, vault),
    loadPositionEvidence(prisma, vault),
    loadTransferDecisions(prisma, vault),
    loadListingChoices(prisma, vault)
  ]);
  // A link names its rows by account and dedupe key. One whose row is gone (rolled back and not
  // re-imported), or whose rows are no longer a withdrawal and a deposit of the same money (a
  // re-import can correct a row and keep its name), is left out, and the pair counts as money
  // out and in again.
  const accountById = new Map(accountRows.map((account) => [account.id, account]));
  const transferAccounts = new Map(accountRows.map((account) => [account.id, { currency: account.currency, institutionSlug: account.institution.slug }]));
  // Each row's settled cash, as the engine's stepper settles it with the same account.
  const transferReview = reviewTransfers(cashRowsOf(rows, timeZone, transferAccounts), decisions);
  const referenced = [...new Set(rows.map((row) => row.instrumentId).filter((id): id is string => id !== null))];
  // The instrument catalogue is shared reference data.
  const catalogue = new Map(
    (referenced.length
      ? await prisma.instrument.findMany({ where: { id: { in: referenced } }, select: { id: true, name: true, symbol: true, isin: true, currency: true } })
      : []
    ).map((instrument) => [instrument.id, instrument])
  );

  const transactions: ValuationTransaction[] = rows.map((row) => {
    const account = accountById.get(row.accountId);
    if (!account) throw new Error("A transaction references an account the user does not own");
    const instrument = row.instrumentId ? catalogue.get(row.instrumentId) ?? null : null;
    return {
      id: row.id,
      tradeDate: row.tradeDate,
      localDate: toLocalDate(row.tradeDate, timeZone),
      accountId: row.accountId,
      instrumentId: row.instrumentId,
      type: row.type,
      currency: row.currency,
      quantity: row.quantity,
      price: row.price,
      amount: row.amount,
      fees: row.fees,
      taxes: row.taxes,
      fxRate: row.fxRate,
      account: {
        name: account.name,
        currency: account.currency,
        institution: { name: account.institution.name, slug: account.institution.slug }
      },
      instrument: instrument ? { id: instrument.id, name: instrument.name, symbol: instrument.symbol, currency: instrument.currency } : null
    };
  });

  const accounts = new Map<string, ValuationAccount>();
  for (const account of accountRows) {
    accounts.set(account.id, {
      name: account.name,
      currency: account.currency,
      institutionSlug: account.institution.slug,
      accountType: account.accountType
    });
  }

  const instruments = new Map<string, ValuationInstrument>();
  for (const row of rows) {
    const instrument = row.instrumentId ? catalogue.get(row.instrumentId) : undefined;
    if (instrument && !instruments.has(instrument.id)) {
      instruments.set(instrument.id, { name: instrument.name, symbol: instrument.symbol, isin: instrument.isin });
    }
  }
  const instrumentIds = [...instruments.keys()];

  const linkRows = instrumentIds.length
    ? await prisma.instrumentMarketLink.findMany({
        where: { instrumentId: { in: instrumentIds } },
        include: { marketSymbol: { select: { symbol: true, quoteCurrency: true, providerCurrencyRaw: true, currencyInferred: true, exchangeTimezone: true } } }
      })
    : [];
  const links = new Map<string, ValuationLink>();
  const exchangeTimeZones = new Map<string, string | null>();
  for (const link of linkRows) {
    links.set(link.instrumentId, {
      marketSymbolId: link.marketSymbolId,
      status: link.status,
      quoteCurrency: link.marketSymbol?.quoteCurrency ?? null,
      quoteCurrencyFromProvider: link.marketSymbol ? listingCurrencyOrigin(link.marketSymbol) === "provider" : false,
      symbol: link.marketSymbol?.symbol ?? null
    });
    if (link.marketSymbolId) exchangeTimeZones.set(link.marketSymbolId, link.marketSymbol?.exchangeTimezone ?? null);
  }
  // The user's own choices replace the shared link for this user (docs/ARCHITECTURE.md "Listing
  // Choices"); the chosen listings are shared reference data, looked up by provider and symbol.
  const chosen = choices.filter((choice) => instruments.has(choice.instrumentId));
  const chosenListings = await loadChosenListings(prisma, chosen);
  for (const [listingId, zone] of applyListingChoices(links, chosen, chosenListings, new Set(instrumentIds)).exchangeTimeZones) exchangeTimeZones.set(listingId, zone);

  const listingIds = [
    ...new Set(
      [...links.values()].filter(isMarketLink).map((link) => link.marketSymbolId)
    )
  ];

  const [priceRows, splitRows, fxRows, snapshotRows, quoteRows, liveRateRows] = await Promise.all([
    listingIds.length
      ? prisma.marketPrice.findMany({
          where: { marketSymbolId: { in: listingIds }, date: { lte: priceCutoff } },
          select: { marketSymbolId: true, date: true, close: true },
          orderBy: [{ marketSymbolId: "asc" }, { date: "asc" }]
        })
      : Promise.resolve([]),
    listingIds.length
      ? prisma.marketSplit.findMany({
          where: { marketSymbolId: { in: listingIds } },
          orderBy: [{ marketSymbolId: "asc" }, { exDate: "asc" }]
        })
      : Promise.resolve([]),
    prisma.fxRate.findMany({
      where: { base: "EUR", date: { lte: priceCutoff } },
      select: { source: true, quote: true, date: true, rate: true },
      orderBy: [{ date: "asc" }]
    }),
    Promise.resolve(evidenceRows.filter((row) => instruments.has(row.instrumentId))),
    // Live quotes and rates (WP31): shared rows, one per listing and one per currency.
    listingIds.length ? prisma.marketQuote.findMany({ where: { marketSymbolId: { in: listingIds } } }) : Promise.resolve([]),
    prisma.liveFxRate.findMany()
  ]);

  const prices = new Map<string, Array<{ date: LocalDate; close: Decimal }>>();
  for (const row of priceRows) {
    let list = prices.get(row.marketSymbolId);
    if (!list) {
      list = [];
      prices.set(row.marketSymbolId, list);
    }
    list.push({ date: fromDbDate(row.date), close: D(row.close) });
  }

  const providerSplits = new Map<string, Array<{ exDate: LocalDate; ratio: Decimal }>>();
  for (const row of splitRows) {
    const denominator = D(row.denominator);
    if (denominator.isZero()) continue;
    let list = providerSplits.get(row.marketSymbolId);
    if (!list) {
      list = [];
      providerSplits.set(row.marketSymbolId, list);
    }
    list.push({ exDate: fromDbDate(row.exDate), ratio: D(row.numerator).div(denominator) });
  }

  // One rate per currency and day; the ECB source wins if another source ever shares a day.
  const fxByKey = new Map<string, { date: LocalDate; quote: string; rate: Decimal; ecb: boolean }>();
  for (const row of fxRows) {
    const date = fromDbDate(row.date);
    const key = `${row.quote}|${date}`;
    const ecb = row.source === ECB_FX_SOURCE;
    const existing = fxByKey.get(key);
    if (!existing || (ecb && !existing.ecb)) fxByKey.set(key, { date, quote: row.quote, rate: D(row.rate), ecb });
  }

  const fxRowList = [...fxByKey.values()].map(({ date, quote, rate }) => ({ date, quote, rate }));

  const quotes = new Map<string, ValuationQuote>();
  for (const row of quoteRows) {
    quotes.set(row.marketSymbolId, {
      marketSymbolId: row.marketSymbolId,
      price: D(row.price),
      currencyRaw: row.currencyRaw,
      quotedAt: row.quotedAt,
      sessionDate: fromDbDate(row.sessionDate),
      sessionEnd: row.sessionEnd,
      delayed: row.delayed
    });
  }
  const liveRates = new Map<string, ValuationLiveRate>();
  for (const row of liveRateRows) liveRates.set(row.quote, { quote: row.quote, rate: D(row.rate), quotedAt: row.quotedAt, sessionEnd: row.sessionEnd });
  applyUserPriceChecks({ links, prices, exchangeTimeZones, fxRows: fxRowList, transactions: rows });

  // Latest broker evidence per instrument and day.
  const anchorsByKey = new Map<string, { instrumentId: string; date: LocalDate; price: Decimal; currency: string; asOf: number }>();
  for (const row of snapshotRows) {
    const quantity = D(row.quantity);
    if (quantity.isZero() || row.marketValue === null || !row.currency) continue;
    const price = D(row.marketValue).div(quantity);
    if (!price.gt(0)) continue;
    const date = toLocalDate(row.asOf, timeZone);
    const key = `${row.instrumentId}|${date}`;
    const asOf = row.asOf.getTime();
    const existing = anchorsByKey.get(key);
    if (!existing || asOf > existing.asOf) {
      anchorsByKey.set(key, { instrumentId: row.instrumentId, date, price, currency: row.currency, asOf });
    }
  }

  return {
    userId,
    baseCurrency,
    timeZone,
    valuationDate,
    transactions,
    accounts,
    instruments,
    links,
    prices,
    providerSplits,
    fxRows: fxRowList,
    quotes,
    liveRates,
    snapshotAnchors: [...anchorsByKey.values()]
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.instrumentId < b.instrumentId ? -1 : 1))
      .map(({ instrumentId, date, price, currency }) => ({ instrumentId, date, price, currency })),
    transferLinks: applicableLinks(transferReview),
    transferLinksRecorded: transferReview.links.length,
    transferReview
  };
}

/** The stored listings the given choices name, keyed by `chosenListingKey`. */
async function loadChosenListings(
  prisma: PrismaClient | Prisma.TransactionClient,
  choices: ReadonlyArray<{ choice: { kind: "LISTING"; provider: string; symbol: string } | { kind: "NO_MARKET_DATA" } }>
): Promise<Map<string, ChosenListing>> {
  const wanted = new Map<string, { provider: string; symbol: string }>();
  for (const { choice } of choices) if (choice.kind === "LISTING") wanted.set(chosenListingKey(choice.provider, choice.symbol), { provider: choice.provider, symbol: choice.symbol });
  if (wanted.size === 0) return new Map();
  const rows = await prisma.marketSymbol.findMany({
    where: { OR: [...wanted.values()].map(({ provider, symbol }) => ({ provider, symbol })) },
    select: { id: true, provider: true, symbol: true, quoteCurrency: true, providerCurrencyRaw: true, currencyInferred: true, exchangeTimezone: true }
  });
  return new Map(
    rows.map((row) => [
      chosenListingKey(row.provider, row.symbol),
      { marketSymbolId: row.id, symbol: row.symbol, quoteCurrency: row.quoteCurrency, exchangeTimezone: row.exchangeTimezone, quoteCurrencyFromProvider: listingCurrencyOrigin(row) === "provider" }
    ])
  );
}

/**
 * Review finding 4: a shared link is resolved once, by whichever user imported the instrument
 * first, and cross-checked against that user's trades only. So for every user it values, the
 * valuation runs the same cross-check against this user's own priced trades (BUY and SELL with
 * a positive price) and the listing's stored closes, in this user's request. When the check
 * fails, the link counts as PRICE_CHECK_FAILED for this user: the position is valued from ledger
 * prices (an estimate) with an issue, never from the listing's closes. A user whose trades agree
 * is valued from the link as before. A user with no trade price the listing can be compared with
 * (no priced trade, or none on a day the listing has a close) is valued from the link too, but
 * the link is marked `NOT_CHECKED` for them, so the valuation says so in an information-level
 * issue (remaining gap of review finding 4).
 *
 * A listing the user chose themselves (origin `USER_LISTING`) is checked the same way, but a
 * failed check only marks it (`userPriceCheck` `FAILED`, status kept `MANUAL`): the user's
 * explicit choice still prices the position, with a warning (WP28).
 *
 * Stored closes carry no session range, so each trade's deviation is its distance from the close
 * (the resolution check, with a provider's range, can only be more lenient).
 */
export function applyUserPriceChecks(params: {
  links: Map<string, ValuationLink>;
  prices: Map<string, Array<{ date: LocalDate; close: Decimal }>>;
  exchangeTimeZones: Map<string, string | null>;
  fxRows: Array<{ date: LocalDate; quote: string; rate: Decimal }>;
  transactions: ReadonlyArray<{ instrumentId: string | null; type: string; tradeDate: Date; price: Decimal | null; currency: string; priceQuote?: { price: Decimal; currency: string } | null }>;
}): void {
  const trades = new Map<string, PricedTrade[]>();
  for (const tx of params.transactions) {
    if (!tx.instrumentId || (tx.type !== "BUY" && tx.type !== "SELL")) continue;
    // The price as quoted, in its own currency (a foreign share in a sterling account is checked in its currency).
    const quote = tx.priceQuote !== undefined ? tx.priceQuote : tx.price ? { price: tx.price, currency: tx.currency } : null;
    if (!quote || !quote.price.gt(0)) continue;
    const link = params.links.get(tx.instrumentId);
    if (!isMarketLink(link)) continue;
    let list = trades.get(tx.instrumentId);
    if (!list) trades.set(tx.instrumentId, (list = []));
    list.push({ tradeDate: tx.tradeDate, price: quote.price.toString(), currency: quote.currency });
  }
  // Instruments of this user's that a market link values but no trade of theirs can check.
  for (const tx of params.transactions) {
    if (!tx.instrumentId || trades.has(tx.instrumentId)) continue;
    const link = params.links.get(tx.instrumentId);
    if (isMarketLink(link) && !link.userPriceCheck) params.links.set(tx.instrumentId, { ...link, userPriceCheck: "NOT_CHECKED" });
  }
  if (trades.size === 0) return;
  let fx: ReturnType<typeof createEcbLookup> | null = null;
  for (const [instrumentId, list] of trades) {
    const link = params.links.get(instrumentId);
    if (!isMarketLink(link) || !link.quoteCurrency) continue;
    const closes = params.prices.get(link.marketSymbolId);
    if (!closes?.length) continue; // valued from ledger prices anyway (no closes), with its own issue
    const check = crossCheckTrades({
      trades: list,
      closes,
      quoteCurrency: link.quoteCurrency,
      timeZone: params.exchangeTimeZones.get(link.marketSymbolId) ?? "UTC",
      fx: (fx ??= createEcbLookup(params.fxRows))
    });
    if (check.passed === false) params.links.set(instrumentId, link.origin === "USER_LISTING" ? { ...link, userPriceCheck: "FAILED" } : { ...link, status: "PRICE_CHECK_FAILED", userPriceCheck: "FAILED" });
    else if (check.anchors === 0) params.links.set(instrumentId, { ...link, userPriceCheck: "NOT_CHECKED" });
  }
}
