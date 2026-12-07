"use client";

import { Fragment, useEffect, useId, type ReactNode } from "react";
import type { LiveMark, LocalDate, PeriodRow, ReturnFigure, SectionError } from "@/lib/analytics/types";
import { LiveTag } from "@/components/analytics/shared/LiveTag";
import { Panel, PanelHeader } from "@/components/analytics/shared/Panel";
import { EmptyState, SectionErrorState } from "@/components/analytics/shared/states";
import { ExpandButton, TableScroller } from "@/components/analytics/shared/table";
import { usePerformanceSelection } from "@/components/analytics/performance/selection";
import { RowDetail, RowDetailButton, useOpenRows } from "@/components/analytics/performance/RowDetail";
import { monthKeyOf, periodRowId, targetRowKey, yearKeyOf } from "@/components/analytics/performance/logic";
import { displaySign, formatDateRange, formatGbp, formatReturn, moneyTone, returnBasis, returnReason, toneClass } from "@/lib/ui/format";

/** A deduction shown with its minus sign: "−£4,800", or "£0" when nothing was taken. */
export function deduction(magnitude: string, decimals = 0): string {
  return displaySign(magnitude, decimals) === 0 ? formatGbp("0", { decimals }) : formatGbp(`-${magnitude.replace(/^-/, "")}`, { decimals });
}

function ReturnCell({ figure }: { figure: ReturnFigure }) {
  if (figure.value === null) {
    const reason = returnReason(figure);
    return (
      <td title={reason}>
        <span aria-hidden="true">—</span>
        <span className="sr-only">No return: {reason}</span>
      </td>
    );
  }
  return <td>{formatReturn(figure)}</td>;
}

/** The expanded row inspector: full-precision figures for one period. */
function PeriodDetail({ row, id }: { row: PeriodRow; id: string }) {
  return (
    <RowDetail
      id={id}
      colSpan={11}
      title={`${row.label} · ${formatDateRange(row.start, row.end)}`}
      items={[
        { key: "o", label: "Opening value", value: formatGbp(row.opening, { decimals: 2 }) },
        { key: "d", label: "Deposits", value: formatGbp(row.deposits, { decimals: 2 }) },
        { key: "w", label: "Withdrawals", value: deduction(row.withdrawals, 2) },
        { key: "g", label: "Gain", value: formatGbp(row.gain, { decimals: 2, signed: true }) },
        { key: "i", label: "Income", value: formatGbp(row.income, { decimals: 2 }) },
        { key: "f", label: "Fees", value: deduction(row.fees, 2) },
        { key: "c", label: "Closing value", value: formatGbp(row.closing, { decimals: 2 }), strong: true },
        { key: "n", label: "Cash-flow entries", value: String(row.flowCount) },
        { key: "irr", label: `IRR · ${returnBasis(row.irr)}`, value: formatReturn(row.irr) },
        { key: "twr", label: `TWR · ${returnBasis(row.twr)}`, value: formatReturn(row.twr) }
      ]}
    >
      {row.partial ? "Partial period: the dates available in the window. " : ""}
      {row.estimated ? "Some valuations in this period use estimated prices. " : ""}
      {row.children ? "Cash amounts are the sum of the months; the year’s IRR and TWR are measured over the whole year, not averaged." : ""}
    </RowDetail>
  );
}

/** A year's label with the calendar chart's partial marker: "2020*" (UX review item 8). */
function PeriodLabel({ row }: { row: PeriodRow }) {
  return (
    <>
      {row.label}
      {row.partial ? (
        <>
          <span aria-hidden="true">*</span>
          <span className="sr-only">, partial year</span>
        </>
      ) : null}
    </>
  );
}

/** Live prices behind the period table's rows that end today (WP31): `date` is the valuation date. */
export type PeriodLive = { live: LiveMark; date: LocalDate };

/** "Live" after the label of a row that ends on the valuation date and includes live prices. */
function RowLiveTag({ row, live }: { row: PeriodRow; live: PeriodLive | null }) {
  if (!live || row.end !== live.date) return null;
  return <LiveTag live={live.live} className="ml-1.5" />;
}

function Cells({ row }: { row: PeriodRow }) {
  return (
    <>
      <ReturnCell figure={row.irr} />
      <ReturnCell figure={row.twr} />
      <td>{formatGbp(row.opening)}</td>
      <td>{formatGbp(row.deposits)}</td>
      <td>{deduction(row.withdrawals)}</td>
      <td className={toneClass(moneyTone(row.gain))}>{formatGbp(row.gain, { signed: true, approx: row.estimated })}</td>
      <td>{formatGbp(row.income)}</td>
      <td>{deduction(row.fees)}</td>
      <td>{formatGbp(row.closing, { approx: row.estimated })}</td>
    </>
  );
}

const HEADERS = ["IRR", "TWR", "Opening", "Deposits", "Withdrawals", "Gain", "Income", "Fees", "Closing"];

/**
 * Period detail (DESIGN_SPEC "Period detail"): years, most recent first, each expandable to
 * its months (most recent first). Withdrawals and fees carry minus signs; undefined returns
 * show a dash with the reason. Selecting a year bar or heatmap cell expands the year and
 * focuses the matching row. The table scrolls inside its own region with the period column
 * pinned on phones.
 */
export function PeriodTable({ rows, error, id, live = null }: { rows: readonly PeriodRow[]; error: SectionError | null; id?: string; live?: PeriodLive | null }) {
  const { expanded, toggle, pending, clearPending, selected } = usePerformanceSelection();
  const details = useOpenRows();
  const prefix = useId().replace(/:/g, "");
  const selectedKey = selected ? targetRowKey(selected, rows as PeriodRow[]) : null;

  useEffect(() => {
    if (!pending) return;
    const key = targetRowKey(pending, rows as PeriodRow[]);
    if (key === null) {
      clearPending(pending.seq);
      return;
    }
    const element = document.getElementById(periodRowId(prefix, key));
    if (!element) return; // the year's months render on the next commit
    element.focus({ preventScroll: true });
    element.scrollIntoView?.({ block: "center", behavior: "smooth" });
    clearPending(pending.seq);
  }, [pending, rows, prefix, clearPending, expanded]);

  const header = (
    <PanelHeader
      title="Period detail"
      subtitle={`Expand a year for monthly figures. Returns under a year are period returns.${rows.some((r) => r.partial) ? " * Partial year: the dates available." : ""}`}
    />
  );
  let body: ReactNode;
  if (error)
    body = (
      <div className="px-5 pb-5 max-sm:px-3 max-sm:pb-3">
        <SectionErrorState name="period detail" error={error} />
      </div>
    );
  else if (rows.length === 0)
    body = (
      <div className="px-5 pb-5 max-sm:px-3 max-sm:pb-3">
        <EmptyState>No calendar periods in this window yet.</EmptyState>
      </div>
    );
  else {
    body = (
      <TableScroller label="Period detail" maxHeight={600}>
        <table className="data-table is-flush has-sticky-head pin-first">
          <thead>
            <tr>
              <th scope="col">Period</th>
              <th scope="col" className="!px-0 text-center">
                <span className="sr-only">Exact figures</span>
              </th>
              {HEADERS.map((h) => (
                <th key={h} scope="col">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const year = yearKeyOf(row);
              const open = expanded.includes(year);
              return (
                <Fragment key={year}>
                  <tr className={selectedKey === year ? "bg-wash" : undefined}>
                    <th scope="row" id={periodRowId(prefix, year)} tabIndex={-1} className="focus-visible:outline-offset-[-2px]">
                      {row.children?.length ? (
                        <ExpandButton expanded={open} onToggle={() => toggle(year)}>
                          <span className="whitespace-nowrap">
                            <PeriodLabel row={row} />
                          </span>
                          <span className="sr-only">{open ? ", months shown" : ", show months"}</span>
                        </ExpandButton>
                      ) : (
                        <span className="whitespace-nowrap font-[650]">
                          <PeriodLabel row={row} />
                        </span>
                      )}
                      <RowLiveTag row={row} live={live} />
                    </th>
                    {/* Exact figures get a 44px cell of their own, apart from the year expander. */}
                    <td className="!px-0 !py-0 text-center">
                      <RowDetailButton
                        cell
                        label={`Exact figures for ${row.label}`}
                        open={details.isOpen(year)}
                        onToggle={() => details.toggle(year)}
                        controls={`${prefix}-detail-${year}`}
                      />
                    </td>
                    <Cells row={row} />
                  </tr>
                  {details.isOpen(year) ? <PeriodDetail row={row} id={`${prefix}-detail-${year}`} /> : null}
                  {open
                    ? (row.children ?? []).map((m) => {
                        const key = monthKeyOf(m);
                        return (
                          <Fragment key={key}>
                            <tr className={selectedKey === key ? "bg-wash" : "bg-paper/40"}>
                              <th scope="row" id={periodRowId(prefix, key)} tabIndex={-1} className="!pl-[42px] font-[500] focus-visible:outline-offset-[-2px] max-sm:!pl-6">
                                <span className="inline-flex items-center gap-1.5">
                                  {m.label}
                                  {m.partial ? <span className="text-[11px] font-[500] text-muted">partial</span> : null}
                                  <RowLiveTag row={m} live={live} />
                                </span>
                              </th>
                              <td className="!px-0 !py-0 text-center">
                                <RowDetailButton
                                  cell
                                  label={`Exact figures for ${m.label}`}
                                  open={details.isOpen(key)}
                                  onToggle={() => details.toggle(key)}
                                  controls={`${prefix}-detail-${key}`}
                                />
                              </td>
                              <Cells row={m} />
                            </tr>
                            {details.isOpen(key) ? <PeriodDetail row={m} id={`${prefix}-detail-${key}`} /> : null}
                          </Fragment>
                        );
                      })
                    : null}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </TableScroller>
    );
  }
  return (
    <Panel variant="flush" id={id}>
      <div className="px-5 pt-4 max-sm:px-3 max-sm:pt-3">{header}</div>
      {body}
    </Panel>
  );
}
