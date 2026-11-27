"use client";

import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { PerformanceData, SectionError } from "@/lib/analytics/types";
import { Panel, PanelHeader } from "@/components/analytics/shared/Panel";
import { SegmentedControl, useLocalParam } from "@/components/analytics/shared/SegmentedControl";
import { EmptyState, SectionErrorState } from "@/components/analytics/shared/states";
import { TableScroller } from "@/components/analytics/shared/table";
import { usePerformanceSelection } from "@/components/analytics/performance/selection";
import { buildHeatmap, HEAT_LEGEND, HEAT_MODES, heatCellLabel, moveInGrid, type HeatCell, type HeatMode } from "@/components/analytics/performance/logic";
import { formatDateRange, formatGbp, formatRate, MONTH_LONG, MONTH_SHORT } from "@/lib/ui/format";

const MODE_OPTIONS = [
  { value: "irr", label: "IRR" },
  { value: "twr", label: "TWR" }
] as const;

/** Partial months get a dashed inner outline (and the words in labels and the readout). */
const PARTIAL_OUTLINE = { outline: "1.5px dashed color-mix(in srgb, var(--ink) 50%, transparent)", outlineOffset: "-3px" } as const;

/** The cell inspector line: dates, both returns, opening, closing, flows and coverage. */
function CellDetail({ cell }: { cell: HeatCell | null }) {
  if (!cell || !cell.row) {
    return <p className="text-meta">Point at or focus a month for its dates and both returns. Select it to open the month in the period detail.</p>;
  }
  const m = cell.row;
  return (
    <p className="text-meta">
      <b className="font-[650] text-ink">
        {MONTH_LONG[m.month - 1]} {m.year}
      </b>{" "}
      · {formatDateRange(m.start, m.end)} · IRR <b className="font-[620] text-ink">{formatRate(m.mwr)}</b> · TWR{" "}
      <b className="font-[620] text-ink">{formatRate(m.twr)}</b> · Opening {formatGbp(m.opening, { decimals: 2 })} · Closing{" "}
      {formatGbp(m.closing, { decimals: 2 })} · Net flows {formatGbp(m.netFlows, { decimals: 2, signed: true })}
      {m.partial ? " · Partial month" : ""}
      {m.estimated ? " · Includes estimated prices" : ""}
      {m.mwr === null || m.twr === null ? " · A return could not be established for this month" : ""}
    </p>
  );
}

/**
 * Monthly returns (DESIGN_SPEC "Monthly returns"): a calendar heatmap as a native table,
 * rows years and columns months. IRR by default, TWR as the alternative. Each included cell is
 * a labelled button with the signed percentage (no % suffix) on fixed diverging thresholds;
 * months outside the window are neutral with a dash; partial months are outlined and labelled.
 * One tab stop: arrow keys move between months. Selecting a cell expands its year in the
 * period table and focuses the month.
 */
export function MonthlyHeatmap({ monthly, error }: { monthly: PerformanceData["monthly"]; error: SectionError | null }) {
  const [mode, setMode] = useLocalParam<HeatMode>("heat", "irr", HEAT_MODES);
  const { select } = usePerformanceSelection();
  const grid = useMemo(() => buildHeatmap(monthly, mode), [monthly, mode]);
  const lastKey = useMemo(() => [...grid.rows.flatMap((r) => r.cells)].reverse().find((c) => c.inWindow)?.key ?? null, [grid]);
  const [roving, setRoving] = useState<string | null>(null);
  const [inspected, setInspected] = useState<string | null>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const tabKey = roving && grid.rows.some((r) => r.cells.some((c) => c.key === roving && c.inWindow)) ? roving : lastKey;
  const cellsByKey = useMemo(() => new Map(grid.rows.flatMap((r) => r.cells.map((c) => [c.key, c] as const))), [grid]);
  const hasPartial = monthly.some((m) => m.partial);
  const hasEstimated = monthly.some((m) => m.estimated);
  const basisWord = mode === "irr" ? "Money-weighted" : "Time-weighted";

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, key: string) {
    const next = moveInGrid(grid, key, event.key);
    if (next === null) return;
    event.preventDefault();
    setRoving(next);
    setInspected(next);
    buttons.current.get(next)?.focus();
  }

  return (
    <Panel aria-labelledby="perf-heatmap-title">
      <PanelHeader
        title="Monthly returns"
        titleId="perf-heatmap-title"
        subtitle={`${basisWord} return by month, in per cent. Signs show direction.`}
        actions={error || monthly.length === 0 ? undefined : <SegmentedControl label="Monthly return basis" options={MODE_OPTIONS} value={mode} onChange={setMode} />}
      />
      {error ? (
        <SectionErrorState name="monthly returns" error={error} />
      ) : monthly.length === 0 ? (
        <EmptyState>No complete or partial months in this window yet.</EmptyState>
      ) : (
        <div role="group" aria-label="Which months were profitable or difficult?">
          <TableScroller label={`Monthly ${mode === "irr" ? "IRR" : "TWR"} returns, in per cent`}>
            <table className="w-full min-w-[530px] table-fixed border-separate [border-spacing:3px] text-center text-[11px]">
              <caption className="sr-only">
                {basisWord} return by month in per cent. Rows are years, columns are months. Partial months are marked.
              </caption>
              <thead>
                <tr>
                  <th scope="col" className="sticky left-0 z-[1] h-[27px] bg-panel font-[630] text-muted">
                    Year
                  </th>
                  {MONTH_SHORT.map((m, i) => (
                    <th key={m} scope="col" className="h-[27px] font-[630] text-muted">
                      <abbr title={MONTH_LONG[i]} className="no-underline">
                        {m === "Sept" ? "Sep" : m}
                      </abbr>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {grid.rows.map((row) => (
                  <tr key={row.year}>
                    <th scope="row" className="sticky left-0 z-[1] h-[27px] bg-panel font-[650] text-ink [@media(pointer:coarse)]:h-[44px]">
                      {row.year}
                    </th>
                    {row.cells.map((cell) => (
                      <td
                        key={cell.key}
                        className={`relative h-[27px] rounded-[3px] p-0 font-[600] [@media(pointer:coarse)]:h-[44px] ${cell.darkFill ? "text-white" : cell.token === "unavailable" ? "text-muted" : "text-ink"}`}
                        style={{ background: `var(--${cell.token})`, ...(cell.partial ? PARTIAL_OUTLINE : {}) }}
                      >
                        {cell.inWindow ? (
                          <button
                            type="button"
                            ref={(el) => {
                              if (el) buttons.current.set(cell.key, el);
                              else buttons.current.delete(cell.key);
                            }}
                            tabIndex={cell.key === tabKey ? 0 : -1}
                            aria-label={heatCellLabel(cell, mode)}
                            className="block h-[27px] w-full rounded-[3px] tabular-nums hover:brightness-95 focus-visible:outline-offset-1 [@media(pointer:coarse)]:h-[44px]"
                            onClick={() => {
                              setRoving(cell.key);
                              select({ year: String(cell.year), month: cell.key });
                            }}
                            onKeyDown={(event) => onKeyDown(event, cell.key)}
                            onFocus={() => setInspected(cell.key)}
                            onMouseEnter={() => setInspected(cell.key)}
                          >
                            {cell.text}
                          </button>
                        ) : (
                          <>
                            <span aria-hidden="true">—</span>
                            <span className="sr-only">Outside the selected period</span>
                          </>
                        )}
                        {cell.estimated ? <span aria-hidden="true" className="absolute right-[3px] top-[3px] h-[4px] w-[4px] rounded-full bg-estimated" /> : null}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroller>
          <ul className="m-0 mt-[7px] flex list-none flex-wrap items-center gap-x-[17px] gap-y-1.5 p-0 text-legend text-muted" aria-label="Colour key">
            {HEAT_LEGEND.map((item) => (
              <li key={item.token} className="inline-flex items-center gap-1.5">
                <span aria-hidden="true" className="swatch forced-colors-outline" style={{ background: `var(--${item.token})` }} />
                {item.label}
              </li>
            ))}
            {hasPartial ? (
              <li className="inline-flex items-center gap-1.5">
                <span aria-hidden="true" className="swatch border border-dashed border-ink/60" />
                Partial month
              </li>
            ) : null}
            {hasEstimated ? (
              <li className="inline-flex items-center gap-1.5">
                <span aria-hidden="true" className="inline-block h-[5px] w-[5px] rounded-full bg-estimated" />
                Includes estimated prices
              </li>
            ) : null}
          </ul>
          <div className="mt-2 min-h-[34px]">
            <CellDetail cell={inspected ? (cellsByKey.get(inspected) ?? null) : null} />
          </div>
        </div>
      )}
    </Panel>
  );
}
