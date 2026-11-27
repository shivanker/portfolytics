"use client";

import { useMemo } from "react";
import type { PerformanceData, ReturnFigure } from "@/lib/analytics/types";
import { BucketChart, ValueGrid } from "@/components/analytics/performance/BucketChart";
import { usePerformanceSelection } from "@/components/analytics/performance/selection";
import { yearBasis, yearDomain } from "@/components/analytics/performance/logic";
import { formatAxisValue, linearScale } from "@/components/analytics/shared/chart-utils";
import { formatDateRange, formatLocalDate, formatReturn, returnReason } from "@/lib/ui/format";

type Year = PerformanceData["calendarYears"][number];

const HEIGHT = 175;

function figureText(figure: ReturnFigure | null): string {
  if (!figure) return "—";
  return formatReturn(figure);
}

/** One line of the readout, with the reason when a figure is missing. */
function reasonOf(figure: ReturnFigure | null, fallback: string): string | null {
  if (!figure) return fallback;
  return figure.value === null ? returnReason(figure) : null;
}

/** Plain-text summary of one year for the live region and the accessible table. */
export function yearSummary(year: Year, benchmarkName: string | null): string {
  const shadow = benchmarkName ? `, ${benchmarkName} shadow IRR ${figureText(year.benchmarkShadowIrr)}` : "";
  return `${year.year}, ${formatDateRange(year.start, year.end)}, ${yearBasis(year)}: IRR ${figureText(year.irr)}, TWR ${figureText(year.twr)}${shadow}`;
}

/** The tick label for a year: an asterisk marks a partial (shorter) year (UX review item 8). */
export function yearTick(year: Pick<Year, "year" | "partial">): string {
  return `${year.year}${year.partial ? "*" : ""}`;
}

/** One line naming each partial year's actual dates: "* Partial years: 2020 (17 Aug – 31 Dec) · 2026 (1 Jan – 20 Nov)". */
export function partialYearsNote(years: readonly Pick<Year, "year" | "partial" | "start" | "end">[]): string | null {
  const partial = years.filter((y) => y.partial);
  if (!partial.length) return null;
  const range = (y: Pick<Year, "start" | "end">) => (y.start === y.end ? formatLocalDate(y.start, "day") : `${formatLocalDate(y.start, "day")} – ${formatLocalDate(y.end, "day")}`);
  return `* Partial ${partial.length === 1 ? "year" : "years"}: ${partial.map((y) => `${y.year} (${range(y)})`).join(" · ")}`;
}

/** The shadow-IRR diamond: comparison fill with a 1.5px panel outline, so it reads where it crosses a bar. */
function diamondPath(cx: number, cy: number, r: number): string {
  return `M${cx},${cy - r}l${r},${r} ${-r},${r} ${-r},${-r}Z`;
}

export function YearLegend({ benchmarkName, years = [] }: { benchmarkName: string | null; years?: readonly Pick<Year, "year" | "partial" | "start" | "end">[] }) {
  const note = partialYearsNote(years);
  return (
    <>
      <YearKeys benchmarkName={benchmarkName} />
      {note ? <p className="mb-1 mt-0 text-legend text-muted">{note}</p> : null}
    </>
  );
}

function YearKeys({ benchmarkName }: { benchmarkName: string | null }) {
  return (
    <ul className="m-0 mb-1 flex list-none flex-wrap items-center gap-x-[17px] gap-y-1.5 p-0 text-legend text-muted">
      <li className="inline-flex items-center gap-1.5">
        <span aria-hidden="true" className="swatch" style={{ background: "var(--gain-bar)" }} />
        IRR
      </li>
      <li className="inline-flex items-center gap-1.5">
        <svg aria-hidden="true" width="11" height="11" className="flex-none">
          <circle cx="5.5" cy="5.5" r="3.6" fill="var(--panel)" stroke="var(--pine)" strokeWidth="1.7" />
        </svg>
        TWR · circle
      </li>
      {benchmarkName ? (
        <li className="inline-flex items-center gap-1.5">
          <svg aria-hidden="true" width="13" height="13" className="flex-none">
            <path d={diamondPath(6.5, 6.5, 5.2)} fill="var(--comparison)" stroke="var(--panel)" strokeWidth={1.5} strokeLinejoin="round" />
          </svg>
          Shadow IRR · diamond
        </li>
      ) : null}
    </ul>
  );
}

/**
 * IRR by calendar year (DESIGN_SPEC): one signed IRR bar per year on a linear % axis through
 * zero, TWR as a hollow circle and the benchmark shadow IRR as a diamond at their values.
 * Partial years keep their actual dates and period returns. Selecting a year expands and
 * focuses its row in the period table.
 */
export function CalendarYearsChart({ years, benchmarkName }: { years: PerformanceData["calendarYears"]; benchmarkName: string | null }) {
  const { select } = usePerformanceSelection();
  const domain = useMemo(() => yearDomain(years), [years]);
  const labels = domain.ticks.map((t) => formatAxisValue(t, "rate"));
  const yAxisWidth = Math.max(40, Math.max(...labels.map((l) => l.length)) * 6.4 + 12);

  return (
    <BucketChart
      count={years.length}
      label="Which years worked for me?"
      height={HEIGHT}
      yAxisWidth={yAxisWidth}
      onSelect={(i) => select({ year: String(years[i].year) })}
      readoutText={(i) => yearSummary(years[i], benchmarkName)}
      readout={(i) => {
        const y = years[i];
        const notes = [reasonOf(y.irr, ""), benchmarkName && y.benchmarkShadowIrr ? reasonOf(y.benchmarkShadowIrr, "") : null].filter(Boolean);
        return {
          title: `${y.year} · ${formatDateRange(y.start, y.end)}, ${yearBasis(y)}`,
          rows: [
            { key: "irr", label: "IRR", value: figureText(y.irr) },
            { key: "twr", label: "TWR", value: figureText(y.twr) },
            ...(benchmarkName ? [{ key: "shadow", label: `${benchmarkName} shadow IRR`, value: figureText(y.benchmarkShadowIrr) }] : [])
          ],
          note: notes.length ? notes.join(" ") : y.partial ? "Partial year: the dates available." : undefined
        };
      }}
      renderSvg={({ plot, bands, active }) => {
        const scale = linearScale(domain.domain, [plot.y1, plot.y0]);
        const zero = scale(0);
        return (
          <>
            <ValueGrid ticks={domain.ticks} scale={scale} plot={plot} format={(v) => formatAxisValue(v, "rate")} />
            {years.map((y, i) => {
              const b = bands[i];
              const irr = y.irr.value;
              const twr = y.twr.value;
              const shadow = y.benchmarkShadowIrr?.value ?? null;
              const top = irr === null ? zero : Math.min(scale(irr), zero);
              const h = irr === null ? 0 : Math.abs(scale(irr) - zero);
              return (
                <g key={y.year}>
                  {active === i ? (
                    <rect x={b.center - (b.width / 2) * 1.6} y={plot.y0} width={b.width * 1.6} height={plot.y1 - plot.y0} fill="var(--rail)" opacity={0.75} />
                  ) : null}
                  {irr !== null ? (
                    <rect x={b.x} y={top} width={b.width} height={Math.max(0.5, h)} rx={1.5} fill={irr < 0 ? "var(--loss-bar)" : "var(--gain-bar)"} />
                  ) : (
                    <text x={b.center} y={zero - 4} textAnchor="middle" fill="var(--muted)" fontSize={11}>
                      —
                    </text>
                  )}
                  {twr !== null ? (
                    <circle cx={b.center - b.width * 0.05} cy={scale(twr)} r={3.4} fill="var(--panel)" stroke="var(--pine)" strokeWidth={1.7} />
                  ) : null}
                  {shadow !== null ? (
                    <path
                      d={diamondPath(b.center + b.width * 0.15, scale(shadow), 5.2)}
                      fill="var(--comparison)"
                      stroke="var(--panel)"
                      strokeWidth={1.5}
                      strokeLinejoin="round"
                    />
                  ) : null}
                  <text x={b.center} y={plot.y1 + 22} textAnchor="middle" fill="var(--seg-ink)" fontSize={11} fontWeight={active === i ? 650 : 400}>
                    {yearTick(y)}
                  </text>
                </g>
              );
            })}
          </>
        );
      }}
    />
  );
}
