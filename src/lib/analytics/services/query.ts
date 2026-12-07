/**
 * Resolves a parsed analytics query (WP0's `parseAnalyticsSearchParams`) against the user's own
 * accounts, settings, benchmarks, and stored valuation build (TECH_PLAN 7.1).
 *
 * - The period is anchored at the stored build's valuation date (today in the user's zone when
 *   there is none). A custom `to` after it is clamped to it, as the URL contract promises; an
 *   unusable custom range falls back to the default period.
 * - The benchmark is the requested code when it exists, else the user's default, else the
 *   seeded default.
 */
import type { PrismaClient } from "@prisma/client";
import { cache } from "react";
import { fromDbDate, todayIn } from "@/lib/analytics/dates";
import { InvalidPeriodError, resolvePeriod } from "@/lib/analytics/math/periods";
import { toStatFloat } from "@/lib/analytics/math/boundary";
import { analyticsDeps, type AnalyticsDeps, type ValuationStateSnapshot } from "@/lib/analytics/services/deps";
import { loadScopeLive } from "@/lib/analytics/services/live";
import { requestMemo } from "@/lib/analytics/services/request";
import { loadRawAccounts, resolveScope, toAccountInfos, type AccountInfo } from "@/lib/analytics/services/scope";
import { DEFAULT_PERIOD, type AnalyticsQueryInput, type LocalDate, type ResolvedPeriod, type ResolvedQuery } from "@/lib/analytics/types";
import { D } from "@/lib/decimal";
import type { SnapshotMeta } from "@/lib/valuation/snapshot-store";
import type { VaultContext } from "@/lib/vault/context";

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
  /** The signed-in user's vault context; every read of the user's rows goes through it. */
  vault: VaultContext;
  userId: string;
  baseCurrency: string;
  /** The zone ledger instants are assigned to days in: the stored build's, else the setting. */
  timeZone: string;
  settings: AnalyticsSettingsResolved;
  accounts: AccountInfo[];
  accountById: Map<string, AccountInfo>;
  scopeAccounts: AccountInfo[];
  benchmarks: BenchmarkInfo[];
  benchmark: BenchmarkInfo | null;
  state: ValuationStateSnapshot;
  /** The user's stored valuation build, or null when none exists. */
  run: SnapshotMeta | null;
  valuationDate: LocalDate;
  /** First activity of the scope's accounts. */
  inception: LocalDate | null;
  query: ResolvedQuery;
  /** Per-request memoisation of loaded data (`memo.ts`, `request.ts`); never shared across requests. */
  memo: Map<string, Promise<unknown>>;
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

/**
 * The reads every service call starts with, once per user and server request (a page calls
 * two or three services). Outside a React server render each call reads afresh.
 */
const requestContextReads = cache((prisma: PrismaClient, vault: VaultContext, getState: AnalyticsDeps["getValuationState"]) =>
  Promise.all([
    prisma.user.findUnique({ where: { id: vault.userId }, select: { baseCurrency: true } }),
    loadBenchmarks(prisma),
    getState(prisma, vault),
    prisma.userAnalyticsSettings.findUnique({ where: { userId: vault.userId } }),
    loadRawAccounts(prisma, vault)
  ])
);

export async function resolveAnalyticsContext(vault: VaultContext, input: AnalyticsQueryInput, deps: AnalyticsDeps = analyticsDeps()): Promise<AnalyticsContext> {
  const prisma = deps.prisma;
  const userId = vault.userId;
  // Every independent read in one round trip.
  const [user, benchmarks, state, settingsRow, rawAccounts] = await requestContextReads(prisma, vault, deps.getValuationState);
  if (!user) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  const settings = settingsFrom(settingsRow, benchmarks);
  const run = state.snapshot && state.snapshot.userId === userId ? state.snapshot : null;
  const timeZone = run?.timeZone ?? settings.timeZone;
  const accounts = toAccountInfos(rawAccounts, timeZone);
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const { accountIds, scope, scopeLabel } = resolveScope(accounts, input.accounts);
  const scopeAccounts = accountIds.map((id) => accountById.get(id) as AccountInfo);
  const inception = scopeAccounts.map((a) => a.firstActivity).filter((d): d is LocalDate => d !== null).sort()[0] ?? null;
  const valuationDate = run ? run.toDate : todayIn(timeZone, deps.now());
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
          builtAt: run.builtAt.toISOString(),
          valuationDate,
          latestPriceDate: run.latestPriceDate
        }
      : null,
    // Filled below from the stored build's live quotes and rates (WP31).
    live: null,
    // The zone those marks are formatted in (the build's, `loadScopeLive` through `ctx.timeZone`).
    timeZone
  };

  const ctx: AnalyticsContext = {
    deps,
    prisma,
    vault,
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
    query,
    memo: requestMemo(userId)
  };
  // Live marks need the snapshot (and, when a live rate was used, the scope's cash currencies);
  // a build that used nothing live answers from its summary alone.
  query.live = await loadScopeLive(ctx);
  return ctx;
}

/** True when the page has nothing to compute: no run, an empty scope, or a window before inception. */
export function isEmptyContext(ctx: AnalyticsContext): boolean {
  return ctx.run === null || ctx.query.scope.empty || ctx.query.accountIds.length === 0 || ctx.query.period.beforeInception || ctx.inception === null;
}
