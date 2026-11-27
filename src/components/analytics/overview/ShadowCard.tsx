import Link from "next/link";
import type { AnalyticsFilters, BenchmarkCoverage, LocalDate, OverviewData } from "@/lib/analytics/types";
import { Panel, PanelHeader } from "@/components/analytics/shared/Panel";
import { PairedBars } from "@/components/analytics/shared/Bars";
import { InspectorButton } from "@/components/analytics/shared/Inspector";
import { EmptyState } from "@/components/analytics/shared/states";
import { BenchmarkPicker } from "@/components/analytics/shell/BenchmarkPicker";
import { benchmarkShortName, displaySign, formatGbp, formatLocalDate, formatPp, formatReturn, moneyTone, returnBasis, toneClass } from "@/lib/ui/format";

/** "Ahead of", "Behind" or "Level with" for the displayed difference. */
export function shadowVerdict(aheadBy: string | null): "Ahead of" | "Behind" | "Level with" | null {
  const sign = displaySign(aheadBy, 0);
  if (sign === null) return null;
  return sign > 0 ? "Ahead of" : sign < 0 ? "Behind" : "Level with";
}

/** The comparison's start date when it is later than the period start (PARTIAL coverage). */
export function comparisonFrom(coverage: BenchmarkCoverage): LocalDate | null {
  return coverage.status === "PARTIAL" && coverage.coverageStart ? coverage.coverageStart : null;
}

/**
 * The shadow portfolio (DESIGN_SPEC "The shadow portfolio"): the signed difference leads,
 * then the portfolio and its cash-flow-matched shadow on a shared zero and maximum, the IRR
 * gap, and a link to Performance with the same scope and benchmark.
 */
export function ShadowCard({ data, filters, performanceHref }: { data: OverviewData; filters: AnalyticsFilters; performanceHref: string }) {
  const h = data.headline;
  const b = h.benchmark;
  const picker = (
    <BenchmarkPicker benchmarks={filters.benchmarks} selected={data.query.benchmark?.code ?? null} defaultCode={filters.settings.defaultBenchmarkCode} />
  );
  const header = (
    <PanelHeader
      title="The shadow portfolio"
      subtitle={b ? `Your deposits and withdrawals, invested in ${benchmarkShortName(b.name)} on the same dates.` : "Your deposits and withdrawals, invested in the index on the same dates."}
    />
  );

  if (!b) {
    return (
      <Panel>
        {header}
        {picker}
        <EmptyState className="mt-4">Choose a benchmark to replay your cash flows into an index.</EmptyState>
      </Panel>
    );
  }

  const name = benchmarkShortName(b.name);
  const verdict = shadowVerdict(b.aheadBy);
  const unavailable = b.coverage.status === "UNAVAILABLE" || b.shadowValue === null;
  const from = unavailable ? null : comparisonFrom(b.coverage);
  const midHistory = from !== null || displaySign(h.opening, 2) !== 0;
  const benchmarkInfo = filters.benchmarks.find((x) => x.code === b.code);

  return (
    <Panel>
      {header}
      <div className="mb-3">{picker}</div>
      {unavailable ? (
        <EmptyState title={`No ${name} history for these dates`}>
          {b.coverage.reason === "MISSING_FX"
            ? "The exchange rate needed to price the proxy in pounds is missing for this window."
            : b.coverage.firstQuoteDate
              ? `${b.symbol} quotes start on ${formatLocalDate(b.coverage.firstQuoteDate)}. Choose a window starting on or after that date.`
              : `${b.symbol} has no usable quotes yet.`}
        </EmptyState>
      ) : (
        <>
          <div className="flex items-center gap-2">
            <p className={`text-callout max-sm:text-[26px] ${toneClass(moneyTone(b.aheadBy))}`}>{formatGbp(b.aheadBy, { signed: true })}</p>
            <InspectorButton
              label="How the shadow portfolio is built"
              title={`${name} shadow · ${b.symbol}`}
              rows={[
                { key: "start", label: "Comparison starts", value: formatLocalDate(b.coverage.coverageStart) },
                { key: "seed", label: "Opening seed", value: formatGbp(b.openingSeed, { decimals: 2 }) },
                { key: "net", label: "Net flows replayed", value: formatGbp(b.matchedNetFlows, { decimals: 2, signed: true }) },
                { key: "shadow", label: "Shadow value", value: formatGbp(b.shadowValue, { decimals: 2 }) },
                { key: "pirr", label: `Portfolio IRR${from ? ` from ${formatLocalDate(from)}` : ""} · ${returnBasis(b.matchedIrr)}`, value: formatReturn(b.matchedIrr) },
                { key: "sirr", label: `Shadow IRR · ${returnBasis(b.irr)}`, value: formatReturn(b.irr) },
                { key: "gap", label: "Portfolio minus shadow", value: formatPp(b.irrGap), strong: true }
              ]}
            >
              What if the same pounds had gone into the index on the same dates? We replay your deposits and withdrawals into{" "}
              {b.symbol}, a GBP accumulating ETF proxy{benchmarkInfo?.firstQuoteDate ? ` with quotes from ${formatLocalDate(benchmarkInfo.firstQuoteDate)}` : ""}, and
              compare the closing values.
              {from
                ? ` ${b.symbol} quotes start later than this period, so both start from your portfolio’s value on ${formatLocalDate(b.coverage.firstQuoteDate ?? from)} and the portfolio IRR here covers the same dates.`
                : midHistory
                  ? " Both start from your opening portfolio value."
                  : ""}
              {b.coverage.clampedWithdrawals > 0
                ? ` ${b.coverage.clampedWithdrawals} withdrawal${b.coverage.clampedWithdrawals === 1 ? " was" : "s were"} larger than the shadow’s value and sold it in full.`
                : ""}
            </InspectorButton>
          </div>
          <p className="text-body text-muted">
            <strong className="font-[650] text-ink">
              {verdict} {name}
            </strong>{" "}
            on the same cash flows.
          </p>
          {b.coverage.status === "PARTIAL" && b.coverage.coverageStart ? (
            <p className="mt-1 text-legend text-estimated">
              The comparison starts on {formatLocalDate(b.coverage.coverageStart)}, the first date {b.symbol} can cover.
            </p>
          ) : null}
          <PairedBars
            rows={[
              { key: "portfolio", label: "Portfolio", value: h.value, color: "type-stock" },
              { key: "shadow", label: `${b.symbol} shadow`, value: b.shadowValue, color: "comparison" }
            ]}
          />
        </>
      )}
      <div className="mt-3 flex flex-wrap items-end justify-between gap-3 border-t border-line pt-[11px]">
        <div className="text-meta">
          {from ? <p className="mb-0.5 font-[620] text-ink">Comparison from {formatLocalDate(from)}</p> : null}
          <dl className="m-0 flex flex-wrap gap-x-3 gap-y-0.5">
            {from ? (
              <div className="flex gap-1">
                <dt>Portfolio IRR</dt>
                <dd className="m-0 font-[650] text-ink">{formatReturn(b.matchedIrr)}</dd>
              </div>
            ) : null}
            <div className="flex gap-1">
              <dt>Shadow IRR</dt>
              <dd className="m-0 font-[650] text-ink">{formatReturn(unavailable ? null : b.irr)}</dd>
            </div>
            <div className="flex gap-1">
              <dt>Portfolio minus shadow</dt>
              <dd className="m-0 font-[650] text-ink">{formatPp(b.irrGap)}</dd>
            </div>
          </dl>
        </div>
        <Link href={performanceHref} className="link-action">
          Compare in Performance ↗
        </Link>
      </div>
    </Panel>
  );
}
