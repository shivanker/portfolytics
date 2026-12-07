/**
 * Holding detail logic (DESIGN_SPEC "Holding IRR and snapshot", "Price and trades",
 * "Position size", "Cost and value", "Transactions"). Pure and client-safe.
 *
 * Chart coordinates are display numbers (BUILD_NOTES ruling 4). A trade's execution price is
 * a decimal string; it becomes a number only here, at the renderer boundary, to place its
 * marker on the split-consistent quote scale. Labels keep the original strings.
 */
import type { HoldingDetail, HoldingTradeType, LiveMark, LocalDate, PointQuality, PriceSource } from "@/lib/analytics/types";

type TransactionType = HoldingDetail["transactions"][number]["type"];
import { ESTIMATED_PRICE_SOURCES } from "@/lib/analytics/types";
import type { ChartDatum, ChartMarker } from "@/components/analytics/shared/TimeSeriesChart";
import { addDays, daysBetween } from "@/lib/analytics/dates";
import { formatLocalDate, formatPrice, formatQuantity, toChartNumber } from "@/lib/ui/format";
import { PRICE_SOURCE_LABELS, liveLastPriceText } from "@/components/analytics/holdings/labels";
import { holdingLive } from "@/components/analytics/shared/live";

type Trade = HoldingDetail["trades"][number];
type PricePoint = HoldingDetail["priceSeries"][number];

const ESTIMATED = new Set<PriceSource>(ESTIMATED_PRICE_SOURCES);

/** Quality of one quote: estimated sources dash the line; an unpriced day leaves a gap. */
export function priceQuality(source: PriceSource): PointQuality {
  if (source === "UNPRICED") return "INCOMPLETE";
  return ESTIMATED.has(source) ? "ESTIMATED" : "MARKET";
}

/** Six decimals is plenty for a chart coordinate and keeps readouts free of float noise. */
function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/** A raw quote or execution price in period-end share units (divide by the split factor). */
export function splitAdjusted(price: number | null, splitFactor: number): number | null {
  if (price === null || !Number.isFinite(price)) return null;
  const factor = Number.isFinite(splitFactor) && splitFactor > 0 ? splitFactor : 1;
  return round6(price / factor);
}

/** Quote gaps longer than this break the line rather than drawing across missing data. */
export const QUOTE_GAP_DAYS = 35;

export type PriceDatum = ChartDatum & { price: number | null; raw: number | null; source: PriceSource | null; splitFactor: number };

/**
 * The price line: split-adjusted quotes with their quality, and a null break inserted in
 * any gap longer than `QUOTE_GAP_DAYS` so a sparse history never looks continuous.
 */
export function priceChartData(series: readonly PricePoint[], gapDays = QUOTE_GAP_DAYS): PriceDatum[] {
  const out: PriceDatum[] = [];
  let previous: PricePoint | null = null;
  for (const point of series) {
    if (previous && daysBetween(previous.date, point.date) > gapDays) {
      out.push({ date: midpoint(previous.date, point.date), price: null, raw: null, source: null, splitFactor: 1 });
    }
    const quality = priceQuality(point.source);
    out.push({
      date: point.date,
      quality,
      price: quality === "INCOMPLETE" ? null : splitAdjusted(point.price, point.splitFactor),
      raw: quality === "INCOMPLETE" ? null : point.price,
      source: point.source,
      splitFactor: point.splitFactor
    });
    previous = point;
  }
  return out;
}

function midpoint(a: LocalDate, b: LocalDate): LocalDate {
  return addDays(a, Math.floor(daysBetween(a, b) / 2));
}

export const TRADE_LABELS: Record<HoldingTradeType, { one: string; many: string }> = {
  BUY: { one: "Buy", many: "buys" },
  SELL: { one: "Sell", many: "sells" },
  TRANSFER_IN: { one: "Transfer in", many: "transfers in" },
  TRANSFER_OUT: { one: "Transfer out", many: "transfers out" },
  VEST: { one: "Vest", many: "vests" }
};

/** Up (filled ▲) for acquisitions, down (hollow ▽) for disposals. */
export function tradeSide(type: HoldingTradeType): "up" | "down" {
  return type === "SELL" || type === "TRANSFER_OUT" ? "down" : "up";
}

export type TradeMarker = ChartMarker & { trades: Trade[] };

/**
 * Buy and sell markers at execution prices on the split-consistent scale. Trades on the same
 * day and side combine into one marker with a count, placed at their quantity-weighted
 * adjusted price. A trade without an execution price (an in-kind transfer) sits on the
 * day's adjusted close when there is one, else on the date rail.
 */
export function tradeMarkers(trades: readonly Trade[], series: readonly PricePoint[]): TradeMarker[] {
  const closeByDate = new Map(series.filter((p) => p.source !== "UNPRICED").map((p) => [p.date, splitAdjusted(p.price, p.splitFactor)]));
  const groups = new Map<string, Trade[]>();
  for (const trade of trades) {
    const key = `${trade.date}|${tradeSide(trade.type)}`;
    const list = groups.get(key);
    if (list) list.push(trade);
    else groups.set(key, [trade]);
  }
  const markers: TradeMarker[] = [];
  for (const list of groups.values()) {
    const first = list[0];
    const kind = tradeSide(first.type);
    let weighted = 0;
    let weight = 0;
    for (const trade of list) {
      const adjusted = splitAdjusted(toChartNumber(trade.price), trade.splitFactor);
      const units = Math.abs(toChartNumber(trade.quantity) ?? 0);
      if (adjusted === null) continue;
      const w = units > 0 ? units : 1;
      weighted += adjusted * w;
      weight += w;
    }
    const y = weight > 0 ? round6(weighted / weight) : closeByDate.get(first.date) ?? null;
    const currency = first.currency;
    const sameType = list.every((t) => t.type === first.type);
    const label =
      list.length === 1
        ? `${TRADE_LABELS[first.type].one} at ${y === null ? "an unknown price" : formatPrice(String(y), currency)}${first.splitFactor !== 1 ? " (split-adjusted)" : ""}`
        : `${list.length} ${sameType ? TRADE_LABELS[first.type].many : kind === "up" ? "acquisitions" : "disposals"} combined${y === null ? "" : `, average ${formatPrice(String(y), currency)}`}`;
    markers.push({ date: first.date, kind, y, count: list.length, label, trades: list });
  }
  return markers.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.kind === b.kind ? 0 : a.kind === "up" ? -1 : 1));
}

/** "10-for-1 split on 10 Jun 2024"; ratios below 1 are consolidations. */
export function splitText(split: HoldingDetail["splits"][number]): string {
  if (split.ratio >= 1) return `${formatRatio(split.ratio)}-for-1 split on ${formatLocalDate(split.date)}`;
  return `1-for-${formatRatio(1 / split.ratio)} consolidation on ${formatLocalDate(split.date)}`;
}

/** The short annotation at a split's step on the position chart: "10-for-1 split", "1-for-5 consolidation". */
export function splitShortText(split: HoldingDetail["splits"][number]): string {
  return split.ratio >= 1 ? `${formatRatio(split.ratio)}-for-1 split` : `1-for-${formatRatio(1 / split.ratio)} consolidation`;
}

/** The price chart's unit line: "USD per share · split-adjusted", "Pence (GBX) per unit". */
export function priceUnitText(currency: string, vehicle: string, splitAdjusted: boolean): string {
  const unit = currency === "GBX" || currency === "GBp" ? "Pence (GBX)" : currency;
  return `${unit} per ${vehicle === "FUND" ? "unit" : "share"}${splitAdjusted ? " · split-adjusted" : ""}`;
}

function formatRatio(value: number): string {
  return Number.isInteger(value) ? String(value) : String(round6(value));
}

/** The split basis of the price chart, or null when no quote in the period needed adjusting. */
export function splitBasisText(detail: Pick<HoldingDetail, "splits" | "priceSeries" | "trades">): string | null {
  const adjusted = detail.priceSeries.some((p) => p.splitFactor !== 1) || detail.trades.some((t) => t.splitFactor !== 1);
  if (!adjusted || detail.splits.length === 0) return null;
  const list = detail.splits.map(splitText).join("; ");
  return `Earlier prices are divided by later splits to match today's shares (${list}).`;
}

/** How many days before the period end the quotes stop; more than this needs saying. */
export const LAST_QUOTE_TOLERANCE_DAYS = 5;

/** The last quote date when the history stops well before the period end (delisted, unlisted or sparse). */
export function lastQuoteGap(series: readonly PricePoint[], periodEnd: LocalDate): LocalDate | null {
  const last = [...series].reverse().find((p) => p.source !== "UNPRICED");
  if (!last) return null;
  return daysBetween(last.date, periodEnd) > LAST_QUOTE_TOLERANCE_DAYS ? last.date : null;
}

// ---------------------------------------------------------------------------
// Position size and cost/value
// ---------------------------------------------------------------------------

export type PositionEvent = { date: LocalDate; label: string };

export const TRANSACTION_LABELS: Partial<Record<TransactionType, string>> = {
  BUY: "Buy",
  SELL: "Sell",
  DEPOSIT: "Deposit",
  WITHDRAWAL: "Withdrawal",
  TRANSFER_IN: "Transfer in",
  TRANSFER_OUT: "Transfer out",
  DIVIDEND: "Dividend",
  INTEREST: "Interest",
  FEE: "Fee",
  TAX: "Tax",
  FX: "Currency exchange",
  SPLIT: "Split",
  VEST: "Vest",
  ADJUSTMENT: "Adjustment",
  UNKNOWN: "Unrecognised"
};

export function transactionLabel(type: TransactionType): string {
  return TRANSACTION_LABELS[type] ?? type.charAt(0) + type.slice(1).toLowerCase().replace(/_/g, " ");
}

/** Ledger events that change the number of units held. */
const POSITION_EVENTS = new Set<TransactionType>(["BUY", "SELL", "TRANSFER_IN", "TRANSFER_OUT", "VEST", "SPLIT", "ADJUSTMENT"]);
/** Of those, the ones whose `price` is an execution price (a split or adjustment has none). */
const PRICED_EVENTS = new Set<TransactionType>(["BUY", "SELL", "TRANSFER_IN", "TRANSFER_OUT", "VEST"]);

/**
 * Whether an event changes the position. Dividends, interest, fees and tax do not: their
 * ledger `quantity` and `price` are the shares entitled and the amount per share, which must
 * not be printed as a position change or a trade price.
 */
export function changesPosition(type: TransactionType): boolean {
  return POSITION_EVENTS.has(type);
}

/** Whether an event's ledger price is an execution price (shown under "Trade price"). */
export function hasTradePrice(type: TransactionType): boolean {
  return PRICED_EVENTS.has(type);
}

/**
 * What the ledger's raw `quantity` and `price` mean for an event, for the expanded detail:
 * a trade's units and execution price, a dividend's shares entitled and amount per share.
 */
export function rawFieldLabels(type: TransactionType): { quantity: string; price: string } {
  if (type === "DIVIDEND") return { quantity: "Shares entitled", price: "Dividend per share" };
  if (type === "SPLIT") return { quantity: "Units added by the split", price: "Ledger price" };
  if (changesPosition(type)) return { quantity: "Ledger quantity", price: "Execution price" };
  return { quantity: "Ledger quantity (no position change)", price: "Ledger price (not a trade)" };
}

/** Quantity-changing ledger events by date (trades, transfers, splits), for the position readout. */
export function quantityEvents(transactions: HoldingDetail["transactions"]): Map<LocalDate, PositionEvent[]> {
  const out = new Map<LocalDate, PositionEvent[]>();
  for (const tx of transactions) {
    if (tx.quantity === null) continue;
    if (!["BUY", "SELL", "TRANSFER_IN", "TRANSFER_OUT", "SPLIT", "VEST", "ADJUSTMENT"].includes(tx.type)) continue;
    const list = out.get(tx.date) ?? [];
    list.push({ date: tx.date, label: `${transactionLabel(tx.type)} ${formatQuantity(tx.quantity, { signed: true })}` });
    out.set(tx.date, list);
  }
  return out;
}

/** Position size points: ledger quantity (actual units), step-after, with quality. */
export function positionChartData(series: HoldingDetail["positionSeries"]): ChartDatum[] {
  return series.map((p) => ({ date: p.date, quality: p.quality, quantity: p.quantity }));
}

/** Cost and value points. A point without a usable price gaps the market value only. */
export function costValueChartData(series: HoldingDetail["positionSeries"]): ChartDatum[] {
  return series.map((p) => ({ date: p.date, quality: p.quality, value: p.quality === "INCOMPLETE" ? null : p.value, costBasis: p.costBasis, quantity: p.quantity }));
}

// ---------------------------------------------------------------------------
// Account filter and scope text
// ---------------------------------------------------------------------------

/** The account the detail is narrowed to, if the filter names one of the instrument's accounts. */
export function filterAccount(accounts: HoldingDetail["accounts"], accountFilter: string | null): HoldingDetail["accounts"][number] | null {
  if (!accountFilter) return null;
  return accounts.find((a) => a.id === accountFilter) ?? null;
}

/** "Trading 212 ISA", or "2 accounts" when the instrument spans several. */
export function accountsText(accounts: HoldingDetail["accounts"], filtered: HoldingDetail["accounts"][number] | null): string {
  if (filtered) return filtered.name;
  if (accounts.length === 1) return accounts[0].name;
  return `${accounts.length} accounts`;
}

export const IRR_FLOW_LABELS: Record<HoldingDetail["irrFlows"][number]["kind"], string> = {
  OPENING: "Opening value",
  BUY: "Buy",
  SELL: "Sale",
  DIVIDEND: "Dividend",
  IN_KIND_IN: "Transfer in",
  IN_KIND_OUT: "Transfer out",
  TERMINAL: "Closing value"
};

// ---------------------------------------------------------------------------
// Live prices (WP31)
// ---------------------------------------------------------------------------

/**
 * The holding's own live inputs on the valuation date (its quote and its currency's live rate),
 * only when the view ends on the valuation date and the position is open; else null.
 */
export function detailLive(detail: Pick<HoldingDetail, "query" | "summary">): LiveMark | null {
  const q = detail.query;
  if (!q.run || q.run.valuationDate !== q.period.end || detail.summary.status !== "OPEN") return null;
  return holdingLive(detail.summary.lastPrice);
}

/**
 * The source of one price point in words: "Live quote · 15:42 · USD at live rate 08:10" for the
 * live point that is the last price, else the source's label ("Market close").
 */
export function pricePointSourceText(source: PriceSource, date: LocalDate, lastPrice: HoldingDetail["summary"]["lastPrice"]): string {
  if (source === "MARKET_LIVE" && lastPrice && lastPrice.date === date) {
    const live = liveLastPriceText(lastPrice, (d) => `As at ${formatLocalDate(d)}`);
    if (live) return live;
  }
  return PRICE_SOURCE_LABELS[source];
}

/** The last price's source line in the snapshot when anything behind it is live, else null. */
export function lastPriceLiveText(lastPrice: HoldingDetail["summary"]["lastPrice"]): string | null {
  return lastPrice ? liveLastPriceText(lastPrice, (d) => `As at ${formatLocalDate(d)}`) : null;
}
