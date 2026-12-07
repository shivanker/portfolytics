/**
 * Allocation by dimension at a closing date (TECH_PLAN 6, BUILD_NOTES rulings 9, 10, 23, 24).
 *
 * - Values are Σ value × exposure weight through the look-through seam (v1: whole instrument).
 * - Cash is CASH in every classifying dimension, its own currency in `currency`, its account,
 *   wrapper, and broker in those, and CASH:<currency> in `holding`.
 * - Weights are shares of total portfolio value including cash.
 * - A slice's return is the pooled XIRR of every position in the bucket over the period (open or
 *   closed); for account, wrapper, and broker it is the account-scope IRR including cash.
 */
import { instrumentToken } from "@/lib/ledger/instrument-token";
import { chainExposureSources, wholeInstrumentExposure, type ExposureSource } from "@/lib/analytics/classification/exposure";
import { taxonomyLabel } from "@/lib/analytics/classification/taxonomy";
import { statRatio, weightToDecimal } from "@/lib/analytics/math/boundary";
import { countsAsEstimate, isMarketPriced } from "@/lib/analytics/math/estimates";
import { moneyString } from "@/lib/analytics/math/boundary";
import type { InstrumentInfo } from "@/lib/analytics/services/instruments";
import { cashBalancesAt, combineAccountSeries, loadAccountCashAt, loadScopeTransfers, loadSnapshotView, transitCashAt, type AccountDaily, type PositionTrack, type ScopeSeries, type SnapshotRow } from "@/lib/analytics/services/load";
import { liveFxOverlay, loadFxRows, majorUnit, SimpleFx } from "@/lib/analytics/services/fx";
import { summarizeTracks, type HoldingPeriodData } from "@/lib/analytics/services/positions";
import type { AnalyticsContext } from "@/lib/analytics/services/query";
import { scopeMwr } from "@/lib/analytics/services/series-returns";
import { allocatePennies, pennies } from "@/lib/analytics/services/shared";
import {
  CASH_BUCKET,
  UNCLASSIFIED_BUCKET,
  type AllocationMember,
  type AllocationSlice,
  type Dimension,
  type LocalDate,
  type ReturnFigure
} from "@/lib/analytics/types";
import { Decimal } from "@/lib/decimal";

const ZERO = new Decimal(0);
export const ACCOUNT_LIKE = new Set<Dimension>(["account", "wrapper", "broker"]);
const CLASSIFYING = new Set<Dimension>(["assetClass", "vehicle", "instrumentType", "sector", "region"]);

export type CashRow = {
  accountId: string;
  accountName: string;
  currency: string;
  balance: Decimal;
  value: Decimal | null;
  fxMissing: boolean;
  /** Money moving between two of the scope's accounts (`IN_TRANSIT_ACCOUNT`); its accounts. */
  inTransit?: { accountIds: string[] };
};

/**
 * The account id of the cash line for money moving between two of the scope's accounts: no
 * account holds it (or, when a broker dates the arrival first, both do and the line is
 * negative), but the combined value does (`applyOwnTransfers`).
 */
export const IN_TRANSIT_ACCOUNT = "in-transit";
/** The bucket of that line in the account, wrapper, and broker breakdowns. */
export const IN_TRANSIT_BUCKET = "IN_TRANSIT";
export const IN_TRANSIT_LABEL = "Moving between your accounts";

/**
 * Cash by account and currency at each date. An account holding one currency takes the
 * valuation's own cash value (so totals tie exactly); several currencies are converted with
 * the ECB rows (on the valuation date, the live rates the stored build used, so the lines tie
 * with the engine's cash), and a missing rate leaves the value unknown. Money moving between two of the
 * scope's accounts on a date is one more line per currency (`IN_TRANSIT_ACCOUNT`), so the
 * lines add up to the scope's cash as the combined value holds it.
 */
export async function loadCashRows(ctx: AnalyticsContext, dates: LocalDate[]): Promise<Map<LocalDate, CashRow[]>> {
  const [balances, valuationCash, transfers] = await Promise.all([cashBalancesAt(ctx, dates), loadAccountCashAt(ctx, dates), loadScopeTransfers(ctx)]);
  const currencies = new Set<string>([ctx.baseCurrency]);
  for (const list of balances.values()) for (const b of list) if (!b.balance.isZero()) currencies.add(b.currency);
  const needsFx = [...currencies].some((c) => majorUnit(c).major !== majorUnit(ctx.baseCurrency).major);
  const latest = [...dates].sort().pop() ?? ctx.valuationDate;
  const fx = needsFx
    ? new SimpleFx(await loadFxRows(ctx.prisma, currencies, latest), liveFxOverlay(ctx.valuationDate, (await loadSnapshotView(ctx)).liveFx()))
    : new SimpleFx([]);
  const out = new Map<LocalDate, CashRow[]>();
  for (const [date, list] of balances) {
    const rows: CashRow[] = [];
    const byAccount = new Map<string, typeof list>();
    for (const b of list) if (!b.balance.isZero()) byAccount.set(b.accountId, [...(byAccount.get(b.accountId) ?? []), b]);
    for (const [accountId, entries] of byAccount) {
      const account = ctx.accountById.get(accountId);
      const engineCash = valuationCash.get(`${accountId}|${date}`);
      for (const b of entries) {
        let value: Decimal | null;
        if (entries.length === 1 && engineCash !== undefined) value = engineCash;
        else if (majorUnit(b.currency).major === majorUnit(ctx.baseCurrency).major) value = b.balance.div(majorUnit(b.currency).divisor);
        else value = fx.convert(b.balance, b.currency, ctx.baseCurrency, date)?.value ?? null;
        rows.push({ accountId, accountName: account?.name ?? accountId, currency: b.currency, balance: b.balance, value, fxMissing: value === null });
      }
    }
    rows.sort((a, b) => a.accountName.localeCompare(b.accountName) || a.currency.localeCompare(b.currency));
    for (const t of transitCashAt(transfers, date, ctx.baseCurrency)) {
      rows.push({ accountId: IN_TRANSIT_ACCOUNT, accountName: IN_TRANSIT_LABEL, currency: t.currency, balance: t.balance, value: t.value, fxMissing: false, inTransit: { accountIds: t.accountIds } });
    }
    out.set(date, rows);
  }
  return out;
}

export type AllocationContext = {
  ctx: AnalyticsContext;
  instruments: Map<string, InstrumentInfo>;
  period: { start: LocalDate; end: LocalDate };
  data: HoldingPeriodData;
  accountSeries: Map<string, AccountDaily>;
  /** The whole scope's series: the account-scope return when a bucket covers every account. */
  scopeSeries?: ScopeSeries;
  exposure?: ExposureSource;
};

export function tradingCurrency(instrument: InstrumentInfo | undefined, snapshot?: Pick<SnapshotRow, "priceCurrency"> | null): string {
  const raw = snapshot?.priceCurrency ?? instrument?.market.quoteCurrency ?? instrument?.currency ?? null;
  return raw ? majorUnit(raw).major : UNCLASSIFIED_BUCKET;
}

export function securityBucket(dimension: Dimension, instrument: InstrumentInfo | undefined, accountId: string, ctx: AnalyticsContext, snapshot?: SnapshotRow | null): string {
  switch (dimension) {
    case "assetClass":
    case "vehicle":
    case "sector":
    case "region":
      return instrument?.classification[dimension].value ?? UNCLASSIFIED_BUCKET;
    case "instrumentType":
      return instrument?.instrumentType ?? "OTHER";
    case "currency":
      return tradingCurrency(instrument, snapshot);
    case "account":
      return accountId;
    case "wrapper":
      return ctx.accountById.get(accountId)?.wrapper ?? "OTHER";
    case "broker":
      return ctx.accountById.get(accountId)?.broker.slug ?? UNCLASSIFIED_BUCKET;
    case "holding":
      return instrument?.id ?? UNCLASSIFIED_BUCKET;
  }
}

export function cashBucket(dimension: Dimension, accountId: string, currency: string, ctx: AnalyticsContext): string {
  if (accountId === IN_TRANSIT_ACCOUNT && ACCOUNT_LIKE.has(dimension)) return IN_TRANSIT_BUCKET;
  switch (dimension) {
    case "currency":
      return majorUnit(currency).major;
    case "account":
      return accountId;
    case "wrapper":
      return ctx.accountById.get(accountId)?.wrapper ?? "OTHER";
    case "broker":
      return ctx.accountById.get(accountId)?.broker.slug ?? UNCLASSIFIED_BUCKET;
    case "holding":
      return `CASH:${majorUnit(currency).major}`;
    default:
      return CASH_BUCKET;
  }
}

export function bucketLabel(dimension: Dimension, bucket: string, ctx: AnalyticsContext, instruments: Map<string, InstrumentInfo>): string {
  if (bucket.startsWith("CASH:")) return `Cash (${bucket.slice(5)})`;
  if (bucket === IN_TRANSIT_BUCKET && ACCOUNT_LIKE.has(dimension)) return IN_TRANSIT_LABEL;
  if (dimension === "account") return ctx.accountById.get(bucket)?.name ?? bucket;
  if (dimension === "broker") return ctx.accounts.find((a) => a.broker.slug === bucket)?.broker.name ?? bucket;
  if (dimension === "holding") return instruments.get(bucket)?.name ?? bucket;
  if (dimension === "currency") return bucket === UNCLASSIFIED_BUCKET ? "Unclassified" : bucket;
  return taxonomyLabel(dimension, bucket);
}

function exposureFor(a: AllocationContext): ExposureSource {
  const whole = wholeInstrumentExposure((instrumentId, dimension) => {
    if (!CLASSIFYING.has(dimension)) return null;
    return securityBucket(dimension, a.instruments.get(instrumentId), "", a.ctx);
  });
  return a.exposure ? chainExposureSources(a.exposure, whole) : whole;
}

type SliceDraft = {
  value: Decimal;
  isCash: boolean;
  estimated: boolean;
  instruments: Set<string>;
  members: Map<string, { member: Omit<AllocationMember, "value" | "weight">; value: Decimal }>;
};

/** Open positions at the end with their snapshot (quantity ≠ 0). */
export function openPositions(data: HoldingPeriodData): Array<{ track: PositionTrack; snapshot: SnapshotRow }> {
  return data.tracks
    .map((track) => ({ track, snapshot: data.closing.get(track.key) }))
    .filter((p): p is { track: PositionTrack; snapshot: SnapshotRow } => p.snapshot !== undefined && !p.snapshot.quantity.isZero());
}

export function isEstimatedSource(source: string): boolean {
  return !isMarketPriced(source);
}

export function buildBreakdown(a: AllocationContext, dimension: Dimension, cash: CashRow[], total: Decimal, returns: SliceReturns): AllocationSlice[] {
  const drafts = new Map<string, SliceDraft>();
  const slot = (bucket: string, isCash: boolean) => {
    let d = drafts.get(bucket);
    if (!d) {
      d = { value: ZERO, isCash, estimated: false, instruments: new Set(), members: new Map() };
      drafts.set(bucket, d);
    }
    return d;
  };
  const exposure = exposureFor(a);
  for (const { track, snapshot } of openPositions(a.data)) {
    const instrument = a.instruments.get(track.instrumentId);
    const exposures = CLASSIFYING.has(dimension)
      ? exposure.exposures(track.instrumentId, dimension, a.period.end) ?? [{ bucket: UNCLASSIFIED_BUCKET, weight: 1 }]
      : [{ bucket: securityBucket(dimension, instrument, track.accountId, a.ctx, snapshot), weight: 1 }];
    for (const { bucket, weight } of exposures) {
      const value = weight === 1 ? snapshot.value : snapshot.value.mul(weightToDecimal(weight));
      const d = slot(bucket, false);
      d.value = d.value.plus(value);
      d.instruments.add(track.instrumentId);
      // The flag tolerates a market close carried up to 10 days (math/estimates.ts).
      if (countsAsEstimate(snapshot.priceSource, snapshot.date, snapshot.priceDate)) d.estimated = true;
      const existing = d.members.get(track.instrumentId);
      if (existing) {
        existing.value = existing.value.plus(value);
        if (!existing.member.accountIds.includes(track.accountId)) existing.member.accountIds = [...existing.member.accountIds, track.accountId].sort();
      } else {
        d.members.set(track.instrumentId, {
          member: {
            key: track.instrumentId,
            instrumentId: track.instrumentId,
            instrumentToken: instrumentToken(a.ctx.vault, track.instrumentId),
            accountIds: [track.accountId],
            name: instrument?.name ?? track.instrumentId,
            symbol: instrument?.symbol ?? null,
            currency: tradingCurrency(instrument, snapshot)
          },
          value
        });
      }
    }
  }
  for (const c of cash) {
    const bucket = cashBucket(dimension, c.accountId, c.currency, a.ctx);
    const isCashBucket = bucket === CASH_BUCKET || bucket.startsWith("CASH:") || bucket === IN_TRANSIT_BUCKET;
    const d = slot(bucket, isCashBucket);
    const value = c.value ?? ZERO;
    d.value = d.value.plus(value);
    if (c.fxMissing) d.estimated = true;
    const key = `cash:${c.accountId}:${c.currency}`;
    d.members.set(key, {
      member: { key, instrumentId: null, instrumentToken: null, accountIds: c.inTransit?.accountIds ?? [c.accountId], name: `Cash (${c.currency}) · ${c.accountName}`, symbol: null, currency: c.currency },
      value
    });
  }
  const weightOf = (v: Decimal) => (total.gt(0) ? statRatio(v, total) ?? 0 : 0);
  // Slices tie exactly to the rounded total, and members to their slice (largest remainder).
  const entries = [...drafts.entries()];
  const sliceValues = allocatePennies(entries.map(([, d]) => d.value), pennies(total));
  return entries
    .map(([bucket, d], index) => {
      const members = [...d.members.values()].sort((x, y) => y.value.comparedTo(x.value) || x.member.name.localeCompare(y.member.name));
      const memberValues = allocatePennies(members.map((m) => m.value), sliceValues[index]);
      return {
        dimension,
        bucket,
        label: bucketLabel(dimension, bucket, a.ctx, a.instruments),
        value: moneyString(sliceValues[index]),
        weight: weightOf(d.value),
        holdings: d.instruments.size,
        periodReturn: d.isCash ? null : returns.forSlice(dimension, bucket),
        isCash: d.isCash,
        isUnclassified: bucket === UNCLASSIFIED_BUCKET,
        estimated: d.estimated,
        members: members.map(({ member, value }, i) => ({ ...member, value: moneyString(memberValues[i]), weight: weightOf(value) }))
      };
    })
    .sort((x, y) => new Decimal(y.value).comparedTo(new Decimal(x.value)) || x.label.localeCompare(y.label));
}

/** Memoised slice returns for one request. */
export class SliceReturns {
  private readonly cache = new Map<string, ReturnFigure | null>();

  constructor(private readonly a: AllocationContext) {}

  forSlice(dimension: Dimension, bucket: string): ReturnFigure | null {
    const key = `${dimension}|${bucket}`;
    if (this.cache.has(key)) return this.cache.get(key) ?? null;
    const value = this.compute(dimension, bucket);
    this.cache.set(key, value);
    return value;
  }

  /** Account-scope IRR including cash for a set of accounts. */
  forAccounts(accountIds: string[]): ReturnFigure | null {
    const key = `accounts|${[...accountIds].sort().join(",")}`;
    if (this.cache.has(key)) return this.cache.get(key) ?? null;
    const ids = [...accountIds].sort();
    const covering = this.a.scopeSeries && ids.join(",") === this.a.ctx.query.accountIds.join(",");
    const series = ids.map((id) => this.a.accountSeries.get(id)).filter((s): s is AccountDaily => s !== undefined);
    const value = covering ? scopeMwr(this.a.scopeSeries!, this.a.period.start, this.a.period.end) : series.length === 0 ? null : scopeMwr(combineAccountSeries(series), this.a.period.start, this.a.period.end);
    this.cache.set(key, value);
    return value;
  }

  private compute(dimension: Dimension, bucket: string): ReturnFigure | null {
    if (bucket === CASH_BUCKET || bucket.startsWith("CASH:") || bucket === IN_TRANSIT_BUCKET) return null;
    if (ACCOUNT_LIKE.has(dimension)) {
      const ids = this.a.ctx.scopeAccounts.filter((acc) => securityBucket(dimension, undefined, acc.id, this.a.ctx) === bucket).map((acc) => acc.id);
      return this.forAccounts(ids);
    }
    const tracks = this.a.data.tracks.filter((t) => {
      if (dimension === "currency") {
        const snap = this.a.data.closing.get(t.key) ?? this.a.data.opening.get(t.key) ?? null;
        return tradingCurrency(this.a.instruments.get(t.instrumentId), snap) === bucket;
      }
      return securityBucket(dimension, this.a.instruments.get(t.instrumentId), t.accountId, this.a.ctx) === bucket;
    });
    if (tracks.length === 0) return null;
    const figures = summarizeTracks(tracks, this.a.data);
    return figures.hasExposure ? figures.irr : null;
  }
}
