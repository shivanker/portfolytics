"use client";

import Link from "next/link";
import { Fragment, useMemo } from "react";
import type { HoldingPerformanceRow, PerformanceData, SectionError } from "@/lib/analytics/types";
import { Panel, PanelHeader } from "@/components/analytics/shared/Panel";
import { PRICE_SOURCE_LABELS } from "@/components/analytics/shared/EvidenceStrip";
import { EmptyState, SectionErrorState } from "@/components/analytics/shared/states";
import { SortHeader, TableScroller, useSortedRows } from "@/components/analytics/shared/table";
import { decimalKey } from "@/components/analytics/shared/sorting";
import { attributionLines, attributionResidual, rankByContribution } from "@/components/analytics/performance/logic";
import { RowDetail, RowDetailButton, useOpenRows } from "@/components/analytics/performance/RowDetail";
import { displaySign, formatDateRange, formatGbp, formatReturn, moneyTone, plural, returnReason, toneClass } from "@/lib/ui/format";

export const TOP_SOURCES = 5;

/** Holding detail by the user's instrument token (never the catalogue id). */
export function holdingHref(instrumentToken: string, linkQuery: string): string {
  return `/holdings/${encodeURIComponent(instrumentToken)}${linkQuery ? `?${linkQuery}` : ""}`;
}

function HoldingName({ row, linkQuery }: { row: HoldingPerformanceRow; linkQuery: string }) {
  return (
    <span className="inline-flex flex-wrap items-baseline gap-x-1.5">
      <Link href={holdingHref(row.instrumentToken, linkQuery)} className="row-link" title={row.symbol ? `${row.name} (${row.symbol})` : row.name}>
        {row.symbol ?? row.name}
      </Link>
      {row.symbol ? <span className="sr-only">{row.name}</span> : null}
      {!row.isOpen ? <span className="text-[11px] font-[500] text-muted">closed</span> : null}
      {row.priceSource === "UNPRICED" ? <span className="text-[11px] font-[600] text-berry">no price</span> : null}
    </span>
  );
}

function IrrCell({ row }: { row: HoldingPerformanceRow }) {
  if (row.irr.value === null) {
    const reason = returnReason(row.irr);
    return (
      <td title={reason}>
        <span aria-hidden="true">—</span>
        <span className="sr-only">No IRR: {reason}</span>
      </td>
    );
  }
  return (
    <td>
      {formatReturn(row.irr)}
      {!row.irr.annualised ? <span className="ml-1 text-[11px] text-muted">period</span> : null}
    </td>
  );
}

/** The row inspector: book-cost and sale evidence behind one holding's contribution. */
function SourceDetail({ row, id }: { row: HoldingPerformanceRow; id: string }) {
  return (
    <RowDetail
      id={id}
      colSpan={6}
      title={`${row.name}${row.symbol ? ` · ${row.symbol}` : ""}${row.isOpen ? "" : " · closed"}`}
      items={[
        { key: "dates", label: "Held in window", value: formatDateRange(row.firstDate, row.lastDate) },
        { key: "open", label: "Opening value", value: formatGbp(row.openingValue, { decimals: 2 }) },
        { key: "buy", label: "Purchases", value: formatGbp(row.purchaseOutlay, { decimals: 2 }) },
        { key: "cap", label: "Capital deployed", value: formatGbp(row.capitalDeployed, { decimals: 2 }) },
        { key: "real", label: "Realised", value: formatGbp(row.realised, { decimals: 2, signed: true }) },
        { key: "us", label: "Unrealised at start", value: formatGbp(row.unrealisedStart, { decimals: 2, signed: true }) },
        { key: "ue", label: "Unrealised at end", value: formatGbp(row.unrealised, { decimals: 2, signed: true }) },
        { key: "uc", label: "Change in unrealised", value: formatGbp(row.unrealisedChange, { decimals: 2, signed: true }) },
        { key: "inc", label: "Income", value: formatGbp(row.income, { decimals: 2 }) },
        { key: "c", label: "Contribution", value: formatGbp(row.contribution, { decimals: 2, signed: true }), strong: true }
      ]}
    >
      Priced from {PRICE_SOURCE_LABELS[row.priceSource].toLowerCase()}.{row.estimated ? " Part of the period uses estimated prices." : ""}{" "}
      {row.isOpen ? "" : "Closed positions can be large contributors even with no closing weight."}
    </RowDetail>
  );
}

function SourceCells({ row }: { row: HoldingPerformanceRow }) {
  return (
    <>
      <IrrCell row={row} />
      <td>{formatGbp(row.realised, { signed: true })}</td>
      <td>{formatGbp(row.unrealisedChange, { signed: true, approx: row.estimated })}</td>
      <td>{formatGbp(row.income)}</td>
      <td className={`font-[620] ${toneClass(moneyTone(row.contribution))}`}>{formatGbp(row.contribution, { signed: true, approx: row.estimated })}</td>
    </>
  );
}

/** The full open and closed register, sortable, ending with the cash and account remainder and the total. */
function FullRegister({ rows, attribution, attributionError, linkQuery }: { rows: HoldingPerformanceRow[]; attribution: PerformanceData["attribution"]; attributionError: SectionError | null; linkQuery: string }) {
  const accessors = useMemo(
    () => ({
      name: (r: HoldingPerformanceRow) => r.name,
      irr: (r: HoldingPerformanceRow) => r.irr.value,
      realised: (r: HoldingPerformanceRow) => decimalKey(r.realised),
      unrealisedChange: (r: HoldingPerformanceRow) => decimalKey(r.unrealisedChange),
      income: (r: HoldingPerformanceRow) => decimalKey(r.income),
      contribution: (r: HoldingPerformanceRow) => decimalKey(r.contribution)
    }),
    []
  );
  const { sorted, sortKey, direction, onSort } = useSortedRows({ rows, accessors, initialKey: null, tieBreak: (r) => `${r.name}|${r.instrumentId}`, ascendingFirst: ["name"] });
  const residual = attributionResidual(attribution);
  const details = useOpenRows();
  const lines = attributionLines(attribution);
  return (
    <TableScroller label="All positions and the cash remainder" maxHeight={520} className="mt-2">
      <table className="data-table has-sticky-head pin-first">
        <thead>
          <tr>
            <SortHeader label="Holding" columnKey="name" sortKey={sortKey} direction={direction} onSort={onSort} align="left" />
            <SortHeader label="IRR" columnKey="irr" sortKey={sortKey} direction={direction} onSort={onSort} />
            <SortHeader label="Realised" columnKey="realised" sortKey={sortKey} direction={direction} onSort={onSort} />
            <SortHeader label="Unrealised Δ" columnKey="unrealisedChange" sortKey={sortKey} direction={direction} onSort={onSort} />
            <SortHeader label="Income" columnKey="income" sortKey={sortKey} direction={direction} onSort={onSort} />
            <SortHeader label="Contribution" columnKey="contribution" sortKey={sortKey} direction={direction} onSort={onSort} />
          </tr>
        </thead>
        <tbody>
          {sorted.map((row) => {
            const key = `${row.instrumentId}|${row.accountIds.join(",")}`;
            const detailId = `perf-source-${key.replace(/[^A-Za-z0-9_-]/g, "_")}`;
            return (
              <Fragment key={key}>
                <tr>
                  <th scope="row">
                    <span className="inline-flex items-center gap-1.5">
                      <HoldingName row={row} linkQuery={linkQuery} />
                      <RowDetailButton label={`How ${row.name}'s contribution is made up`} open={details.isOpen(key)} onToggle={() => details.toggle(key)} controls={detailId} />
                    </span>
                    <small>{formatDateRange(row.firstDate, row.lastDate)}</small>
                  </th>
                  <SourceCells row={row} />
                </tr>
                {details.isOpen(key) ? <SourceDetail row={row} id={detailId} /> : null}
              </Fragment>
            );
          })}
        </tbody>
        <tfoot>
          {attributionError ? (
            <tr>
              <td colSpan={6} className="!text-left text-muted">
                Couldn’t load the cash and account remainder. {attributionError.message}
              </td>
            </tr>
          ) : (
            <>
              {lines.map((line) => (
                <tr key={line.key} className={line.key === "holdings" ? "border-t-2 border-line" : undefined}>
                  <th scope="row" colSpan={5} className="font-[560]">
                    {line.label}
                    <small>{line.note}</small>
                  </th>
                  <td className={toneClass(moneyTone(line.value))}>{formatGbp(line.value, { signed: true })}</td>
                </tr>
              ))}
              {displaySign(residual, 2) !== 0 ? (
                <tr>
                  <th scope="row" colSpan={5} className="font-[560] text-berry">
                    Unexplained difference
                    <small>The components above do not add up to the period gain by this amount.</small>
                  </th>
                  <td className="text-berry">{formatGbp(residual, { signed: true, decimals: 2 })}</td>
                </tr>
              ) : null}
              <tr className="bg-table-head">
                <th scope="row" colSpan={5} className="font-[650]">
                  Period gain
                  <small>Holdings plus cash interest and FX, less account fees, plus other cash effects</small>
                </th>
                <td className={`font-[650] ${toneClass(moneyTone(attribution.total))}`}>{formatGbp(attribution.total, { signed: true })}</td>
              </tr>
            </>
          )}
        </tfoot>
      </table>
    </TableScroller>
  );
}

/**
 * Where returns came from (DESIGN_SPEC): the five largest absolute contributions in pounds,
 * open and closed, then the full register in a disclosure ending with the cash and account
 * remainder and the total that ties to the period gain.
 */
export function ReturnSources({
  holdings,
  attribution,
  linkQuery,
  error,
  attributionError,
  id
}: {
  holdings: PerformanceData["holdings"];
  attribution: PerformanceData["attribution"];
  linkQuery: string;
  error: SectionError | null;
  attributionError: SectionError | null;
  id?: string;
}) {
  const ranked = useMemo(() => rankByContribution(holdings), [holdings]);
  const top = ranked.slice(0, TOP_SOURCES);
  const anyPeriod = holdings.some((h) => h.irr.value !== null && !h.irr.annualised);
  return (
    <Panel id={id} aria-labelledby="perf-sources-title">
      <PanelHeader title="Where returns came from" titleId="perf-sources-title" subtitle="Largest absolute contributions in pounds. Includes open and closed positions." />
      {error ? (
        <SectionErrorState name="sources of return" error={error} />
      ) : holdings.length === 0 ? (
        <EmptyState>No positions were held in this window.</EmptyState>
      ) : (
        <>
          {/* The preview leads with its ranking measure: Holding, IRR, Contribution, then its parts (UX review item 9). */}
          <TableScroller label="Largest contributions" overflowCue>
            <table className="data-table pin-first">
              <thead>
                <tr>
                  <th scope="col">Holding</th>
                  <th scope="col">IRR</th>
                  <th scope="col">Contribution</th>
                  <th scope="col">Realised</th>
                  <th scope="col">Unrealised Δ</th>
                  <th scope="col">Income</th>
                </tr>
              </thead>
              <tbody>
                {top.map((row) => (
                  <tr key={`${row.instrumentId}|${row.accountIds.join(",")}`}>
                    <th scope="row">
                      <HoldingName row={row} linkQuery={linkQuery} />
                    </th>
                    <IrrCell row={row} />
                    <td className={`font-[620] ${toneClass(moneyTone(row.contribution))}`}>{formatGbp(row.contribution, { signed: true, approx: row.estimated })}</td>
                    <td>{formatGbp(row.realised, { signed: true })}</td>
                    <td>{formatGbp(row.unrealisedChange, { signed: true, approx: row.estimated })}</td>
                    <td>{formatGbp(row.income)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroller>
          {anyPeriod ? <p className="text-meta mt-1.5">IRRs are annualised unless marked “period” (held under a year in this window).</p> : null}
          <details className="disclosure mt-2.5">
            <summary>All {plural(holdings.length, "position")}</summary>
            <FullRegister rows={ranked} attribution={attribution} attributionError={attributionError} linkQuery={linkQuery} />
          </details>
        </>
      )}
    </Panel>
  );
}
