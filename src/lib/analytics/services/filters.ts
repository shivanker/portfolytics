/**
 * Global control options (TECH_PLAN 7.2 `AnalyticsFilters`, BUILD_NOTES section 3): every
 * account the user owns (archived included), wrappers, brokers, benchmarks with their first
 * quote, inception, the valuation date, and the user's analytics settings.
 */
import { fromDbDate } from "@/lib/analytics/dates";
import type { AnalyticsContext } from "@/lib/analytics/services/query";
import { ACCOUNT_TYPES, type AnalyticsFilters, type LocalDate } from "@/lib/analytics/types";

export async function buildFilters(ctx: AnalyticsContext): Promise<AnalyticsFilters> {
  const firstQuotes = ctx.benchmarks.length
    ? await ctx.prisma.marketPrice.groupBy({ by: ["marketSymbolId"], where: { marketSymbolId: { in: ctx.benchmarks.map((b) => b.marketSymbolId) } }, _min: { date: true } })
    : [];
  const firstBy = new Map(firstQuotes.map((q) => [q.marketSymbolId, q._min.date ? fromDbDate(q._min.date) : null]));
  const brokers = new Map<string, { slug: string; name: string }>();
  for (const a of ctx.accounts) brokers.set(a.broker.slug, a.broker);
  const wrappers = new Set(ctx.accounts.map((a) => a.wrapper));
  const inception = ctx.accounts.map((a) => a.firstActivity).filter((d): d is LocalDate => d !== null).sort()[0] ?? null;
  return {
    accounts: ctx.accounts.map((a) => ({
      id: a.id,
      name: a.name,
      wrapper: a.wrapper,
      broker: a.broker,
      currency: a.currency,
      archived: a.archived,
      firstActivity: a.firstActivity
    })),
    wrappers: ACCOUNT_TYPES.filter((w) => wrappers.has(w)),
    brokers: [...brokers.values()].sort((x, y) => x.name.localeCompare(y.name)),
    benchmarks: ctx.benchmarks.map((b) => ({
      code: b.code,
      name: b.name,
      symbol: b.symbol,
      isDefault: b.isDefault,
      firstQuoteDate: firstBy.get(b.marketSymbolId) ?? b.historyFrom ?? null
    })),
    inception,
    valuationDate: ctx.run ? ctx.valuationDate : null,
    baseCurrency: ctx.baseCurrency,
    settings: { ...ctx.settings }
  };
}
