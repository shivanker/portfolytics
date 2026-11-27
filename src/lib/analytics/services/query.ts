/**
 * Resolves a parsed analytics query (WP0's `parseAnalyticsSearchParams`) against the user's own
 * accounts, settings, benchmarks, and active valuation run (TECH_PLAN 7.1).
 *
 * - The period is anchored at the active run's valuation date (today in the user's zone when
 *   no run exists). A custom `to` after it is clamped to it, as the URL contract promises; an
 *   unusable custom range falls back to the default period.
 * - The benchmark is the requested code when it exists, else the user's default, else the
 *   seeded default.
 */
import type { PrismaClient, ValuationRun } from "@prisma/client";
import { fromDbDate, todayIn } from "@/lib/analytics/dates";
import { InvalidPeriodError, resolvePeriod } from "@/lib/analytics/math/periods";
import { toStatFloat } from "@/lib/analytics/math/boundary";
import { analyticsDeps, type AnalyticsDeps, type ValuationStateSnapshot } from "@/lib/analytics/services/deps";
import { loadRawAccounts, resolveScope, toAccountInfos, type AccountInfo } from "@/lib/analytics/services/scope";
import { DEFAULT_PERIOD, type AnalyticsQueryInput, type LocalDate, type ResolvedPeriod, type ResolvedQuery } from "@/lib/analytics/types";
import { D } from "@/lib/decimal";

export const DEFAULT_TIME_ZONE = "Europe/London";
export const DEFAULT_CONCENTRATION_THRESHOLD = 0.1;

export type BenchmarkInfo = {
  id: string;
  code: string;
  name: string;
  symbol: string;
  marketSymbolId: string;
  isDefault: boolean;
  historyFrom: LocalDate | null;
};

export type AnalyticsSettingsResolved = {
  defaultBenchmarkCode: string | null;
  concentrationThreshold: number;
  timeZone: string;
};

export type AnalyticsContext = {
  deps: AnalyticsDeps;
  prisma: PrismaClient;
  userId: string;
  baseCurrency: string;
  /** The zone ledger instants are assigned to days in: the active run's, else the setting. */
  timeZone: string;
  settings: AnalyticsSettingsResolved;
  accounts: AccountInfo[];
  accountById: Map<string, AccountInfo>;
  scopeAccounts: AccountInfo[];
  benchmarks: BenchmarkInfo[];
  benchmark: BenchmarkInfo | null;
  state: ValuationStateSnapshot;
  run: ValuationRun | null;
  valuationDate: LocalDate;
  /** First activity of the scope's accounts. */
  inception: LocalDate | null;
  query: ResolvedQuery;
};

export async function loadBenchmarks(prisma: PrismaClient): Promise<BenchmarkInfo[]> {
  const rows = await prisma.benchmark.findMany({
    include: { marketSymbol: { select: { symbol: true, historyFrom: true } } },
    orderBy: [{ sortOrder: "asc" }, { code: "asc" }]
  });
  return rows.map((b) => ({
    id: b.id,
    code: b.code,
    name: b.name,
    symbol: b.marketSymbol.symbol,
    marketSymbolId: b.marketSymbolId,
    isDefault: b.isDefault,
    historyFrom: b.marketSymbol.historyFrom ? fromDbDate(b.marketSymbol.historyFrom) : null
  }));
}

type SettingsRow = { defaultBenchmarkId: string | null; concentrationThreshold: { toString(): string }; timeZone: string } | null;

export async function loadSettings(prisma: PrismaClient, userId: string, benchmarks: BenchmarkInfo[]): Promise<AnalyticsSettingsResolved> {
  return settingsFrom(await prisma.userAnalyticsSettings.findUnique({ where: { userId } }), benchmarks);
}

export function settingsFrom(row: SettingsRow, benchmarks: BenchmarkInfo[]): AnalyticsSettingsResolved {
  const chosen = row?.defaultBenchmarkId ? benchmarks.find((b) => b.id === row.defaultBenchmarkId) : undefined;
  const fallback = benchmarks.find((b) => b.isDefault) ?? benchmarks[0];
  return {
    defaultBenchmarkCode: (chosen ?? fallback)?.code ?? null,
    concentrationThreshold: row ? toStatFloat(D(row.concentrationThreshold.toString())) : DEFAULT_CONCENTRATION_THRESHOLD,
    timeZone: row?.timeZone ?? DEFAULT_TIME_ZONE
  };
}

export function resolveQueryPeriod(input: AnalyticsQueryInput, today: LocalDate, inception: LocalDate | null): ResolvedPeriod {
  const key = input.period ?? DEFAULT_PERIOD;
  if (key === "CUSTOM") {
    const to = input.to && input.to > today ? today : input.to;
    try {
      return resolvePeriod("CUSTOM", { today, inception, from: input.from, to });
    } catch (error) {
      if (!(error instanceof InvalidPeriodError)) throw error;
      return resolvePeriod(DEFAULT_PERIOD, { today, inception });
    }
  }
  return resolvePeriod(key, { today, inception });
}

export async function resolveAnalyticsContext(userId: string, input: AnalyticsQueryInput, deps: AnalyticsDeps = analyticsDeps()): Promise<AnalyticsContext> {
  const prisma = deps.prisma;
  // Every independent read in one round trip.
  const [user, benchmarks, state, settingsRow, rawAccounts] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { baseCurrency: true } }),
    loadBenchmarks(prisma),
    deps.getValuationState(prisma, userId),
    prisma.userAnalyticsSettings.findUnique({ where: { userId } }),
    loadRawAccounts(prisma, userId)
  ]);
  if (!user) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  const settings = settingsFrom(settingsRow, benchmarks);
  const run = state.activeRun && state.activeRun.userId === userId && state.activeRun.status === "SUCCEEDED" ? state.activeRun : null;
  const timeZone = run?.timeZone ?? settings.timeZone;
  const accounts = toAccountInfos(rawAccounts, timeZone);
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const { accountIds, scope, scopeLabel } = resolveScope(accounts, input.accounts);
  const scopeAccounts = accountIds.map((id) => accountById.get(id) as AccountInfo);
  const inception = scopeAccounts.map((a) => a.firstActivity).filter((d): d is LocalDate => d !== null).sort()[0] ?? null;
  const valuationDate = run?.toDate ? fromDbDate(run.toDate) : todayIn(timeZone, deps.now());
  const period = resolveQueryPeriod(input, valuationDate, inception);
  const requested = input.benchmark ? benchmarks.find((b) => b.code === input.benchmark) : undefined;
  const benchmark = requested ?? benchmarks.find((b) => b.code === settings.defaultBenchmarkCode) ?? null;
  const baseCurrency = run?.baseCurrency ?? user.baseCurrency;

  const query: ResolvedQuery = {
    accountIds,
    scope,
    scopeLabel,
    period,
    benchmark: benchmark ? { code: benchmark.code, name: benchmark.name, symbol: benchmark.symbol } : null,
    baseCurrency,
    run: run
      ? {
          id: run.id,
          builtAt: (run.finishedAt ?? run.startedAt).toISOString(),
          valuationDate,
          latestPriceDate: run.latestPriceDate ? fromDbDate(run.latestPriceDate) : null
        }
      : null
  };

  return {
    deps,
    prisma,
    userId,
    baseCurrency,
    timeZone,
    settings,
    accounts,
    accountById,
    scopeAccounts,
    benchmarks,
    benchmark,
    state,
    run,
    valuationDate,
    inception,
    query
  };
}

/** True when the page has nothing to compute: no run, an empty scope, or a window before inception. */
export function isEmptyContext(ctx: AnalyticsContext): boolean {
  return ctx.run === null || ctx.query.scope.empty || ctx.query.accountIds.length === 0 || ctx.query.period.beforeInception || ctx.inception === null;
}

/** The cache key prefix every memoised result shares. */
export function cacheKey(ctx: AnalyticsContext, fn: string, ...extra: Array<string | number | null | undefined>): string {
  const p = ctx.query.period;
  return [ctx.run?.id ?? "none", ctx.userId, fn, ctx.query.accountIds.join(","), p.key, p.start, p.end, ctx.benchmark?.code ?? "-", ...extra.map((x) => String(x ?? "-"))].join("|");
}
