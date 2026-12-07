import type { HoldingsData, ResolvedQuery } from "@/lib/analytics/types";
import { MetricStrip, type Metric } from "@/components/analytics/shared/MetricStrip";
import { InspectorButton, type InspectorRow } from "@/components/analytics/shared/Inspector";
import { LiveTag } from "@/components/analytics/shared/LiveTag";
import { liveOfView } from "@/components/analytics/shared/live";
import { formatAmount, formatDateRange, formatGbp, formatLocalDate, formatReturn, formatWeight, plural, rateTone, returnBasis, returnReason } from "@/lib/ui/format";

type Summary = HoldingsData["summary"];

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Cash lines by account and currency. Missing FX is "no exchange rate", never £0. */
export function cashRows(cash: Summary["cash"]): InspectorRow[] {
  return cash.map((c) => ({
    key: `${c.accountId}:${c.currency}`,
    label: (
      <>
        {c.accountName} · {c.currency}
        {c.currency !== "GBP" ? <span className="block text-[11px]">{formatAmount(c.balance, c.currency, { decimals: 2 })}</span> : null}
      </>
    ),
    value: c.fxMissing || c.value === null ? <span className="text-estimated">No exchange rate</span> : formatGbp(c.value, { decimals: 2 })
  }));
}

/**
 * The register summary (DESIGN_SPEC "Register summary"): scope IRR, total value, securities
 * with the open count, and cash with its weight, for the whole global scope whatever the
 * table's tab or search. Inspectors give the value components and cash by account and
 * currency.
 */
export function RegisterSummary({ summary, query }: { summary: Summary; query: ResolvedQuery }) {
  const irr = summary.irr;
  const fxMissing = summary.cash.filter((c) => c.fxMissing || c.value === null);
  const end = formatLocalDate(query.period.end);
  const metrics: Metric[] = [
    {
      key: "irr",
      label: "Portfolio IRR",
      value: formatReturn(irr),
      tone: irr.value === null ? "neutral" : rateTone(irr.value),
      sub: irr.value === null ? returnReason(irr) : `${capitalise(returnBasis(irr))}${irr.estimated ? " · includes estimated prices" : ""}`,
      inspector: (
        <InspectorButton
          label="How the portfolio IRR is measured"
          title="Money-weighted return (IRR)"
          rows={[
            { key: "dates", label: "Dates", value: irr.window ? formatDateRange(irr.window.start, irr.window.end) : "—" },
            { key: "irr", label: `IRR · ${returnBasis(irr)}`, value: formatReturn(irr), strong: true }
          ]}
        >
          The return earned by your invested pounds in the selected accounts, cash included. It takes account of how much you paid in or took
          out and when. {irr.annualised ? "Shown as an annual rate." : "Shown for this period."}
        </InspectorButton>
      )
    },
    {
      key: "value",
      label: "Portfolio value",
      value: formatGbp(summary.totalValue),
      tag: liveOfView(query) ? <LiveTag live={liveOfView(query)} /> : undefined,
      sub: "Including cash",
      inspector: (
        <InspectorButton
          label="How portfolio value is made up"
          title={`Value at ${end}`}
          rows={[
            { key: "sec", label: "Securities", value: formatGbp(summary.securitiesValue, { decimals: 2 }) },
            { key: "cash", label: "Cash", value: formatGbp(summary.cashValue, { decimals: 2 }) },
            { key: "total", label: "Portfolio value", value: formatGbp(summary.totalValue, { decimals: 2 }), strong: true }
          ]}
        >
          {plural(summary.openCount, "open position")} and {plural(summary.closedCount, "closed position")} in scope. Cash is translated into pounds at
          the closing date.
        </InspectorButton>
      )
    },
    {
      key: "securities",
      label: "Securities",
      value: formatGbp(summary.securitiesValue),
      sub: plural(summary.openCount, "open position")
    },
    {
      key: "cash",
      label: "Cash",
      value: formatGbp(summary.cashValue),
      sub: fxMissing.length
        ? `Incomplete: ${plural(fxMissing.length, "balance")} without an exchange rate`
        : summary.cashWeight === null
          ? "Share of portfolio unknown"
          : `${formatWeight(summary.cashWeight, 1)} of portfolio`,
      inspector: (
        <InspectorButton
          label="Cash by account and currency"
          title={`Cash at ${end}`}
          align="right"
          rows={[...cashRows(summary.cash), { key: "total", label: "Cash in pounds", value: formatGbp(summary.cashValue, { decimals: 2 }), strong: true }]}
        >
          {summary.cash.length === 0
            ? "No cash balances in the selected accounts."
            : fxMissing.length
              ? "Balances without an exchange rate are left out of the total; they are not zero."
              : "Foreign balances are translated at the closing date's exchange rate."}
        </InspectorButton>
      )
    }
  ];
  return <MetricStrip label="Register summary" metrics={metrics} />;
}
