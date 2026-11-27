import type { ReactNode } from "react";

export type FigureColumn = { key: string; label: ReactNode; align?: "left" | "right" };
export type FigureRow = { key: string; header: ReactNode; cells: ReactNode[] };

/** Tabular equivalent of a figure: first column is the row header (a date or item). */
export type FigureTableData = {
  /** Names the scroll region for screen readers, e.g. "Portfolio growth by date". */
  caption: string;
  /** Header of the first (row-header) column. */
  rowHeader: ReactNode;
  columns: FigureColumn[];
  rows: FigureRow[];
};

/** A native, locally scrolling data table with row headers. */
export function FigureTable({ data, maxHeight = 230, className = "" }: { data: FigureTableData; maxHeight?: number; className?: string }) {
  return (
    <div
      className={`scroll-region rounded-md bg-panel text-ink ${className}`}
      style={{ maxHeight }}
      role="region"
      tabIndex={0}
      aria-label={data.caption}
    >
      <table className="data-table has-sticky-head">
        <thead>
          <tr>
            <th scope="col">{data.rowHeader}</th>
            {data.columns.map((column) => (
              <th key={column.key} scope="col" className={column.align === "left" ? "is-left" : undefined}>
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.rows.map((row) => (
            <tr key={row.key}>
              <th scope="row">{row.header}</th>
              {row.cells.map((cell, index) => (
                <td key={data.columns[index]?.key ?? index} className={data.columns[index]?.align === "left" ? "is-left" : undefined}>
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * "View figures": the keyboard and screen-reader alternative every chart provides
 * (DESIGN_SPEC "Interaction"). A native disclosure holding the figure's data table.
 */
export function ViewFigures({
  data,
  more = [],
  label = "View figures",
  className = ""
}: {
  data: FigureTableData;
  /** Further tables in the same disclosure, each headed by its caption (e.g. Overview's "Cash flows"). Optional. */
  more?: readonly FigureTableData[];
  label?: string;
  className?: string;
}) {
  const extra = more.filter((t) => t.rows.length > 0);
  if (data.rows.length === 0 && extra.length === 0) return null;
  return (
    <details className={`disclosure mt-2 ${className}`}>
      <summary>{label}</summary>
      {data.rows.length ? <FigureTable data={data} className="my-1.5" /> : null}
      {extra.map((table) => (
        <div key={table.caption}>
          <h3 className="mt-2 text-legend font-[650]">{table.caption}</h3>
          <FigureTable data={table} className="my-1.5" />
        </div>
      ))}
    </details>
  );
}
