"use client";

import Link from "next/link";
import { Fragment, useId, useMemo, type ReactNode } from "react";
import type { HoldingRow, HoldingsData, LocalDate } from "@/lib/analytics/types";
import { PanelHeader } from "@/components/analytics/shared/Panel";
import { SegmentedControl } from "@/components/analytics/shared/SegmentedControl";
import { Sparkline } from "@/components/analytics/shared/Sparkline";
import { SortHeader, TableScroller } from "@/components/analytics/shared/table";
import { EmptyState, SectionErrorState } from "@/components/analytics/shared/states";
import { PRICE_SOURCE_LABELS, livePriceTitle } from "@/components/analytics/holdings/labels";
import { quoteShortText } from "@/components/analytics/shared/live";
import {
  cleanSearch,
  columnsFor,
  effectiveSort,
  filterRows,
  groupRows,
  holdingDetailHref,
  identityLine,
  isEstimatedPrice,
  isUnpriced,
  nextSort,
  shortReturnReason,
  sortHoldingRows,
  tabCounts,
  type ColumnKey,
  type ColumnSet,
  type GroupBy,
  type SortKey,
  type StatusTab
} from "@/components/analytics/holdings/register";
import { useRegisterState } from "@/components/analytics/holdings/useRegisterState";
import {
  formatCount,
  formatGbp,
  formatLocalDate,
  formatPrice,
  formatQuantity,
  formatRate,
  formatReturn,
  formatWeight,
  moneyTone,
  plural,
  rateTone,
  returnBasis,
  returnReason,
  toneClass
} from "@/lib/ui/format";
import type { SectionError } from "@/lib/analytics/types";

const GROUP_LABELS: Record<GroupBy, string> = { none: "Ungrouped", account: "By account", type: "By type" };
const COLUMN_LABELS: Record<ColumnSet, string> = { returns: "Return columns", valuation: "Valuation columns" };
const STATUS_WORD: Record<StatusTab, string> = { open: "Open", closed: "Closed", all: "All" };

// ---------------------------------------------------------------------------
// Cells
// ---------------------------------------------------------------------------

function Muted({ children, title }: { children: ReactNode; title?: string }) {
  return (
    <span className="text-muted" title={title}>
      {children}
    </span>
  );
}

/** Holding IRR with its basis; an undefined rate shows a dash and its reason. */
export function IrrCell({ row }: { row: Pick<HoldingRow, "irr"> }) {
  const irr = row.irr;
  if (irr.value === null) {
    const reason = returnReason(irr);
    return (
      <>
        <Muted title={reason}>—</Muted>
        <small title={reason}>{shortReturnReason(irr)}</small>
        <span className="sr-only">{reason}</span>
      </>
    );
  }
  return (
    <>
      <strong className={`font-[620] ${toneClass(rateTone(irr.value))}`} title={irr.estimated ? "Uses estimated prices" : undefined}>
        {formatReturn(irr)}
      </strong>
      <small>{returnBasis(irr)}</small>
    </>
  );
}

function ValueCell({ row, withNote }: { row: HoldingRow; withNote: boolean }) {
  if (isUnpriced(row)) {
    return (
      <>
        <Muted title="No usable price: value unknown">—</Muted>
        <small>No price</small>
      </>
    );
  }
  const estimated = row.isOpen && isEstimatedPrice(row);
  return (
    <>
      <span title={estimated ? `${PRICE_SOURCE_LABELS[row.priceSource]}${row.priceDate ? ` · ${formatLocalDate(row.priceDate)}` : ""}` : undefined}>
        {formatGbp(row.value, { approx: estimated })}
      </span>
      {estimated && withNote ? <small className="!text-estimated">Estimated</small> : null}
    </>
  );
}

function PriceCell({ row }: { row: HoldingRow }) {
  if (isUnpriced(row) || row.price === null) {
    return (
      <>
        <Muted>—</Muted>
        <small>No usable price</small>
      </>
    );
  }
  const estimated = isEstimatedPrice(row);
  // A live quote (WP31): "Live · 15:42", or "Latest · 16:35" once its session is over; the title
  // names the quote and any live exchange rate its value was converted at.
  const live = row.isOpen ? row.liveQuote : null;
  const title = row.isOpen ? livePriceTitle(row) : null;
  return (
    <>
      <span title={title ?? undefined}>
        {estimated ? "≈" : ""}
        {formatPrice(row.price, row.priceCurrency)}
      </span>
      {!row.isOpen ? (
        <small>Last trade</small>
      ) : estimated ? (
        <small className="!text-estimated">{PRICE_SOURCE_LABELS[row.priceSource]}</small>
      ) : live ? (
        <small title={title ?? undefined}>{quoteShortText(live)}</small>
      ) : null}
    </>
  );
}

function signedMoney(value: string | null, unknownTitle: string) {
  if (value === null) return <Muted title={unknownTitle}>—</Muted>;
  return <span className={toneClass(moneyTone(value))}>{formatGbp(value, { signed: true })}</span>;
}

/** One cell's content for a column. Closed rows: 0 quantity, value and weight; dashes for inapplicable averages and percentages. */
export function cellContent(row: HoldingRow, key: ColumnKey): ReactNode {
  switch (key) {
    case "account":
      return row.accountName;
    case "irr":
      return <IrrCell row={row} />;
    case "value":
      return <ValueCell row={row} withNote />;
    case "weight":
      return isUnpriced(row) || row.weight === null ? <Muted title="Unknown without a price">—</Muted> : formatWeight(row.weight, 1);
    case "unrealised":
      return isUnpriced(row) ? <Muted title="Unknown without a price">—</Muted> : signedMoney(row.unrealised, "");
    case "unrealisedPct":
      return row.unrealisedPct === null ? (
        <Muted title={row.isOpen ? "No book cost to compare with" : "Not applicable to a closed position"}>—</Muted>
      ) : (
        <span className={toneClass(rateTone(row.unrealisedPct, 1))}>{formatRate(row.unrealisedPct, { decimals: 1 })}</span>
      );
    case "periodReturn":
      return signedMoney(row.periodTotalReturn, "No exposure in the selected period");
    case "sparkline":
      return <Sparkline data={row.sparkline} />;
    case "quantity":
      return formatQuantity(row.quantity);
    case "price":
      return <PriceCell row={row} />;
    case "priceDate":
      return row.priceDate ? formatLocalDate(row.priceDate) : <Muted>—</Muted>;
    case "averageCost":
      return row.averageCost === null ? <Muted title="Not applicable to a closed position">—</Muted> : formatGbp(row.averageCost, { decimals: 2 });
    case "name":
      return row.name;
  }
}

// ---------------------------------------------------------------------------
// Table
// ---------------------------------------------------------------------------

/**
 * The positions register (DESIGN_SPEC "Positions"): one row per account × instrument; Open,
 * Closed and All tabs with whole-scope counts; search by name or symbol; grouping by
 * account or instrument type; return and valuation column sets sharing the identity
 * columns; every numeric column sortable on its underlying number with unknowns last.
 * Sort, grouping, column set and tab live in page-local URL parameters; the search text lives in
 * component state and session storage only, never in a URL.
 */
export function PositionsTable({
  rows,
  status,
  summary,
  asOf,
  linkQuery,
  error
}: {
  rows: readonly HoldingRow[];
  status: HoldingsData["status"];
  summary: Pick<HoldingsData["summary"], "openCount" | "closedCount">;
  asOf: LocalDate;
  /** Global parameters for row links. */
  linkQuery: string;
  error?: SectionError | null;
}) {
  const { state, update, setStatus } = useRegisterState();
  // The search text is the register state's (component state and session storage, never a URL).
  const search = state.search;
  const titleId = useId();
  const statusId = useId();
  const counts = tabCounts(summary);
  const tab: StatusTab = status === "CLOSED" ? "closed" : status === "ALL" ? "all" : "open";
  const columns = columnsFor(state.columns);
  const sort = effectiveSort(state);

  const filtered = useMemo(() => filterRows(rows, search), [rows, search]);
  const groups = useMemo(() => groupRows(sortHoldingRows(filtered, sort.key, sort.direction), state.group), [filtered, sort.key, sort.direction, state.group]);

  function onSort(key: string) {
    update(nextSort({ sort: sort.key, direction: sort.direction }, key as SortKey));
  }

  const statusOptions = (["open", "closed", "all"] as const).map((value) => ({ value, label: `${STATUS_WORD[value]} ${formatCount(counts[value])}` }));
  const searching = search.trim() !== "";
  const countText = searching ? `${formatCount(filtered.length)} of ${plural(rows.length, "position")}` : plural(rows.length, "position");

  return (
    <section className="panel-flush my-4 max-sm:my-3" aria-labelledby={titleId}>
      <div className="px-5 pb-4 pt-4 max-sm:px-[13px] max-sm:pb-[13px] max-sm:pt-[13px]">
        <PanelHeader titleId={titleId} title="Positions" subtitle={`At ${formatLocalDate(asOf)}. Return columns use the selected period.`} className="!mb-0" />
      </div>
      <div className="flex flex-wrap items-center gap-2 px-5 pb-4 pt-[18px] max-sm:px-[13px] max-sm:py-[13px]">
        <SegmentedControl
          label="Position status at the period end"
          options={statusOptions}
          value={tab}
          onChange={(value) => setStatus(value, `${STATUS_WORD[value]} positions`)}
          className="mr-auto max-sm:mr-0"
        />
        <input
          type="search"
          className="field w-[190px] max-sm:w-full"
          aria-label="Find a holding by name or symbol"
          placeholder="Find a holding…"
          value={search}
          maxLength={80}
          onChange={(event) => {
            update({ search: cleanSearch(event.target.value) });
          }}
        />
        <select className="select max-sm:min-w-0 max-sm:flex-1" aria-label="Group positions" value={state.group} onChange={(event) => update({ group: event.target.value as GroupBy })}>
          {(Object.keys(GROUP_LABELS) as GroupBy[]).map((value) => (
            <option key={value} value={value}>
              {GROUP_LABELS[value]}
            </option>
          ))}
        </select>
        <select
          className="select max-sm:min-w-0 max-sm:flex-1"
          aria-label="Table columns"
          value={state.columns}
          onChange={(event) => update({ columns: event.target.value as ColumnSet })}
        >
          {(Object.keys(COLUMN_LABELS) as ColumnSet[]).map((value) => (
            <option key={value} value={value}>
              {COLUMN_LABELS[value]}
            </option>
          ))}
        </select>
      </div>
      <p id={statusId} role="status" aria-live="polite" className="sr-only">
        {searching ? `Showing ${countText}` : ""}
      </p>
      {error ? (
        <div className="px-5 pb-5 max-sm:px-[13px]">
          <SectionErrorState name="positions" error={error} />
        </div>
      ) : filtered.length === 0 ? (
        <div className="px-5 pb-5 max-sm:px-[13px]">
          {rows.length === 0 ? (
            <EmptyState>
              {tab === "closed"
                ? "No positions were closed by the end of this period."
                : tab === "open"
                  ? `No open positions at ${formatLocalDate(asOf)}.`
                  : "No positions in the selected accounts by the end of this period."}
            </EmptyState>
          ) : (
            <EmptyState
              actions={
                <button
                  type="button"
                  className="btn"
                  onClick={() => update({ search: "" })}
                >
                  Clear search
                </button>
              }
            >
              No holdings match “{search.trim()}”.
            </EmptyState>
          )}
        </div>
      ) : (
        <TableScroller label="Positions table" className="max-sm:max-h-[72vh]" overflowCue>
          <table className="data-table is-flush pin-first has-sticky-head phone-register" aria-describedby={statusId}>
            <caption className="sr-only">
              {`${STATUS_WORD[tab]} positions, ${countText}, sorted by ${columns.find((c) => c.key === sort.key)?.label ?? "value"} ${sort.direction === "asc" ? "ascending" : "descending"}`}
            </caption>
            <thead>
              <tr>
                {columns.map((column) =>
                  column.sortable ? (
                    <SortHeader
                      key={column.key}
                      label={column.label}
                      columnKey={column.key}
                      sortKey={sort.key}
                      direction={sort.direction}
                      onSort={onSort}
                      align={column.align}
                      title={column.title}
                    />
                  ) : (
                    <th key={column.key} scope="col" title={column.title}>
                      {column.label}
                    </th>
                  )
                )}
              </tr>
            </thead>
            <tbody>
              {groups.map((group) => (
                <Fragment key={group.key}>
                  {state.group !== "none" ? (
                    <tr>
                      <th scope="colgroup" colSpan={columns.length} className="!bg-wash !text-left text-[12px] !font-[650] text-pine">
                        {group.label} <span className="font-[450] text-muted">· {plural(group.rows.length, "position")}</span>
                      </th>
                    </tr>
                  ) : null}
                  {group.rows.map((row) => (
                    <tr key={row.key} className="is-hoverable">
                      <th scope="row">
                        {/* Long fund names wrap to two lines, then end in an ellipsis; the full
                            name stays in the title (pointer) and the accessible name. */}
                        <Link
                          className="row-link line-clamp-2 min-w-[180px] max-w-[280px] whitespace-normal font-[650] max-xl:max-w-[220px] max-sm:line-clamp-3 max-sm:min-w-0 max-sm:max-w-none max-sm:break-words"
                          href={holdingDetailHref(row, linkQuery)}
                          aria-label={`${row.name}, ${row.accountName}`}
                          title={row.name}
                        >
                          {row.name}
                        </Link>
                        <small>{identityLine(row)}</small>
                      </th>
                      {columns.slice(1).map((column) => (
                        <td key={column.key} className={column.align === "left" ? "is-left" : undefined}>
                          {cellContent(row, column.key)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </Fragment>
              ))}
            </tbody>
          </table>
        </TableScroller>
      )}
      <p className="px-5 py-2.5 text-legend text-muted max-sm:px-[13px]">
        {countText} · Prices in quotation currency{state.columns === "valuation" ? ", sorted by their GBP equivalent" : ""}. Values, costs and returns in GBP.
      </p>
    </section>
  );
}
