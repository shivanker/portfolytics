"use client";

import { useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { useElementWidth } from "@/components/analytics/shared/useElementWidth";
import { bandIndexAt, bandLayout, type BandLayout } from "@/components/analytics/performance/logic";

export type BucketGeometry = {
  width: number;
  height: number;
  plot: { x0: number; x1: number; y0: number; y1: number };
  bands: BandLayout[];
  active: number | null;
};

export type BucketReadout = { title: ReactNode; rows: Array<{ key: string; label: ReactNode; value: ReactNode; glyph?: ReactNode }>; note?: ReactNode };

/**
 * The interactive frame for a bucketed bar chart (calendar years, contribution buckets):
 * measures its width, lays out evenly spaced buckets, and drives a readout from the pointer
 * (hover), touch (tap pins, a second tap clears) and keys (←/→, Home/End, Escape; Enter or
 * Space selects when `onSelect` is given). One focusable region, never one tab stop per bar.
 * Keyboard moves announce through a polite live region. The SVG itself is decorative; the
 * figure's "View figures" table is its accessible equivalent.
 */
export function BucketChart({
  count,
  label,
  height,
  yAxisWidth,
  renderSvg,
  readout,
  readoutText,
  onSelect
}: {
  count: number;
  /** The question, used as the interactive region's accessible name. */
  label: string;
  height: number;
  /** Left gutter for the value axis labels. */
  yAxisWidth: number;
  renderSvg: (geometry: BucketGeometry) => ReactNode;
  readout: (index: number) => BucketReadout;
  /** Plain-text readout for the live region. */
  readoutText: (index: number) => string;
  onSelect?: (index: number) => void;
}) {
  const { ref, width } = useElementWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const [pinned, setPinned] = useState(false);
  const [announce, setAnnounce] = useState(false);
  /** Set by a touch tap that should select rather than show the readout. */
  const touchSelect = useRef<number | null>(null);
  const plot = { x0: yAxisWidth, x1: Math.max(yAxisWidth + 10, width - 12), y0: 12, y1: height - 29 };
  const bands = bandLayout(count, plot.x0, plot.x1);

  function indexAt(event: PointerEvent<HTMLDivElement>): number {
    const rect = event.currentTarget.getBoundingClientRect();
    return bandIndexAt(count, plot.x0, plot.x1, event.clientX - rect.left);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!count) return;
    const current = active ?? (event.key === "ArrowLeft" ? count : -1);
    let next: number | null | undefined;
    if (event.key === "ArrowRight") next = Math.min(count - 1, current + 1);
    else if (event.key === "ArrowLeft") next = Math.max(0, current - 1);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = count - 1;
    else if (event.key === "Escape") next = active === null ? undefined : null;
    else if ((event.key === "Enter" || event.key === " ") && onSelect && active !== null) {
      event.preventDefault();
      onSelect(active);
      return;
    }
    if (next === undefined) return;
    event.preventDefault();
    setPinned(false);
    setAnnounce(true);
    setActive(next);
  }

  const info = active !== null ? readout(active) : null;
  const activeBand = active !== null ? bands[active] : null;
  const onLeft = activeBand ? activeBand.center > (plot.x0 + plot.x1) / 2 : false;

  return (
    <div ref={ref} className="relative min-w-0 select-none" style={{ height }}>
      {width > 0 && count > 0 ? (
        <>
          <svg width={width} height={height} aria-hidden="true" className="block overflow-visible">
            {renderSvg({ width, height, plot, bands, active })}
          </svg>
          <div
            role="group"
            aria-roledescription="chart"
            aria-label={`${label}. Use the left and right arrow keys to move between bars${onSelect ? ", Enter to show the period in the detail table" : ""}.`}
            tabIndex={0}
            className={`absolute inset-0 touch-pan-y rounded-md focus-visible:outline-offset-2 ${onSelect ? "cursor-pointer" : "cursor-crosshair"}`}
            onPointerMove={(event) => {
              if (event.pointerType === "touch" || pinned) return;
              setAnnounce(false);
              setActive(indexAt(event));
            }}
            onPointerLeave={() => {
              if (!pinned) setActive(null);
            }}
            onPointerDown={(event) => {
              touchSelect.current = null;
              if (event.pointerType !== "touch") return;
              const index = indexAt(event);
              if (pinned && index === active) {
                // A second tap on the pinned bar clears it (and selects, when selectable).
                setPinned(false);
                setActive(null);
                touchSelect.current = index;
              } else {
                setPinned(true);
                setAnnounce(false);
                setActive(index);
              }
            }}
            onClick={(event) => {
              if (!onSelect) return;
              const pointerType = (event.nativeEvent as globalThis.PointerEvent).pointerType;
              if (pointerType === "touch") {
                // Touch: the first tap pins the readout; the second tap selects.
                if (touchSelect.current !== null) onSelect(touchSelect.current);
                touchSelect.current = null;
                return;
              }
              const rect = event.currentTarget.getBoundingClientRect();
              onSelect(bandIndexAt(count, plot.x0, plot.x1, event.clientX - rect.left));
            }}
            onKeyDown={onKeyDown}
            onBlur={() => {
              if (announce) setActive(null);
            }}
          />
          {info && activeBand ? (
            <div
              className="pointer-events-none absolute top-0 z-10 w-max min-w-[180px] max-w-[min(300px,92%)] rounded-md border border-tooltip-line bg-tooltip-bed px-2.5 py-[7px] text-legend leading-[1.5] text-white shadow-readout"
              style={onLeft ? { right: Math.max(0, width - activeBand.x + 8) } : { left: activeBand.x + activeBand.width + 8 }}
            >
              <p className="font-[650]">{info.title}</p>
              {info.rows.map((row) => (
                <p key={row.key} className="flex items-start justify-between gap-3">
                  <span className="flex min-w-0 items-baseline gap-1.5">
                    {row.glyph}
                    {row.label}
                  </span>
                  <span className="whitespace-nowrap tabular-nums">{row.value}</span>
                </p>
              ))}
              {info.note ? <p className="text-pine-muted">{info.note}</p> : null}
              {onSelect && pinned ? <p className="text-pine-muted">Tap again to show it in the period detail.</p> : null}
            </div>
          ) : null}
          <p className="sr-only" aria-live="polite">
            {announce && active !== null ? readoutText(active) : ""}
          </p>
        </>
      ) : null}
    </div>
  );
}

/** Horizontal grid lines with value labels on the left, and the zero rule for signed axes. */
export function ValueGrid({
  ticks,
  scale,
  plot,
  format
}: {
  ticks: readonly number[];
  scale: (v: number) => number;
  plot: BucketGeometry["plot"];
  format: (v: number) => string;
}) {
  return (
    <g>
      {ticks.map((t) => (
        <g key={t}>
          <line x1={plot.x0} x2={plot.x1} y1={scale(t)} y2={scale(t)} stroke={t === 0 ? "var(--muted)" : "var(--grid)"} strokeWidth={1} />
          <text x={plot.x0 - 6} y={scale(t) + 4} textAnchor="end" fill="var(--seg-ink)" fontSize={11}>
            {format(t)}
          </text>
        </g>
      ))}
    </g>
  );
}
