import type { OverviewData } from "@/lib/analytics/types";
import { MetricStrip, type Metric } from "@/components/analytics/shared/MetricStrip";
import { InspectorButton } from "@/components/analytics/shared/Inspector";
import { LiveTag } from "@/components/analytics/shared/LiveTag";
import { liveOfView } from "@/components/analytics/shared/live";
import { benchmarkShortName, formatGbp, formatLocalDate, formatRate, moneyTone, ownTransfersNote } from "@/lib/ui/format";

/**
 * The four-figure summary (DESIGN_SPEC "Summary strip"): value, period gain with gain on
 * capital provided, lifetime net invested, and the difference versus the shadow portfolio.
 * Each figure has an inspector with its components.
 */
export function SummaryStrip({ data, performanceHref }: { data: OverviewData; performanceHref: string }) {
  const h = data.headline;
  const period = data.query.period;
  const bench = h.benchmark;
  const benchName = bench ? benchmarkShortName(bench.name) : null;
  const benchUsable = bench !== null && bench.coverage.status !== "UNAVAILABLE" && bench.aheadBy !== null;
  const endsAtValuation = data.query.run?.valuationDate === period.end;
  // Value and gain move with live quotes and rates while the view ends today (WP31).
  const live = liveOfView(data.query);
  const liveTag = live ? <LiveTag live={live} /> : undefined;

  const metrics: Metric[] = [
    {
      key: "value",
      label: "Portfolio value",
      value: formatGbp(h.value),
      tag: liveTag,
      sub: "Holdings and cash",
      inspector: (
        <InspectorButton
          label="How portfolio value is made up"
          title={`Value at ${formatLocalDate(period.end)}`}
          rows={[
            { key: "sec", label: "Securities", value: formatGbp(h.securitiesValue, { decimals: 2 }) },
            { key: "cash", label: "Cash", value: formatGbp(h.cashValue, { decimals: 2 }) },
            { key: "total", label: "Portfolio value", value: formatGbp(h.value, { decimals: 2 }), strong: true }
          ]}
        >
          {h.openInstruments} open holdings. Cash is translated into pounds at the closing date.
        </InspectorButton>
      )
    },
    {
      key: "gain",
      label: "Investment gain",
      value: formatGbp(h.periodGain, { signed: true }),
      tone: moneyTone(h.periodGain),
      tag: liveTag,
      sub: h.gainOnCapital === null ? "— on capital provided" : `${formatRate(h.gainOnCapital, { decimals: 1 })} on capital provided`,
      inspector: (
        <InspectorButton
          label="How investment gain is calculated"
          title="Gain in the selected period"
          rows={[
            { key: "open", label: "Opening value", value: formatGbp(h.opening, { decimals: 2 }) },
            { key: "dep", label: "Deposits", value: formatGbp(h.grossDeposits, { decimals: 2 }) },
            { key: "wd", label: "Withdrawals", value: formatGbp(h.grossWithdrawals, { decimals: 2 }) },
            { key: "net", label: "Net flows", value: formatGbp(h.netFlows, { decimals: 2, signed: true }) },
            { key: "close", label: "Closing value", value: formatGbp(h.value, { decimals: 2 }) },
            { key: "gain", label: "Gain", value: formatGbp(h.periodGain, { decimals: 2, signed: true }), strong: true }
          ]}
        >
          Gain is closing value minus opening value minus net flows. Gain on capital provided divides it by your opening value plus
          deposits during the period. IRR also takes the dates of those deposits into account.{ownTransfersNote(h.ownTransfers, data.query.baseCurrency)}
        </InspectorButton>
      )
    },
    {
      key: "invested",
      label: "Net invested",
      value: formatGbp(h.netInvested),
      sub: endsAtValuation ? "Since inception" : `Since inception, to ${formatLocalDate(period.end)}`,
      inspector: (
        <InspectorButton
          label="How net invested is calculated"
          title="From your first transaction to the period end"
          align="right"
          rows={[
            { key: "dep", label: "Deposits", value: formatGbp(h.lifetimeDeposits, { decimals: 2 }) },
            { key: "wd", label: "Withdrawals", value: formatGbp(h.lifetimeWithdrawals, { decimals: 2 }) },
            { key: "net", label: "Net invested", value: formatGbp(h.netInvested, { decimals: 2 }), strong: true }
          ]}
        >
          Includes shares transferred in at their market value on the day they arrived.{ownTransfersNote(h.lifetimeOwnTransfers, data.query.baseCurrency)}
        </InspectorButton>
      )
    },
    {
      key: "benchmark",
      label: "Benchmark difference",
      value: benchUsable ? formatGbp(bench!.aheadBy, { signed: true }) : "—",
      tone: benchUsable ? moneyTone(bench!.aheadBy) : "neutral",
      sub: bench === null ? "No benchmark selected" : benchUsable ? `${benchName} · same cash flows` : `No ${benchName} history for these dates`,
      href: benchUsable ? performanceHref : undefined,
      hrefLabel: benchUsable ? `${formatGbp(bench!.aheadBy, { signed: true })} against ${benchName}: compare in Performance` : undefined
    }
  ];

  return <MetricStrip label="Summary" metrics={metrics} />;
}
