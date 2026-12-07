/**
 * Trust summary (TECH_PLAN 7.2, BUILD_NOTES section 3 "TrustSummary", DESIGN_SPEC "Valuation
 * evidence"): valuation state, price coverage for the scope on its closing date, valuation
 * issues, and reconciliation per account. Not memoised: reconciliation changes independently
 * of the valuation run.
 */
import { moneyString, statRatio } from "@/lib/analytics/math/boundary";
import { loadCashRows } from "@/lib/analytics/services/allocation";
import { loadLiveMarks, loadScopeLive, positionLive } from "@/lib/analytics/services/live";
import { majorUnit } from "@/lib/analytics/services/fx";
import { loadScopeSeries, loadSnapshots, loadSnapshotView, seriesIndex } from "@/lib/analytics/services/load";
import { memo } from "@/lib/analytics/services/memo";
import type { AnalyticsContext } from "@/lib/analytics/services/query";
import {
  ESTIMATED_PRICE_SOURCES,
  MARKET_PRICE_SOURCES,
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
import { loadLatestEvidence, loadLatestReconciliation } from "@/lib/ledger/loader";
import type { JsonValue } from "@/lib/valuation/snapshot";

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
  SHADOW_CLAMPED: "A withdrawal was larger than the shadow portfolio's value.",
  PRICE_NOT_CHECKED: "Valued from a market listing that has not been checked against your own trade prices.",
  LIVE_DATA_SET_ASIDE: "A live quote or exchange rate was set aside; today's figures use the last close or the daily rate."
};

const SEVERITY_RANK: Record<ValuationIssueSeverity, number> = { info: 0, warn: 1, error: 2 };
const RECONCILIATION_RANK: Record<ReconciliationState, number> = { MISMATCHED: 3, STALE: 2, MATCHED: 1, NONE: 0 };

function detailMessage(detail: JsonValue): string | null {
  if (detail && typeof detail === "object" && !Array.isArray(detail) && typeof detail.message === "string") return detail.message;
  return null;
}

export async function valuationStatus(ctx: AnalyticsContext): Promise<TrustSummary["valuation"]> {
  const run = ctx.run;
  const failedAt = ctx.state.lastFailedAt;
  let state: TrustSummary["valuation"]["state"];
  if (ctx.state.running) state = "UPDATING";
  else if (!run) state = failedAt ? "FAILED" : "NOT_BUILT";
  else if (!ctx.state.isCurrent) state = failedAt && failedAt > run.buildStartedAt ? "FAILED" : "STALE";
  else state = "CURRENT";
  return {
    state,
    runId: run?.id ?? null,
    builtAt: run ? run.builtAt.toISOString() : null,
    valuationDate: run ? run.toDate : null,
    latestPriceDate: run?.latestPriceDate ?? null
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
    complete: true,
    live: null
  };
}

async function coverage(ctx: AnalyticsContext, asOf: LocalDate | null, missingCashFx: string[]): Promise<TrustSummary["coverage"]> {
  if (!ctx.run || !asOf || ctx.query.accountIds.length === 0) return emptyCoverage(asOf);
  const onValuationDate = asOf === ctx.valuationDate;
  const [snapshots, series, liveMarks, scopeLive] = await Promise.all([
    loadSnapshots(ctx, [asOf]),
    loadScopeSeries(ctx),
    loadLiveMarks(ctx),
    onValuationDate ? loadScopeLive(ctx) : Promise.resolve(null)
  ]);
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
    value: moneyString(r.value),
    ...(onValuationDate ? positionLive(liveMarks, r, ctx.valuationDate) : {})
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
  const marketValue = MARKET_PRICE_SOURCES.reduce((s, src) => s.plus(bySource[src]), ZERO);
  const denominator = marketValue.plus(estimatedValue);
  return {
    asOf,
    marketShare: complete && rows.length > 0 && denominator.gt(0) ? statRatio(marketValue, denominator) : null,
    bySource: Object.fromEntries(PRICE_SOURCES.map((s) => [s, moneyString(bySource[s])])) as Record<PriceSource, string>,
    securitiesValue: moneyString(securities),
    marketValue: moneyString(marketValue),
    estimatedValue: moneyString(estimatedValue),
    cashValue: moneyString(seriesIndex(series, asOf) >= 0 ? series.cash[seriesIndex(series, asOf)] : ZERO),
    unpricedCount: unpriced.length,
    unpriced: unpriced.map(toPosition),
    estimated: rows.filter((r) => (ESTIMATED_PRICE_SOURCES as readonly string[]).includes(r.priceSource)).map(toPosition).sort((a, b) => new Decimal(b.value).comparedTo(new Decimal(a.value))),
    missingFxCurrencies: [...missingFx].sort(),
    complete,
    // Only on the valuation date: the scope's live quotes and rates, and each position resting on one.
    live: scopeLive
      ? {
          ...scopeLive,
          positions: rows
            .map(toPosition)
            .filter((p) => p.liveQuote || p.liveRate)
            .sort((a, b) => new Decimal(b.value).comparedTo(new Decimal(a.value)) || a.name.localeCompare(b.name))
        }
      : null
  };
}

const KIND_ORDER = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export async function valuationIssues(ctx: AnalyticsContext, opts: { instrumentId?: string } = {}): Promise<ValuationIssueSummary[]> {
  if (!ctx.run) return [];
  const view = await loadSnapshotView(ctx);
  const scope = new Set(ctx.query.accountIds);
  // Kind ascending, then date descending with undated issues first, then the engine's order.
  const rows = view
    .summary()
    .issues.map((issue, index) => ({ issue, index }))
    .filter(({ issue }) => (issue.accountId === null || scope.has(issue.accountId)) && (!opts.instrumentId || issue.instrumentId === opts.instrumentId))
    .sort((a, b) => {
      const kind = KIND_ORDER(a.issue.kind, b.issue.kind);
      if (kind !== 0) return kind;
      const da = a.issue.date;
      const db = b.issue.date;
      if (da !== db) {
        if (da === null) return -1;
        if (db === null) return 1;
        return da < db ? 1 : -1;
      }
      return a.index - b.index;
    })
    .map(({ issue }) => issue);
  const instrumentIds = [...new Set(rows.map((r) => r.instrumentId).filter((id): id is string => id !== null))];
  const names = new Map(
    (instrumentIds.length ? await ctx.prisma.instrument.findMany({ where: { id: { in: instrumentIds } }, select: { id: true, name: true } }) : []).map((i) => [i.id, i.name])
  );
  const groups = new Map<ValuationIssueKind, ValuationIssueSummary>();
  for (const r of rows) {
    if (!(VALUATION_ISSUE_KINDS as readonly string[]).includes(r.kind)) continue;
    const kind = r.kind as ValuationIssueKind;
    const severity = (["info", "warn", "error"].includes(r.severity) ? r.severity : "warn") as ValuationIssueSeverity;
    const group = groups.get(kind) ?? { kind, severity, count: 0, examples: [] };
    if (SEVERITY_RANK[severity] > SEVERITY_RANK[group.severity]) group.severity = severity;
    group.count += 1;
    if (group.examples.length < 3) {
      const example: ValuationIssueSummary["examples"][number] = { message: detailMessage(r.detail as JsonValue) ?? ISSUE_MESSAGES[kind] };
      if (r.instrumentId) example.instrumentId = r.instrumentId;
      const name = r.instrumentId ? names.get(r.instrumentId) : undefined;
      if (name) example.name = name;
      if (r.date) example.date = r.date;
      group.examples.push(example);
    }
    groups.set(kind, group);
  }
  return [...groups.values()].sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || b.count - a.count);
}

function latestReconciliation(ctx: AnalyticsContext) {
  return memo(ctx, `reconciliation|${ctx.userId}`, () => loadLatestReconciliation(ctx.prisma, ctx.vault));
}

async function accountRows(ctx: AnalyticsContext): Promise<TrustAccountRow[]> {
  const accounts = ctx.scopeAccounts;
  if (accounts.length === 0) return [];
  const ids = accounts.map((a) => a.id);
  const [latestRun, evidenceBy] = await Promise.all([latestReconciliation(ctx), loadLatestEvidence(ctx.prisma, ctx.vault, ids)]);
  return accounts.map((a) => {
    const items = latestRun?.items.filter((i) => i.accountId === a.id) ?? [];
    let reconciliation: ReconciliationState = "NONE";
    for (const item of items) {
      const state: ReconciliationState = item.status;
      if (RECONCILIATION_RANK[state] > RECONCILIATION_RANK[reconciliation]) reconciliation = state;
    }
    return {
      accountId: a.id,
      name: a.name,
      wrapper: a.wrapper,
      broker: a.broker,
      archived: a.archived,
      evidenceAt: evidenceBy.get(a.id)?.toISOString() ?? null,
      reconciliation,
      mismatches: items.filter((i) => i.status === "MISMATCHED").length
    };
  });
}

/**
 * Transfers between the user's own accounts as the stored build found them: suggested pairs to
 * review and recorded links it could not apply. User-wide (a suggestion pairs two accounts,
 * whatever the scope). Read from the snapshot, so nothing is recomputed. Undefined when both
 * are zero.
 */
async function transferNotice(ctx: AnalyticsContext): Promise<TrustSummary["transfers"]> {
  if (!ctx.run) return undefined;
  const summary = (await loadSnapshotView(ctx)).summary().transferSummary;
  if (!summary || (summary.toReview === 0 && summary.notApplied.length === 0)) return undefined;
  return { toReview: summary.toReview, notApplied: summary.notApplied.length };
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
  const [valuation, cov, issues, accounts, latestRun, transfers] = await Promise.all([
    valuationStatus(ctx),
    coverage(ctx, coverageDate, cashFx),
    valuationIssues(ctx),
    accountRows(ctx),
    latestReconciliation(ctx),
    transferNotice(ctx)
  ]);
  let reconciliation: ReconciliationState = "NONE";
  for (const a of accounts) if (RECONCILIATION_RANK[a.reconciliation] > RECONCILIATION_RANK[reconciliation]) reconciliation = a.reconciliation;
  return {
    valuation,
    coverage: cov,
    issues,
    reconciliation: {
      status: reconciliation,
      asOf: reconciliation === "NONE" ? null : latestRun?.asOf.toISOString() ?? null,
      mismatches: accounts.reduce((s, a) => s + a.mismatches, 0)
    },
    accounts,
    ...(transfers ? { transfers } : {})
  };
}
