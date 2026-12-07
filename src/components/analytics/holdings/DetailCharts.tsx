"use client";

import { useMemo } from "react";
import type { HoldingDetail } from "@/lib/analytics/types";
import { ChartLegend, TimeSeriesChart, type ChartDatum, type ReadoutRow, type SeriesSpec } from "@/components/analytics/shared/TimeSeriesChart";
import {
  TRADE_LABELS,
  pricePointSourceText,
  costValueChartData,
  positionChartData,
  priceChartData,
  quantityEvents,
  splitShortText,
  splitText,
  tradeMarkers,
  type PriceDatum
} from "@/components/analytics/holdings/detail";
import { formatAmount, formatGbp, formatPrice, formatQuantity } from "@/lib/ui/format";

/**
 * Price and trades (DESIGN_SPEC "Price and trades"): the native quote line on the
 * split-consistent basis, filled ▲ at buys and hollow ▽ at sells placed at their execution
 * prices (coincident trades combined with a count), estimated segments dashed. The readout
 * gives the day's close with its source and every trade that day: side, quantity,
 * execution price, fees, the GBP cash movement and the account.
 */
export function PriceTradesChart({
  priceSeries,
  trades,
  currency,
  seriesLabel,
  accountNames,
  label,
  lastPrice = null,
  provisional
}: {
  priceSeries: HoldingDetail["priceSeries"];
  trades: HoldingDetail["trades"];
  currency: string;
  seriesLabel: string;
  accountNames: Record<string, string>;
  label: string;
  /** The holding's last price, whose live quote and rate name the live point's source (WP31). */
  lastPrice?: HoldingDetail["summary"]["lastPrice"];
  /** Today's live point, drawn as a provisional end (WP31). */
  provisional?: { date: string; label: string };
}) {
  const data = useMemo(() => priceChartData(priceSeries), [priceSeries]);
  const markers = useMemo(() => tradeMarkers(trades, priceSeries), [trades, priceSeries]);
  const tradesByDate = useMemo(() => {
    const map = new Map<string, HoldingDetail["trades"]>();
    for (const t of trades) map.set(t.date, [...(map.get(t.date) ?? []), t]);
    return map;
  }, [trades]);
  const estimated = data.some((d) => d.quality === "ESTIMATED");
  const series: SeriesSpec[] = [{ key: "price", label: seriesLabel, color: "mint" }];

  function readoutRows(datum: ChartDatum): ReadoutRow[] {
    const d = datum as PriceDatum;
    const rows: ReadoutRow[] = [];
    if (d.source) rows.push({ key: "source", label: "Source", value: pricePointSourceText(d.source, d.date, lastPrice) });
    if (d.raw !== null && d.splitFactor !== 1) rows.push({ key: "raw", label: `Quoted then (÷${d.splitFactor})`, value: formatPrice(String(d.raw), currency) });
    for (const t of tradesByDate.get(d.date) ?? []) {
      rows.push({
        key: `${t.id}-a`,
        label: `${TRADE_LABELS[t.type].one} ${formatQuantity(t.quantity, { signed: true })}`,
        value: t.price === null ? "no price" : formatPrice(t.price, t.currency)
      });
      rows.push({
        key: `${t.id}-b`,
        label: `Fees ${formatAmount(t.fees, t.currency, { decimals: 2 })} · ${accountNames[t.accountId] ?? "Account"}`,
        value: formatGbp(t.amountBase, { signed: true, decimals: 2 })
      });
    }
    return rows;
  }

  return (
    <>
      <TimeSeriesChart
        label={label}
        data={data}
        series={series}
        markers={markers}
        surface="pine"
        yFormat="price"
        currency={currency}
        height={210}
        compactHeight={190}
        dashEstimates
        readoutRows={readoutRows}
        provisional={provisional}
      />
      <ChartLegend
        surface="pine"
        series={estimated ? [...series, { key: "est", label: "Estimated price", color: "mint", style: "dashed" }] : series}
        markers={markers.length ? "Buy / sell" : undefined}
      />
    </>
  );
}

/**
 * Position size (DESIGN_SPEC "Position size"): ledger quantity, step-after from zero, actual
 * units, and each split dated at its step with the shared annotation ("10-for-1 split").
 */
export function PositionSizeChart({
  positionSeries,
  transactions,
  splits,
  label
}: {
  positionSeries: HoldingDetail["positionSeries"];
  transactions: HoldingDetail["transactions"];
  splits: HoldingDetail["splits"];
  label: string;
}) {
  const data = useMemo(() => positionChartData(positionSeries), [positionSeries]);
  const events = useMemo(() => quantityEvents(transactions), [transactions]);
  const splitByDate = useMemo(() => new Map(splits.map((s) => [s.date, s])), [splits]);
  const series: SeriesSpec[] = [{ key: "quantity", label: "Shares", color: "actual", curve: "stepAfter" }];

  function readoutRows(datum: ChartDatum, index: number): ReadoutRow[] {
    const rows: ReadoutRow[] = [];
    const list = events.get(datum.date) ?? [];
    const split = splitByDate.get(datum.date);
    if (list.length || split) {
      const before = index > 0 ? (data[index - 1].quantity as number | null) : 0;
      rows.push({ key: "before", label: "Before", value: before === null ? "—" : formatQuantity(String(before)) });
      for (const [i, e] of list.entries()) rows.push({ key: `e${i}`, label: e.label, value: "" });
      if (split && !list.some((e) => e.label.startsWith("Split"))) rows.push({ key: "split", label: splitText(split), value: "" });
    }
    return rows;
  }

  return (
    <>
      <TimeSeriesChart
        label={label}
        data={data}
        series={series}
        yFormat="quantity"
        zeroBased
        height={180}
        compactHeight={170}
        readoutRows={readoutRows}
        annotations={splits.map((split) => ({ date: split.date, label: splitShortText(split) }))}
      />
      <ChartLegend series={series} />
    </>
  );
}

/** Cost and value (DESIGN_SPEC "Cost and value"): solid market value against dashed, stepped remaining book cost on one GBP axis. */
export function CostValueChart({
  positionSeries,
  label,
  provisional
}: {
  positionSeries: HoldingDetail["positionSeries"];
  label: string;
  /** Today's point when the holding's quote or rate is live (WP31). */
  provisional?: { date: string; label: string };
}) {
  const data = useMemo(() => costValueChartData(positionSeries), [positionSeries]);
  const series: SeriesSpec[] = [
    { key: "value", label: "Market value", color: "actual" },
    { key: "costBasis", label: "Book cost", color: "comparison", style: "dashed", curve: "stepAfter" }
  ];

  function readoutRows(datum: ChartDatum): ReadoutRow[] {
    const value = datum.value as number | null;
    const cost = datum.costBasis as number | null;
    const quantity = datum.quantity as number | null;
    return [
      { key: "q", label: "Shares", value: quantity === null ? "—" : formatQuantity(String(quantity)) },
      // Display-only difference of two chart numbers (BUILD_NOTES ruling 4 allows tooltips to format them).
      { key: "u", label: "Unrealised", value: value === null || cost === null ? "—" : formatGbp(value - cost, { signed: true, decimals: 2 }) }
    ];
  }

  return (
    <>
      <TimeSeriesChart
        label={label}
        data={data}
        series={series}
        yFormat="money"
        zeroBased
        height={180}
        compactHeight={170}
        dashEstimates
        readoutRows={readoutRows}
        provisional={provisional ? { ...provisional, keys: ["value"] } : undefined}
      />
      <ChartLegend series={series} />
    </>
  );
}
