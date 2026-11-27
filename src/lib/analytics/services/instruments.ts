/**
 * Instrument identity, market link, and read-time classification for the instruments a page
 * shows. Only instruments the user has transactions or valuation rows for reach here (the
 * callers pass ids taken from the user's own rows).
 */
import type { MarketLinkStatus } from "@prisma/client";
import { defaultSeedIndex, resolveClassification, sanitizeClassification, type PartialClassification } from "@/lib/analytics/classification/resolve";
import { instrumentTypeOf } from "@/lib/analytics/classification/taxonomy";
import type { AnalyticsContext } from "@/lib/analytics/services/query";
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
  const [instruments, overrides] = await Promise.all([
    ctx.prisma.instrument.findMany({
      where: { id: { in: unique } },
      include: { marketLink: { include: { marketSymbol: { select: { id: true, symbol: true, quoteCurrency: true, currencyInferred: true } } } } }
    }),
    ctx.prisma.userInstrumentClassification.findMany({ where: { userId: ctx.userId, instrumentId: { in: unique } } })
  ]);
  const overrideById = new Map(overrides.map((o) => [o.instrumentId, o]));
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
    const identity = { id: i.id, name: i.name, symbol: i.symbol, isin: i.isin, figi: i.figi, exchange: i.exchange, currency: i.marketLink?.marketSymbol?.quoteCurrency ?? i.currency };
    const hints = hintsOf(i.marketLink?.providerHints);
    const classification = resolveClassification({ instrument: identity, hints, seed: defaultSeedIndex, override });
    const supplied = override ? resolveClassification({ instrument: identity, hints, seed: defaultSeedIndex, override: null }) : classification;
    out.set(i.id, {
      id: i.id,
      name: i.name,
      symbol: i.symbol,
      isin: i.isin,
      figi: i.figi,
      exchange: i.exchange,
      currency: i.currency,
      market: {
        status: i.marketLink?.status ?? "NONE",
        marketSymbolId: i.marketLink?.marketSymbol?.id ?? null,
        symbol: i.marketLink?.marketSymbol?.symbol ?? null,
        quoteCurrency: i.marketLink?.marketSymbol?.quoteCurrency ?? null,
        currencyInferred: i.marketLink?.marketSymbol?.currencyInferred ?? false
      },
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

/** Changes whenever the user's overrides change, so memoised allocations stay correct. */
export async function classificationVersion(ctx: AnalyticsContext): Promise<string> {
  const agg = await ctx.prisma.userInstrumentClassification.aggregate({
    where: { userId: ctx.userId },
    _count: { _all: true },
    _max: { updatedAt: true }
  });
  return `${agg._count._all}:${agg._max.updatedAt?.toISOString() ?? "-"}`;
}
