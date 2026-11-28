import type { AccountType, MarketLinkStatus, PrismaClient } from "@prisma/client";
import type { LocalDate } from "@/lib/analytics/types";
import { fromDbDate, todayIn, toDbDate, toLocalDate } from "@/lib/analytics/dates";
import { D, Decimal } from "@/lib/decimal";
import { loadAccounts, loadPositionEvidence, loadTransactions } from "@/lib/ledger/loader";
import type { LedgerTransactionInput } from "@/lib/ledger/stepper";
import type { VaultContext } from "@/lib/vault/context";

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
  /** The provider symbol of the linked listing (for issue text and `explain`). */
  symbol?: string | null;
};

export type ValuationInputs = {
  userId: string;
  baseCurrency: string;
  timeZone: string;
  valuationDate: LocalDate;
  /** Ordered by trade date, then creation time, as `getLedgerHoldings()` orders them. */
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
  /** Broker position evidence used for price only: marketValue / quantity on the set's day. */
  snapshotAnchors: Array<{ instrumentId: string; date: LocalDate; price: Decimal; currency: string }>;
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

/** The user's base currency and valuation time zone (settings row optional). */
export async function loadValuationSettings(prisma: PrismaClient, userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { baseCurrency: true, analyticsSettings: { select: { timeZone: true } } }
  });
  if (!user) throw new Error(`User ${userId} not found`);
  return {
    baseCurrency: user.baseCurrency.trim().toUpperCase(),
    timeZone: user.analyticsSettings?.timeZone ?? DEFAULT_VALUATION_TIME_ZONE
  };
}

/**
 * Reads everything one user's valuation needs: the user's ledger through the ledger loader
 * (`src/lib/ledger/loader.ts`), and shared reference data (the instrument catalogue, links,
 * closes, splits, FX) for the instruments that ledger references. Nothing here writes.
 */
export async function loadValuationInputs(
  prisma: PrismaClient,
  vault: VaultContext,
  opts?: { valuationDate?: LocalDate }
): Promise<ValuationInputs> {
  const userId = vault.userId;
  const { baseCurrency, timeZone } = await loadValuationSettings(prisma, userId);
  const valuationDate = opts?.valuationDate ?? todayIn(timeZone);
  const priceCutoff = toDbDate(valuationDate);

  const [rows, accountRows, evidenceRows] = await Promise.all([
    loadTransactions(prisma, vault),
    loadAccounts(prisma, vault),
    loadPositionEvidence(prisma, vault)
  ]);
  const accountById = new Map(accountRows.map((account) => [account.id, account]));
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
        include: { marketSymbol: { select: { symbol: true, quoteCurrency: true } } }
      })
    : [];
  const links = new Map<string, ValuationLink>();
  for (const link of linkRows) {
    links.set(link.instrumentId, {
      marketSymbolId: link.marketSymbolId,
      status: link.status,
      quoteCurrency: link.marketSymbol?.quoteCurrency ?? null,
      symbol: link.marketSymbol?.symbol ?? null
    });
  }

  const listingIds = [
    ...new Set(
      [...links.values()].filter(isMarketLink).map((link) => link.marketSymbolId)
    )
  ];

  const [priceRows, splitRows, fxRows, snapshotRows] = await Promise.all([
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
    Promise.resolve(evidenceRows.filter((row) => instruments.has(row.instrumentId)))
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
    fxRows: [...fxByKey.values()].map(({ date, quote, rate }) => ({ date, quote, rate })),
    snapshotAnchors: [...anchorsByKey.values()]
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.instrumentId < b.instrumentId ? -1 : 1))
      .map(({ instrumentId, date, price, currency }) => ({ instrumentId, date, price, currency }))
  };
}
