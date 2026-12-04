/**
 * Instrument identity, market link, and read-time classification for the instruments a page
 * shows. Only instruments the user has transactions or valuation rows for reach here (the
 * callers pass ids taken from the user's own rows).
 *
 * `market` is the listing that prices the user's position: the user's own listing choice when
 * they made one (`source: "YOUR_CHOICE"`, docs/ARCHITECTURE.md "Listing Choices"), else the
 * shared link (`source: "SHARED"`), as the valuation reads them.
 */
import type { MarketLinkStatus } from "@prisma/client";
import { defaultSeedIndex, resolveClassification, sanitizeClassification, type PartialClassification } from "@/lib/analytics/classification/resolve";
import { instrumentTypeOf } from "@/lib/analytics/classification/taxonomy";
import { loadListingChoices } from "@/lib/ledger/loader";
import { memo } from "@/lib/analytics/services/memo";
import type { AnalyticsContext } from "@/lib/analytics/services/query";
import { requestClassifications } from "@/lib/analytics/services/request";
import type { VaultListingChoice } from "@/lib/vault/repos/listing-choices";
import type { ClassificationField, InstrumentTypeBucket, ProviderHints, ResolvedClassification } from "@/lib/analytics/types";

export type InstrumentInfo = {
  id: string;
  name: string;
  symbol: string | null;
  isin: string | null;
  figi: string | null;
  exchange: string | null;
  currency: string | null;
  market: {
    status: MarketLinkStatus | "NONE";
    marketSymbolId: string | null;
    symbol: string | null;
    quoteCurrency: string | null;
    currencyInferred: boolean;
    /** The shared link, or the user's own listing choice. */
    source: "SHARED" | "YOUR_CHOICE";
  };
  classification: ResolvedClassification;
  supplied: ResolvedClassification;
  override: PartialClassification | null;
  overrideUpdatedAt: string | null;
  vehicle: string;
  instrumentType: InstrumentTypeBucket;
};

function hintsOf(value: unknown): ProviderHints | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as ProviderHints) : null;
}

export async function loadInstruments(ctx: AnalyticsContext, ids: Iterable<string>): Promise<Map<string, InstrumentInfo>> {
  const unique = [...new Set(ids)];
  const out = new Map<string, InstrumentInfo>();
  if (unique.length === 0) return out;
  const [instruments, overrides, choices] = await Promise.all([
    ctx.prisma.instrument.findMany({
      where: { id: { in: unique } },
      include: {
        marketLink: { include: { marketSymbol: { select: { id: true, symbol: true, quoteCurrency: true, currencyInferred: true } } } },
        // An instrument first known by a broker's contract id holds an ISIN it learned later as an alias only.
        aliases: { where: { source: "canonical", aliasType: "isin" }, select: { aliasValue: true }, orderBy: { aliasValue: "asc" }, take: 1 }
      }
    }),
    memo(ctx, `classifications|${ctx.userId}`, () => requestClassifications(ctx.prisma, ctx.vault)),
    memo(ctx, `listingChoices|${ctx.userId}`, () => loadListingChoices(ctx.prisma, ctx.vault))
  ]);
  const asked = new Set(unique);
  const choiceById = new Map(choices.filter((choice) => asked.has(choice.instrumentId)).map((choice) => [choice.instrumentId, choice.choice]));
  const chosenSymbols = [...new Set([...choiceById.values()].flatMap((choice) => (choice.kind === "LISTING" ? [choice.symbol] : [])))];
  // Chosen listings are shared reference data, named by provider and symbol.
  const chosenListings = new Map(
    (chosenSymbols.length
      ? await ctx.prisma.marketSymbol.findMany({ where: { provider: "yahoo", symbol: { in: chosenSymbols } }, select: { id: true, symbol: true, quoteCurrency: true, currencyInferred: true } })
      : []
    ).map((listing) => [listing.symbol, listing])
  );
  const wanted = new Set(unique);
  const overrideById = new Map(overrides.filter((o) => wanted.has(o.instrumentId)).map((o) => [o.instrumentId, o]));
  for (const i of instruments) {
    const row = overrideById.get(i.id);
    const override: PartialClassification | null = row
      ? sanitizeClassification(
          Object.fromEntries(
            (["assetClass", "vehicle", "sector", "region", "country"] as ClassificationField[])
              .filter((f) => row[f] !== null)
              .map((f) => [f, row[f] as string])
          )
        )
      : null;
    const isin = i.isin ?? i.aliases[0]?.aliasValue ?? null;
    const market = marketOf(i.marketLink, choiceById.get(i.id), chosenListings);
    const identity = { id: i.id, name: i.name, symbol: i.symbol, isin, figi: i.figi, exchange: i.exchange, currency: market.quoteCurrency ?? i.currency };
    const hints = hintsOf(i.marketLink?.providerHints);
    const classification = resolveClassification({ instrument: identity, hints, seed: defaultSeedIndex, override });
    const supplied = override ? resolveClassification({ instrument: identity, hints, seed: defaultSeedIndex, override: null }) : classification;
    out.set(i.id, {
      id: i.id,
      name: i.name,
      symbol: i.symbol,
      isin,
      figi: i.figi,
      exchange: i.exchange,
      currency: i.currency,
      market,
      classification,
      supplied,
      override: override && Object.keys(override).length > 0 ? override : null,
      overrideUpdatedAt: row ? row.updatedAt.toISOString() : null,
      vehicle: classification.vehicle.value,
      instrumentType: instrumentTypeOf(classification.vehicle.value)
    });
  }
  return out;
}

type StoredListing = { id: string; symbol: string; quoteCurrency: string | null; currencyInferred: boolean };

/** The listing that prices the user's position, as `applyListingChoices` gives the valuation. */
function marketOf(
  link: { status: MarketLinkStatus; marketSymbol: StoredListing | null } | null,
  choice: VaultListingChoice["choice"] | undefined,
  chosenListings: ReadonlyMap<string, StoredListing>
): InstrumentInfo["market"] {
  if (choice?.kind === "NO_MARKET_DATA") return { status: "NO_MARKET_DATA", marketSymbolId: null, symbol: null, quoteCurrency: null, currencyInferred: false, source: "YOUR_CHOICE" };
  if (choice?.kind === "LISTING") {
    const listing = choice.provider === "yahoo" ? chosenListings.get(choice.symbol) : undefined;
    return listing
      ? { status: "MANUAL", marketSymbolId: listing.id, symbol: listing.symbol, quoteCurrency: listing.quoteCurrency, currencyInferred: listing.currencyInferred, source: "YOUR_CHOICE" }
      : { status: "UNRESOLVED", marketSymbolId: null, symbol: choice.symbol, quoteCurrency: null, currencyInferred: false, source: "YOUR_CHOICE" };
  }
  return {
    status: link?.status ?? "NONE",
    marketSymbolId: link?.marketSymbol?.id ?? null,
    symbol: link?.marketSymbol?.symbol ?? null,
    quoteCurrency: link?.marketSymbol?.quoteCurrency ?? null,
    currencyInferred: link?.marketSymbol?.currencyInferred ?? false,
    source: "SHARED"
  };
}
