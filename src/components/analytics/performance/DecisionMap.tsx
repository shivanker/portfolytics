"use client";

import Link from "next/link";
import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useRouter } from "next/navigation";
import type { HoldingPerformanceRow, PerformanceData, SectionError } from "@/lib/analytics/types";
import { Panel, PanelHeader } from "@/components/analytics/shared/Panel";
import { SegmentedControl, useLocalParam } from "@/components/analytics/shared/SegmentedControl";
import { ViewFigures, type FigureTableData } from "@/components/analytics/shared/ViewFigures";
import { EmptyState, SectionErrorState } from "@/components/analytics/shared/states";
import { useElementWidth } from "@/components/analytics/shared/useElementWidth";
import { formatAxisValue, linearScale, niceDomain } from "@/components/analytics/shared/chart-utils";
import { holdingHref } from "@/components/analytics/performance/ReturnSources";
import {
  BUBBLE_HIT_RADIUS,
  bubbleRadius,
  DECISION_BANDS,
  decisionYDomain,
  defaultBand,
  durationWords,
  formatDuration,
  maxCapital,
  pinnedSide,
  splitDecisionBand,
  type DecisionBand
} from "@/components/analytics/performance/logic";
import { formatGbp, formatReturn, plural, returnBasis, returnReason } from "@/lib/ui/format";

const OPTIONS = [
  { value: "annual", label: "1Y or more" },
  { value: "period", label: "Under 1Y" }
] as const;

const HEIGHT = 183;
const PLOT = { top: 11, bottom: 30, right: 15 };
/** Extra margin for the arrow on a point pinned at the top or bottom edge. */
const PIN_MARGIN = 10;

type Pin = "above" | "below" | null;
type Placed = { row: HoldingPerformanceRow; x: number; y: number; r: number; pinned: Pin };

/** Readout text for one position. */
export function decisionSummary(row: HoldingPerformanceRow, pinned: Pin = null): string {
  return `${row.name}${row.symbol ? ` (${row.symbol})` : ""}, ${row.isOpen ? "open" : "closed"}, held ${durationWords(row.holdingDays)}, capital deployed ${formatGbp(row.capitalDeployed)}, IRR ${formatReturn(row.irr)} ${returnBasis(row.irr)}${pinned ? `, off the scale, drawn at the ${pinned === "above" ? "top" : "bottom"} edge` : ""}`;
}

/** The arrow beside a pinned bubble, pointing off the scale. */
function PinArrow({ x, y, r, side }: { x: number; y: number; r: number; side: "above" | "below" }) {
  const dir = side === "above" ? -1 : 1;
  const base = y + dir * (r + 1.5);
  const tip = base + dir * 6;
  return <path d={`M${x - 4.5},${base} L${x + 4.5},${base} L${x},${tip} Z`} fill="var(--ink)" />;
}

function MapLegend({ pinned }: { pinned: boolean }) {
  return (
    <ul className="m-0 mt-[3px] flex list-none flex-wrap items-center gap-x-[17px] gap-y-1.5 p-0 text-legend text-muted">
      <li className="inline-flex items-center gap-1.5">
        <svg aria-hidden="true" width="11" height="11" className="flex-none">
          <circle cx="5.5" cy="5.5" r="4.4" fill="var(--gain-bar)" fillOpacity={0.72} stroke="var(--type-stock)" />
        </svg>
        Open · filled
      </li>
      <li className="inline-flex items-center gap-1.5">
        <svg aria-hidden="true" width="11" height="11" className="flex-none">
          <circle cx="5.5" cy="5.5" r="4.2" fill="var(--panel)" stroke="var(--comparison)" strokeWidth={1.6} />
        </svg>
        Closed · hollow
      </li>
      {pinned ? (
        <li className="inline-flex items-center gap-1.5">
          <svg aria-hidden="true" width="11" height="11" className="flex-none">
            <path d="M1,9 L10,9 L5.5,2 Z" fill="var(--ink)" />
          </svg>
          Off the scale · pinned at the edge, true IRR in the readout and table
        </li>
      ) : null}
    </ul>
  );
}

/**
 * Decision map (DESIGN_SPEC "Decision map"): holding duration against holding IRR, bubble area
 * proportional to capital deployed, open positions filled and closed ones hollow with a second
 * outline colour. Annualised IRRs ("1Y or more", the default) and period returns ("Under 1Y")
 * are never mixed on one plot. No outlier trimming. Undefined IRRs are listed, not plotted.
 * One focusable region: arrow keys move between positions, Enter opens holding detail.
 */
export function DecisionMap({ holdings, linkQuery, error }: { holdings: PerformanceData["holdings"]; linkQuery: string; error: SectionError | null }) {
  const [band, setBand] = useLocalParam<DecisionBand>("map", defaultBand(holdings), DECISION_BANDS);
  const router = useRouter();
  const { ref, width } = useElementWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const [pinned, setPinned] = useState(false);
  const [announce, setAnnounce] = useState(false);
  const tapOpen = useRef<number | null>(null);

  const split = useMemo(() => splitDecisionBand(holdings, band), [holdings, band]);
  const capMax = useMemo(() => maxCapital(holdings), [holdings]);
  const toX = (days: number) => (band === "annual" ? days / 365 : days);

  const xDomain = useMemo(
    () => niceDomain(band === "annual" ? split.plotted.map((r) => r.holdingDays / 365) : [365], { zeroBased: true, tickCount: band === "annual" ? 4 : 5 }),
    [split.plotted, band]
  );
  // A robust range: outliers are pinned at the edge rather than flattening the rest.
  const yDomain = useMemo(() => decisionYDomain(split.plotted.map((r) => r.irr.value)), [split.plotted]);
  const pins = useMemo(() => split.plotted.map((r) => pinnedSide(r.irr.value as number, yDomain.domain)), [split.plotted, yDomain]);
  const anyAbove = pins.includes("above");
  const anyBelow = pins.includes("below");
  const pinnedCount = pins.filter((p) => p !== null).length;
  const yLabels = yDomain.ticks.map((t) => formatAxisValue(t, "rate"));
  const yAxisWidth = Math.max(40, Math.max(...yLabels.map((l) => l.length)) * 6.4 + 12);
  const plot = {
    x0: yAxisWidth,
    x1: Math.max(yAxisWidth + 10, width - PLOT.right),
    y0: PLOT.top + (anyAbove ? PIN_MARGIN : 0),
    y1: HEIGHT - PLOT.bottom - (anyBelow ? PIN_MARGIN : 0)
  };
  const xs = linearScale(xDomain.domain, [plot.x0, plot.x1]);
  const ys = linearScale(yDomain.domain, [plot.y1, plot.y0]);

  const placed: Placed[] = split.plotted.map((row, i) => {
    const pinned = pins[i];
    const value = pinned === "above" ? yDomain.domain[1] : pinned === "below" ? yDomain.domain[0] : (row.irr.value as number);
    return { row, x: xs(toX(row.holdingDays)), y: ys(value), r: bubbleRadius(row.capitalDeployed, capMax), pinned };
  });
  const isPinned = new Map(placed.map((p) => [p.row, p.pinned]));
  // Keyboard order: left to right, then top to bottom.
  const order = placed.map((_, i) => i).sort((a, b) => placed[a].x - placed[b].x || placed[a].y - placed[b].y);

  function hit(event: { currentTarget: HTMLDivElement; clientX: number; clientY: number }): number | null {
    const rect = event.currentTarget.getBoundingClientRect();
    const px = event.clientX - rect.left;
    const py = event.clientY - rect.top;
    let best: number | null = null;
    let bestD = Infinity;
    placed.forEach((p, i) => {
      const d = Math.hypot(p.x - px, p.y - py);
      if (d <= Math.max(p.r, BUBBLE_HIT_RADIUS) && d - p.r < bestD) {
        best = i;
        bestD = d - p.r;
      }
    });
    return best;
  }

  function open(index: number) {
    router.push(holdingHref(placed[index].row.instrumentToken, linkQuery));
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!placed.length) return;
    const pos = active === null ? -1 : order.indexOf(active);
    let next: number | null | undefined;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") next = order[Math.min(order.length - 1, pos + 1)];
    else if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = order[pos < 0 ? order.length - 1 : Math.max(0, pos - 1)];
    else if (event.key === "Home") next = order[0];
    else if (event.key === "End") next = order[order.length - 1];
    else if (event.key === "Escape") next = active === null ? undefined : null;
    else if (event.key === "Enter" && active !== null) {
      event.preventDefault();
      open(active);
      return;
    }
    if (next === undefined) return;
    event.preventDefault();
    setPinned(false);
    setAnnounce(true);
    setActive(next);
  }

  const figures: FigureTableData = {
    caption: band === "annual" ? "Positions held a year or more" : "Positions held under a year",
    rowHeader: "Holding",
    columns: [
      { key: "status", label: "Status", align: "left" },
      { key: "held", label: "Held" },
      { key: "cap", label: "Capital deployed" },
      { key: "irr", label: band === "annual" ? "IRR · annualised" : "Period return" }
    ],
    rows: split.plotted.map((row) => ({
      key: `${row.instrumentId}|${row.accountIds.join(",")}`,
      header: (
        <Link href={holdingHref(row.instrumentToken, linkQuery)} className="row-link">
          {row.name}
        </Link>
      ),
      cells: [row.isOpen ? "Open" : "Closed", durationWords(row.holdingDays), formatGbp(row.capitalDeployed), `${formatReturn(row.irr)}${isPinned.get(row) ? " · off the scale" : ""}`]
    }))
  };

  const activePoint = active !== null ? placed[active] : null;
  const readoutLeft = activePoint ? activePoint.x > (plot.x0 + plot.x1) / 2 : false;
  const otherLabel = band === "annual" ? "Under 1Y" : "1Y or more";

  return (
    <Panel aria-labelledby="perf-decision-title">
      <PanelHeader
        title="Decision map"
        titleId="perf-decision-title"
        subtitle="Holding IRR by length of time held."
        actions={
          error || holdings.length === 0 ? undefined : (
            <SegmentedControl
              label="Decision map basis"
              options={OPTIONS}
              value={band}
              onChange={(v) => {
                setActive(null);
                setPinned(false);
                setBand(v);
              }}
            />
          )
        }
      />
      {error ? (
        <SectionErrorState name="the decision map" error={error} />
      ) : holdings.length === 0 ? (
        <EmptyState>No positions were held in this window.</EmptyState>
      ) : (
        <div role="group" aria-label="Were my larger commitments also my better decisions?">
          {placed.length === 0 ? (
            <EmptyState title={band === "annual" ? "No position was held a year or more in this window" : "No position was held under a year in this window"}>
              {split.otherBand > 0 ? `Switch to ${otherLabel} to see ${plural(split.otherBand, "position")}.` : null}
            </EmptyState>
          ) : (
            <div ref={ref} className="relative min-w-0 select-none" style={{ height: HEIGHT }}>
              {width > 0 ? (
                <>
                  <svg width={width} height={HEIGHT} aria-hidden="true" className="block overflow-visible">
                    {yDomain.ticks.map((t) => (
                      <g key={t}>
                        <line x1={plot.x0} x2={plot.x1} y1={ys(t)} y2={ys(t)} stroke={t === 0 ? "var(--muted)" : "var(--grid)"} />
                        <text x={plot.x0 - 6} y={ys(t) + 4} textAnchor="end" fill="var(--seg-ink)" fontSize={11}>
                          {formatAxisValue(t, "rate")}
                        </text>
                      </g>
                    ))}
                    {xDomain.ticks.map((t, i) => (
                      <text
                        key={t}
                        x={xs(t)}
                        y={HEIGHT - 6}
                        textAnchor={i === 0 ? "start" : i === xDomain.ticks.length - 1 ? "end" : "middle"}
                        fill="var(--seg-ink)"
                        fontSize={11}
                      >
                        {band === "annual" ? `${t}y` : `${t}d`}
                      </text>
                    ))}
                    {placed.map((p, i) => (
                      <circle
                        key={`${p.row.instrumentId}|${p.row.accountIds.join(",")}`}
                        cx={p.x}
                        cy={p.y}
                        r={p.r}
                        fill={p.row.isOpen ? "var(--gain-bar)" : "var(--panel)"}
                        fillOpacity={p.row.isOpen ? 0.72 : 1}
                        stroke={p.row.isOpen ? "var(--type-stock)" : "var(--comparison)"}
                        strokeWidth={active === i ? 2.4 : p.row.isOpen ? 1 : 1.6}
                        strokeDasharray={p.row.estimated ? "2 2" : undefined}
                      />
                    ))}
                    {placed.map((p) => (p.pinned ? <PinArrow key={`pin-${p.row.instrumentId}|${p.row.accountIds.join(",")}`} x={p.x} y={p.y} r={p.r} side={p.pinned} /> : null))}
                    {activePoint ? <circle cx={activePoint.x} cy={activePoint.y} r={activePoint.r + 3.5} fill="none" stroke="var(--ink)" strokeWidth={1.2} /> : null}
                  </svg>
                  <div
                    role="group"
                    aria-roledescription="chart"
                    aria-label={`Holding duration against holding IRR. ${plural(placed.length, "position")}. Use the arrow keys to move between positions and Enter to open one.`}
                    tabIndex={0}
                    className={`absolute inset-0 touch-pan-y rounded-md focus-visible:outline-offset-2 ${activePoint ? "cursor-pointer" : "cursor-default"}`}
                    onPointerMove={(event) => {
                      if (event.pointerType === "touch" || pinned) return;
                      setAnnounce(false);
                      setActive(hit(event));
                    }}
                    onPointerLeave={() => {
                      if (!pinned) setActive(null);
                    }}
                    onPointerDown={(event) => {
                      tapOpen.current = null;
                      if (event.pointerType !== "touch") return;
                      const index = hit(event);
                      if (index !== null && pinned && index === active) {
                        tapOpen.current = index;
                        return;
                      }
                      setPinned(index !== null);
                      setAnnounce(false);
                      setActive(index);
                    }}
                    onClick={(event) => {
                      const pointerType = (event.nativeEvent as globalThis.PointerEvent).pointerType;
                      if (pointerType === "touch") {
                        if (tapOpen.current !== null) open(tapOpen.current);
                        return;
                      }
                      const index = hit(event);
                      if (index !== null) open(index);
                    }}
                    onKeyDown={onKeyDown}
                    onBlur={() => {
                      if (announce) setActive(null);
                    }}
                  />
                  {activePoint ? (
                    <div
                      className="pointer-events-none absolute top-0 z-10 w-max min-w-[190px] max-w-[min(300px,92%)] rounded-md border border-tooltip-line bg-tooltip-bed px-2.5 py-[7px] text-legend leading-[1.5] text-white shadow-readout"
                      style={readoutLeft ? { right: Math.max(0, width - activePoint.x + activePoint.r + 8) } : { left: activePoint.x + activePoint.r + 8 }}
                    >
                      <p className="font-[650]">
                        {activePoint.row.name}
                        {activePoint.row.symbol ? ` · ${activePoint.row.symbol}` : ""}
                      </p>
                      {[
                        ["Status", activePoint.row.isOpen ? "Open" : "Closed"],
                        ["Held", `${durationWords(activePoint.row.holdingDays)} (${formatDuration(activePoint.row.holdingDays, band)})`],
                        ["Capital deployed", formatGbp(activePoint.row.capitalDeployed)],
                        [`IRR · ${returnBasis(activePoint.row.irr)}`, formatReturn(activePoint.row.irr)],
                        ...(activePoint.pinned ? [["Scale", `Off the scale · drawn at the ${activePoint.pinned === "above" ? "top" : "bottom"} edge`]] : [])
                      ].map(([label, value]) => (
                        <p key={label} className="flex justify-between gap-3">
                          <span>{label}</span>
                          <span className="whitespace-nowrap tabular-nums">{value}</span>
                        </p>
                      ))}
                      {activePoint.row.estimated ? <p className="text-pine-benchmark">≈ Includes estimated prices</p> : null}
                      <p className="text-pine-muted">{pinned ? "Tap again to open holding detail" : "Select to open holding detail"}</p>
                    </div>
                  ) : null}
                  <p className="sr-only" aria-live="polite">
                    {announce && activePoint ? decisionSummary(activePoint.row, activePoint.pinned) : ""}
                  </p>
                </>
              ) : null}
            </div>
          )}
          {placed.length ? <MapLegend pinned={pinnedCount > 0} /> : null}
          <p className="mt-2.5 text-compact text-muted">
            {band === "annual"
              ? "Horizontal axis in years. Bubble area shows capital deployed. Annualised IRRs for positions held at least one year."
              : "Horizontal axis in days. Bubble area shows capital deployed. Period returns for positions held under a year."}
            {split.otherBand > 0 && placed.length > 0 ? ` ${plural(split.otherBand, "more position")} under ${otherLabel}.` : ""}
            {pinnedCount > 0 ? ` ${pinnedCount === 1 ? "1 position is" : `${pinnedCount} positions are`} beyond the vertical scale and pinned at its edge.` : ""}
          </p>
          {split.omitted.length ? (
            <div className="mt-2 text-legend text-muted">
              <p className="font-[600] text-ink">Not plotted: no IRR</p>
              <ul className="m-0 list-none p-0">
                {split.omitted.map((row) => (
                  <li key={`${row.instrumentId}|${row.accountIds.join(",")}`}>
                    <Link href={holdingHref(row.instrumentToken, linkQuery)} className="row-link">
                      {row.name}
                    </Link>{" "}
                    · {returnReason(row.irr)}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {placed.length ? <ViewFigures data={figures} /> : null}
          {capMax === 0 && placed.length ? <p className="text-meta mt-1">No capital was deployed in this window; bubbles are drawn at the minimum size.</p> : null}
        </div>
      )}
    </Panel>
  );
}
