/**
 * Trust summary (TECH_PLAN 7.2, BUILD_NOTES section 3 "TrustSummary", DESIGN_SPEC "Valuation
 * evidence"): valuation state, price coverage for the scope on its closing date, valuation
 * issues, reconciliation, and sync state per account. Not memoised: sync and reconciliation
 * change independently of the valuation run.
 */
import type { ConnectionStatus, Prisma } from "@prisma/client";
import { fromDbDate } from "@/lib/analytics/dates";
import { moneyString, statRatio } from "@/lib/analytics/math/boundary";
import { loadCashRows } from "@/lib/analytics/services/allocation";
import { majorUnit } from "@/lib/analytics/services/fx";
import { loadScopeSeries, loadSnapshots, seriesIndex } from "@/lib/analytics/services/load";
import type { AnalyticsContext } from "@/lib/analytics/services/query";
import {
  ESTIMATED_PRICE_SOURCES,
  PRICE_SOURCES,
  VALUATION_ISSUE_KINDS,
  type CoveragePosition,
  type LocalDate,
  type PriceSource,
  type ReconciliationState,
  type TrustAccountRow,
  type TrustSummary,
  type ValuationIssueKind,
  type ValuationIssueSeverity,
  type ValuationIssueSummary
} from "@/lib/analytics/types";
import { Decimal } from "@/lib/decimal";
import { getProviderSyncStatus, isProviderSyncPending } from "@/lib/snaptrade/provider-status";

const ZERO = new Decimal(0);

const ISSUE_MESSAGES: Record<ValuationIssueKind, string> = {
  UNRESOLVED_SYMBOL: "No market listing found; valued from ledger trade prices.",
  PRICE_CHECK_FAILED: "Market prices disagree with ledger trade prices; valued from fallback prices.",
  UNPRICED_POSITION: "No usable market price; estimated or valued at zero.",
  STALE_MARKET_PRICE: "The latest market price is more than 5 days old.",
  FX_MISSING: "No exchange rate for this currency; valued at zero.",
  FX_STALE: "The latest exchange rate is more than 7 days old.",
  SPLIT_MISSING_IN_LEDGER: "The market data reports a split the ledger does not record; fix it with a correction batch.",
  SPLIT_MISSING_IN_MARKET_DATA: "The ledger records a split the market data has not reported yet.",
  IN_KIND_TRANSFER: "Recorded without a cash leg; counted as an external flow at market value.",
  NEGATIVE_QUANTITY: "The ledger holds a negative quantity for this position.",
  UNKNOWN_TRANSACTION: "A transaction of unknown type changed cash; it lands in market gain.",
  VALUE_JUMP: "The value moved more than 50% in a day with no trade, split, or transfer.",
  SHADOW_CLAMPED: "A withdrawal was larger than the shadow portfolio's value."
};

const SEVERITY_RANK: Record<ValuationIssueSeverity, number> = { info: 0, warn: 1, error: 2 };
const CONNECTION_RANK: Record<ConnectionStatus, number> = { BROKEN: 4, STALE: 3, NEEDS_SETUP: 2, DISABLED: 1, ACTIVE: 0 };
const RECONCILIATION_RANK: Record<ReconciliationState, number> = { MISMATCHED: 3, STALE: 2, MATCHED: 1, NONE: 0 };

function detailMessage(detail: Prisma.JsonValue): string | null {
  if (detail && typeof detail === "object" && !Array.isArray(detail) && typeof detail.message === "string") return detail.message;
  return null;
}

export async function valuationStatus(ctx: AnalyticsContext): Promise<TrustSummary["valuation"]> {
  const latest = await ctx.prisma.valuationRun.findFirst({
    where: { userId: ctx.userId },
    orderBy: [{ startedAt: "desc" }, { id: "desc" }],
    select: { status: true, startedAt: true }
  });
  const run = ctx.run;
  let state: TrustSummary["valuation"]["state"];
  if (ctx.state.running) state = "UPDATING";
  else if (!run) state = latest?.status === "FAILED" ? "FAILED" : "NOT_BUILT";
  else if (!ctx.state.isCurrent) state = latest?.status === "FAILED" && latest.startedAt > run.startedAt ? "FAILED" : "STALE";
  else state = "CURRENT";
  return {
    state,
    runId: run?.id ?? null,
    builtAt: run ? (run.finishedAt ?? run.startedAt).toISOString() : null,
    valuationDate: run?.toDate ? fromDbDate(run.toDate) : null,
    latestPriceDate: run?.latestPriceDate ? fromDbDate(run.latestPriceDate) : null
  };
}

function emptyCoverage(asOf: LocalDate | null): TrustSummary["coverage"] {
  const bySource = Object.fromEntries(PRICE_SOURCES.map((s) => [s, "0.00"])) as Record<PriceSource, string>;
  return {
    asOf,
    marketShare: null,
    bySource,
    securitiesValue: "0.00",
    marketValue: "0.00",
    estimatedValue: "0.00",
    cashValue: "0.00",
    unpricedCount: 0,
    unpriced: [],
    estimated: [],
    missingFxCurrencies: [],
    complete: true
  };
}

async function coverage(ctx: AnalyticsContext, asOf: LocalDate | null, missingCashFx: string[]): Promise<TrustSummary["coverage"]> {
  if (!ctx.run || !asOf || ctx.query.accountIds.length === 0) return emptyCoverage(asOf);
  const [snapshots, series] = await Promise.all([loadSnapshots(ctx, [asOf]), loadScopeSeries(ctx)]);
  const rows = [...(snapshots.get(asOf)?.values() ?? [])].filter((r) => !r.quantity.isZero());
  const bySource = Object.fromEntries(PRICE_SOURCES.map((s) => [s, ZERO])) as Record<PriceSource, Decimal>;
  for (const r of rows) bySource[r.priceSource] = bySource[r.priceSource].plus(r.value);
  const names = new Map(
    (await ctx.prisma.instrument.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.instrumentId))] } }, select: { id: true, name: true, symbol: true } })).map((i) => [i.id, i])
  );
  const toPosition = (r: (typeof rows)[number]): CoveragePosition => ({
    instrumentId: r.instrumentId,
    accountId: r.accountId,
    name: names.get(r.instrumentId)?.name ?? r.instrumentId,
    symbol: names.get(r.instrumentId)?.symbol ?? null,
    priceSource: r.priceSource,
    priceDate: r.priceDate,
    value: moneyString(r.value)
  });
  const base = majorUnit(ctx.baseCurrency).major;
  const missingFx = new Set(missingCashFx.map((c) => majorUnit(c).major));
  for (const r of rows) {
    if (r.priceSource === "UNPRICED" && r.price !== null && r.fxRate === null && r.priceCurrency && majorUnit(r.priceCurrency).major !== base) {
      missingFx.add(majorUnit(r.priceCurrency).major);
    }
  }
  const securities = rows.reduce((s, r) => s.plus(r.value), ZERO);
  const estimatedValue = ESTIMATED_PRICE_SOURCES.reduce((s, src) => s.plus(bySource[src]), ZERO);
  const unpriced = rows.filter((r) => r.priceSource === "UNPRICED");
  const complete = unpriced.length === 0 && missingFx.size === 0;
  const denominator = bySource.MARKET.plus(estimatedValue);
  return {
    asOf,
    marketShare: complete && rows.length > 0 && denominator.gt(0) ? statRatio(bySource.MARKET, denominator) : null,
    bySource: Object.fromEntries(PRICE_SOURCES.map((s) => [s, moneyString(bySource[s])])) as Record<PriceSource, string>,
    securitiesValue: moneyString(securities),
    marketValue: moneyString(bySource.MARKET),
    estimatedValue: moneyString(estimatedValue),
    cashValue: moneyString(seriesIndex(series, asOf) >= 0 ? series.cash[seriesIndex(series, asOf)] : ZERO),
    unpricedCount: unpriced.length,
    unpriced: unpriced.map(toPosition),
    estimated: rows.filter((r) => (ESTIMATED_PRICE_SOURCES as readonly string[]).includes(r.priceSource)).map(toPosition).sort((a, b) => new Decimal(b.value).comparedTo(new Decimal(a.value))),
    missingFxCurrencies: [...missingFx].sort(),
    complete
  };
}

export async function valuationIssues(ctx: AnalyticsContext, opts: { instrumentId?: string } = {}): Promise<ValuationIssueSummary[]> {
  if (!ctx.run) return [];
  const rows = await ctx.prisma.valuationIssue.findMany({
    where: {
      runId: ctx.run.id,
      userId: ctx.userId,
      OR: [{ accountId: null }, { accountId: { in: ctx.query.accountIds } }],
      ...(opts.instrumentId ? { instrumentId: opts.instrumentId } : {})
    },
    include: { instrument: { select: { name: true } } },
    orderBy: [{ kind: "asc" }, { date: "desc" }, { id: "asc" }]
  });
  const groups = new Map<ValuationIssueKind, ValuationIssueSummary>();
  for (const r of rows) {
    if (!(VALUATION_ISSUE_KINDS as readonly string[]).includes(r.kind)) continue;
    const kind = r.kind as ValuationIssueKind;
    const severity = (["info", "warn", "error"].includes(r.severity) ? r.severity : "warn") as ValuationIssueSeverity;
    const group = groups.get(kind) ?? { kind, severity, count: 0, examples: [] };
    if (SEVERITY_RANK[severity] > SEVERITY_RANK[group.severity]) group.severity = severity;
    group.count += 1;
    if (group.examples.length < 3) {
      const example: ValuationIssueSummary["examples"][number] = { message: detailMessage(r.detail) ?? ISSUE_MESSAGES[kind] };
      if (r.instrumentId) example.instrumentId = r.instrumentId;
      if (r.instrument?.name) example.name = r.instrument.name;
      if (r.date) example.date = fromDbDate(r.date);
      group.examples.push(example);
    }
    groups.set(kind, group);
  }
  return [...groups.values()].sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || b.count - a.count);
}

async function accountRows(ctx: AnalyticsContext): Promise<TrustAccountRow[]> {
  const accounts = ctx.scopeAccounts;
  if (accounts.length === 0) return [];
  const ids = accounts.map((a) => a.id);
  const connectionIds = [...new Set(accounts.filter((a) => a.connection?.method === "SNAPTRADE").map((a) => a.connection!.id))];
  const [latestRun, evidence, syncRuns, providers] = await Promise.all([
    ctx.prisma.reconciliationRun.findFirst({
      where: { userId: ctx.userId },
      orderBy: [{ asOf: "desc" }, { createdAt: "desc" }],
      include: { items: { where: { accountId: { in: ids } }, select: { accountId: true, status: true } } }
    }),
    ctx.prisma.brokerSnapshotSet.findMany({
      where: { userId: ctx.userId, accountId: { in: ids }, OR: [{ positionsComplete: true }, { cashComplete: true }] },
      orderBy: [{ accountId: "asc" }, { asOf: "desc" }],
      distinct: ["accountId"],
      select: { accountId: true, asOf: true }
    }),
    connectionIds.length
      ? ctx.prisma.syncRun.findMany({
          where: { userId: ctx.userId, connectionId: { in: connectionIds } },
          orderBy: [{ connectionId: "asc" }, { startedAt: "desc" }],
          distinct: ["connectionId"],
          select: { connectionId: true, status: true, startedAt: true }
        })
      : Promise.resolve([]),
    Promise.all(connectionIds.map(async (id) => [id, await getProviderSyncStatus(ctx.prisma, ctx.userId, id).catch(() => null)] as const))
  ]);
  const evidenceBy = new Map(evidence.map((e) => [e.accountId, e.asOf]));
  const runBy = new Map(syncRuns.map((r) => [r.connectionId as string, r]));
  const pendingBy = new Map(providers.map(([id, status]) => [id, isProviderSyncPending(status)]));
  return accounts.map((a) => {
    const items = latestRun?.items.filter((i) => i.accountId === a.id) ?? [];
    let reconciliation: ReconciliationState = "NONE";
    for (const item of items) {
      const state: ReconciliationState = item.status;
      if (RECONCILIATION_RANK[state] > RECONCILIATION_RANK[reconciliation]) reconciliation = state;
    }
    const snaptrade = a.connection?.method === "SNAPTRADE" ? a.connection : null;
    const run = snaptrade ? runBy.get(snaptrade.id) : undefined;
    return {
      accountId: a.id,
      name: a.name,
      wrapper: a.wrapper,
      broker: a.broker,
      archived: a.archived,
      isManual: snaptrade === null,
      connectionStatus: snaptrade?.status ?? null,
      lastSyncedAt: snaptrade?.lastSyncedAt?.toISOString() ?? null,
      latestAttemptAt: run?.startedAt.toISOString() ?? null,
      latestRunStatus: run?.status ?? null,
      providerHistoryPending: snaptrade ? pendingBy.get(snaptrade.id) ?? false : false,
      evidenceAt: evidenceBy.get(a.id)?.toISOString() ?? null,
      reconciliation,
      mismatches: items.filter((i) => i.status === "MISMATCHED").length
    };
  });
}

/** Cash currencies in scope whose balance on `date` has no exchange rate to the base currency. */
async function missingCashFxAt(ctx: AnalyticsContext, date: LocalDate | null): Promise<string[]> {
  if (!ctx.run || !date || ctx.query.accountIds.length === 0) return [];
  const rows = (await loadCashRows(ctx, [date])).get(date) ?? [];
  return [...new Set(rows.filter((r) => r.fxMissing).map((r) => r.currency))];
}

/**
 * The trust strip for the context's scope, with coverage on `asOf` (default: valuation date):
 * the closing date of the period being analysed (UX review item 3). Cash currencies without
 * a rate on that date make coverage incomplete; callers that already know them pass
 * `missingCashFx`, otherwise they are read here.
 */
export async function buildTrust(ctx: AnalyticsContext, asOf: LocalDate | null, missingCashFx?: string[]): Promise<TrustSummary> {
  const coverageDate = asOf ?? (ctx.run ? ctx.valuationDate : null);
  const cashFx = missingCashFx ?? (await missingCashFxAt(ctx, coverageDate));
  const [valuation, cov, issues, accounts, latestReconciliation] = await Promise.all([
    valuationStatus(ctx),
    coverage(ctx, coverageDate, cashFx),
    valuationIssues(ctx),
    accountRows(ctx),
    ctx.prisma.reconciliationRun.findFirst({ where: { userId: ctx.userId }, orderBy: [{ asOf: "desc" }, { createdAt: "desc" }], select: { asOf: true } })
  ]);
  let reconciliation: ReconciliationState = "NONE";
  for (const a of accounts) if (RECONCILIATION_RANK[a.reconciliation] > RECONCILIATION_RANK[reconciliation]) reconciliation = a.reconciliation;
  const connected = accounts.filter((a) => !a.isManual);
  const latestAttempt = [...connected].sort((x, y) => (y.latestAttemptAt ?? "").localeCompare(x.latestAttemptAt ?? ""))[0];
  const worst = [...connected].filter((a) => a.connectionStatus).sort((x, y) => CONNECTION_RANK[y.connectionStatus!] - CONNECTION_RANK[x.connectionStatus!])[0];
  const lastSynced = connected.map((a) => a.lastSyncedAt).filter((x): x is string => x !== null).sort().pop() ?? null;
  return {
    valuation,
    coverage: cov,
    issues,
    reconciliation: {
      status: reconciliation,
      asOf: reconciliation === "NONE" ? null : latestReconciliation?.asOf.toISOString() ?? null,
      mismatches: accounts.reduce((s, a) => s + a.mismatches, 0)
    },
    sync: {
      lastSyncedAt: lastSynced,
      connectionStatus: worst?.connectionStatus ?? null,
      latestAttemptAt: latestAttempt?.latestAttemptAt ?? null,
      latestRunStatus: latestAttempt?.latestRunStatus ?? null,
      jobState: null,
      providerHistoryPending: connected.some((a) => a.providerHistoryPending)
    },
    accounts
  };
}
