/**
 * Manual market links (TECH_PLAN 2.4 candidate 5, 2.8, 7.4). Instruments and links are global,
 * so only an ADMIN may set them. A manual symbol is fetched and cross-checked like any
 * candidate, against the acting admin's own trades in the instrument (no other user's ledger
 * is read); a failing check is refused unless forced, and whether it passed is recorded
 * either way. The figures go back in the response only; the shared link stores none of them.
 * Without such trades the symbol is fetched from the link's recorded need and linked
 * unverified.
 *
 * A listing whose provider states no quote currency is linked only with a currency the admin
 * states (`currency`, a three-letter code checked here, before any request): the listing then
 * records it as the admin's statement (no provider text, `listingCurrencyOrigin` "admin"), and no
 * automatic resolution relies on it. A stated currency that contradicts the provider's is refused.
 *
 * Every write takes the locks in the order every link writer uses (`lockInstrumentForLink`): the
 * instrument, the link, the listing; and increments the link's revision, so a resolution made
 * meanwhile does not publish over it. A write publishes only over the link revision read before
 * its provider request, and a symbol's only while the listing's currency fields are those its
 * check read (when the chart stated none); otherwise it is refused with 409 and the admin runs it
 * again.
 */
import { MarketLinkStatus, Prisma, UserRole, type PrismaClient, type User } from "@prisma/client";
import type { ProviderHints } from "@/lib/analytics/types";
import { RateLimitedAbort } from "@/lib/market-data/http";
import type { InstrumentFacts } from "@/lib/market-data/facts";
import type { MarketDataProviders } from "@/lib/market-data/providers/types";
import { normalizeQuoteCurrency } from "@/lib/market-data/currency";
import { isCurrencyCode } from "@/lib/ledger/identifiers";
import {
  createResolutionContext,
  evaluateCandidate,
  lockInstrumentForLink,
  lockLink,
  storeAcceptedListing,
  type CandidateRecord,
  type PriceCheck
} from "@/lib/market-data/resolution";
import { instrumentNeeds, lowerInstrumentNeed } from "@/lib/market-data/needs";
import {
  listingCurrencyOrigin,
  NO_LISTING_CURRENCY,
  sameListingCurrency,
  TRANSACTION_OPTIONS,
  YAHOO,
  type ListingCurrency,
  type ListingCurrencyOrigin
} from "@/lib/market-data/store";

/** Carries an HTTP status for the API route (`jsonError` reads `status`). */
export class MarketLinkError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly priceCheck: PriceCheck | null = null,
    readonly candidate: CandidateRecord | null = null
  ) {
    super(message);
    this.name = "MarketLinkError";
  }
}

export const YAHOO_SYMBOL_PATTERN = /^[A-Za-z0-9^=][A-Za-z0-9.\-=^]{0,31}$/;

/**
 * `currency`: the quote currency the admin states for a listing whose provider states none (an
 * ISO code, or `GBp` for pence).
 */
export type ManualLinkInput = { symbol: string; force?: boolean; currency?: string } | { noMarketData: true };

export type ManualLinkResult = {
  status: MarketLinkStatus;
  priceCheck: PriceCheck | null;
  symbol: string | null;
  candidate: CandidateRecord | null;
  forced: boolean;
};

export async function setManualMarketLink(p: {
  prisma: PrismaClient;
  /** Needed only for a symbol; `{ noMarketData: true }` makes no request. */
  providers?: MarketDataProviders;
  actor: Pick<User, "id" | "role">;
  instrumentId: string;
  input: ManualLinkInput;
  note?: string;
  now?: Date;
  /** The acting admin's facts for this instrument (`src/lib/ledger/instrument-facts.ts`), if any. */
  facts?: InstrumentFacts;
}): Promise<ManualLinkResult> {
  const { prisma } = p;
  const now = p.now ?? new Date();
  if (p.actor.role !== UserRole.ADMIN) throw new MarketLinkError("Only an admin can change market links", 403);
  const instrument = await prisma.instrument.findUnique({
    where: { id: p.instrumentId },
    select: { id: true, name: true, symbol: true, exchange: true, currency: true, figi: true, isin: true }
  });
  if (!instrument) throw new MarketLinkError("Instrument not found", 404);
  const existing = await prisma.instrumentMarketLink.findUnique({ where: { instrumentId: instrument.id } });
  const note = p.note?.trim() ? p.note.trim().slice(0, 500) : existing?.note ?? null;
  // The decision is made over the link as read here: a decision recorded meanwhile wins.
  const readRevision = existing?.revision ?? null;
  const lockUnchangedLink = async (tx: Prisma.TransactionClient) => {
    await lockInstrumentForLink(tx, instrument.id);
    const current = await lockLink(tx, instrument.id);
    if ((current?.revision ?? null) !== readRevision) {
      throw new MarketLinkError("The instrument's market link changed while this request was made; run it again", 409);
    }
  };

  if ("noMarketData" in p.input) {
    const data = {
      marketSymbolId: null,
      status: MarketLinkStatus.NO_MARKET_DATA,
      method: "manual",
      priceCheckPassed: null,
      manualByUserId: p.actor.id,
      note,
      checkedAt: now,
      nextAttemptAt: null
    };
    await prisma.$transaction(async (tx) => {
      await lockUnchangedLink(tx);
      await tx.instrumentMarketLink.upsert({
        where: { instrumentId: instrument.id },
        update: { ...data, revision: { increment: 1 } },
        create: { instrumentId: instrument.id, candidates: [], ...data, revision: 1 }
      });
    }, TRANSACTION_OPTIONS);
    return { status: MarketLinkStatus.NO_MARKET_DATA, priceCheck: null, symbol: null, candidate: null, forced: false };
  }

  const symbol = p.input.symbol.trim();
  if (!YAHOO_SYMBOL_PATTERN.test(symbol)) throw new MarketLinkError("Not a valid provider symbol", 400);
  let statedCurrency: string | null = null;
  if (p.input.currency !== undefined) {
    // A three-letter code (`GBp` for pence reads as GBX): nothing else reaches a provider request,
    // the FX audit, or the shared listing.
    statedCurrency = normalizeQuoteCurrency(p.input.currency.trim());
    if (!statedCurrency || !isCurrencyCode(statedCurrency)) throw new MarketLinkError("Not a currency code", 400);
  }
  if (!p.providers) throw new MarketLinkError("Market data is not available", 503);
  const recorded = (await instrumentNeeds(prisma, [instrument.id])).get(instrument.id) ?? null;
  let facts: InstrumentFacts;
  if (p.facts && p.facts.instrument.id === instrument.id) {
    facts = recorded && recorded < p.facts.neededFrom ? { ...p.facts, neededFrom: recorded } : p.facts;
  } else if (recorded) {
    facts = { instrument, firstTransaction: recorded, lastTransaction: now, neededFrom: recorded, trades: [], held: true };
  } else {
    throw new MarketLinkError("The instrument has no transactions to price", 422);
  }

  const ctx = createResolutionContext({ prisma, providers: p.providers, now });
  let evaluation;
  try {
    evaluation = await evaluateCandidate(ctx, facts, symbol, "manual", { statedCurrency });
  } catch (error) {
    if (error instanceof RateLimitedAbort) throw new MarketLinkError("The price provider is rate limiting; try again later", 503);
    throw error;
  }

  const force = p.input.force === true;
  // A stated currency must agree with whatever currency the closes were read in.
  const readIn = evaluation.accepted ? evaluation.quoteCurrency : evaluation.fetched?.quoteCurrency ?? null;
  if (statedCurrency && readIn && readIn !== statedCurrency) {
    throw new MarketLinkError(`Refusing to link ${symbol}: the provider states its currency as ${readIn}, not ${statedCurrency}`, 422, null, evaluation.record);
  }
  let accepted: {
    result: Extract<typeof evaluation, { accepted: true }>["result"];
    processed: Extract<typeof evaluation, { accepted: true }>["processed"];
    range: { from: string; to: string };
    fetchId: string | null;
    version: Extract<typeof evaluation, { accepted: true }>["version"];
    quoteCurrency: string;
    currencySource: "provider" | "stored" | "admin";
    currencyRead: ListingCurrency | null;
  };
  if (evaluation.accepted) {
    accepted = evaluation;
  } else if (evaluation.failure === "not_found") {
    throw new MarketLinkError(`The provider has no data for ${symbol}`, 422, null, evaluation.record);
  } else if (evaluation.failure === "transient" || evaluation.failure === "error") {
    throw new MarketLinkError(`Fetching ${symbol} failed: ${evaluation.record.detail ?? "unknown error"}`, 502, null, evaluation.record);
  } else if (!force || !evaluation.fetched || !evaluation.fetched.quoteCurrency) {
    const reason = evaluation.failure === "price_check" ? "its prices disagree with the ledger's trade prices" : evaluation.record.detail ?? "it failed validation";
    const hint = evaluation.fetched?.quoteCurrency
      ? " (pass force to link anyway)"
      : evaluation.record.outcome === "no_currency"
        ? " (state the listing's currency to link it)"
        : "";
    throw new MarketLinkError(`Refusing to link ${symbol}: ${reason}${hint}`, 422, evaluation.priceCheck, evaluation.record);
  } else {
    accepted = { ...evaluation.fetched, quoteCurrency: evaluation.fetched.quoteCurrency, currencySource: evaluation.fetched.currencySource ?? "provider" };
  }

  const candidate = evaluation.record;
  const priceCheck = evaluation.priceCheck;
  const hints: ProviderHints = {
    ...((existing?.providerHints ?? {}) as ProviderHints),
    ...(accepted.result.meta.instrumentType ? { yahooInstrumentType: accepted.result.meta.instrumentType } : {})
  };
  const previousCandidates = Array.isArray(existing?.candidates) ? (existing!.candidates as unknown as CandidateRecord[]) : [];
  const listingSymbol = accepted.result.symbol || symbol;
  await prisma.$transaction(async (tx) => {
    // The order every link writer takes its locks in: the instrument, the link, the listing.
    await lockUnchangedLink(tx);
    // The listing is locked before anything of it or its closes is written, whatever the chart
    // stated, so two manual links to one listing never hold its row and its closes in opposite
    // orders. The row is made first (rolled back on a refusal) so a listing another request
    // creates meanwhile is locked too.
    await tx.marketSymbol.createMany({ data: [{ provider: YAHOO, symbol: listingSymbol }], skipDuplicates: true });
    const rows = await tx.$queryRaw<ListingCurrency[]>`
      SELECT "quoteCurrency", "providerCurrencyRaw", "currencyInferred" FROM "MarketSymbol" WHERE "provider" = ${YAHOO} AND "symbol" = ${listingSymbol} FOR UPDATE`;
    // The chart stated no currency, so the check read the listing's: it holds only while the
    // listing records the same currency from the same source.
    if (accepted.currencyRead !== null && !sameListingCurrency(rows[0] ?? NO_LISTING_CURRENCY, accepted.currencyRead)) {
      throw new MarketLinkError(`The currency recorded for ${listingSymbol} changed while it was checked; run the command again`, 409, null, candidate);
    }
    const stored = await storeAcceptedListing(tx, {
      symbol,
      result: accepted.result,
      processed: accepted.processed,
      range: accepted.range,
      fetchId: accepted.fetchId,
      version: accepted.version,
      statedCurrency: accepted.currencySource === "admin" ? accepted.quoteCurrency : null,
      now
    });
    const data = {
      marketSymbolId: stored.marketSymbolId,
      status: MarketLinkStatus.MANUAL,
      method: "manual",
      candidates: [...previousCandidates.filter((entry) => entry.method !== "manual"), evaluation.sharedRecord] as unknown as Prisma.InputJsonValue,
      priceCheckPassed: priceCheck?.passed ?? null,
      providerHints: hints as Prisma.InputJsonValue,
      manualByUserId: p.actor.id,
      note,
      checkedAt: now,
      nextAttemptAt: null
    };
    await tx.instrumentMarketLink.upsert({
      where: { instrumentId: instrument.id },
      update: { ...data, revision: { increment: 1 } },
      create: { instrumentId: instrument.id, ...data, neededFrom: facts.neededFrom, revision: 1 }
    });
    // The need only ever moves earlier: an import may have lowered it since it was read.
    await lowerInstrumentNeed(tx, instrument.id, facts.neededFrom);
  }, TRANSACTION_OPTIONS);
  return {
    status: MarketLinkStatus.MANUAL,
    priceCheck,
    symbol: accepted.result.symbol || symbol,
    candidate,
    forced: !evaluation.accepted
  };
}

export type MarketLinkRow = {
  instrumentId: string;
  name: string;
  symbol: string | null;
  exchange: string | null;
  currency: string | null;
  link: {
    status: MarketLinkStatus;
    method: string | null;
    note: string | null;
    checkedAt: string;
    nextAttemptAt: string | null;
    manual: boolean;
    /** Whether the cross-check passed for whoever resolved or set the link; null when unchecked. */
    priceCheckPassed: boolean | null;
    candidates: unknown;
    providerHints: unknown;
  } | null;
  listing: {
    symbol: string;
    quoteCurrency: string | null;
    currencyInferred: boolean;
    /** Who stated the currency (`listingCurrencyOrigin`): a provider, an admin, or (an earlier build) a user's trades. */
    currencyOrigin: ListingCurrencyOrigin;
    exchangeName: string | null;
    status: string;
    historyFrom: string | null;
    historyTo: string | null;
    lastSuccessAt: string | null;
    lastError: string | null;
  } | null;
};

/** Link and listing status for every instrument in the shared catalogue. No user data. */
export async function listMarketLinks(prisma: PrismaClient): Promise<MarketLinkRow[]> {
  const instruments = await prisma.instrument.findMany({
    select: {
      id: true,
      name: true,
      symbol: true,
      exchange: true,
      currency: true,
      marketLink: { include: { marketSymbol: true } }
    },
    orderBy: [{ symbol: "asc" }, { name: "asc" }]
  });
  const day = (value: Date | null | undefined) => (value ? value.toISOString().slice(0, 10) : null);
  return instruments.map((instrument) => {
    const link = instrument.marketLink;
    const listing = link?.marketSymbol ?? null;
    return {
      instrumentId: instrument.id,
      name: instrument.name,
      symbol: instrument.symbol,
      exchange: instrument.exchange,
      currency: instrument.currency,
      link: link
        ? {
            status: link.status,
            method: link.method,
            note: link.note,
            checkedAt: link.checkedAt.toISOString(),
            nextAttemptAt: link.nextAttemptAt?.toISOString() ?? null,
            manual: link.manualByUserId !== null,
            priceCheckPassed: link.priceCheckPassed,
            candidates: link.candidates,
            providerHints: link.providerHints
          }
        : null,
      listing: listing
        ? {
            symbol: listing.symbol,
            quoteCurrency: listing.quoteCurrency,
            currencyInferred: listing.currencyInferred,
            currencyOrigin: listingCurrencyOrigin(listing),
            exchangeName: listing.exchangeName,
            status: listing.status,
            historyFrom: day(listing.historyFrom),
            historyTo: day(listing.historyTo),
            lastSuccessAt: listing.lastSuccessAt?.toISOString() ?? null,
            lastError: listing.lastError
          }
        : null
    };
  });
}
