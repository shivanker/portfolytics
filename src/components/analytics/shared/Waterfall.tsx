"use client";

import { useState } from "react";
import type { DecimalString } from "@/lib/analytics/types";
import { formatAxisMoney, formatGbp, toChartNumber } from "@/lib/ui/format";
import { useElementWidth } from "@/components/analytics/shared/useElementWidth";
import { waterfallGeometry, type WaterfallKind } from "@/components/analytics/shared/waterfall-geometry";

export type WaterfallStep = {
  key: string;
  /** Short label under the bar: "Market". */
  label: string;
  /** Full name in the inspector: "Market gain". */
  name: string;
  /** Anchors: the level. Other kinds: the signed change. null: unresolved (never drawn as £0). */
  value: DecimalString | null;
  kind: WaterfallKind;
  /** Exact running subtotals before and after this step, for the inspector. */
  before?: DecimalString | null;
  after?: DecimalString | null;
  /** How the component is measured, e.g. "Price moves in each holding's own currency". */
  basis?: string;
  /** Why an unresolved step has no value. */
  reason?: string;
};

const FILL: Record<string, string> = {
  anchor: "var(--anchor-bar)",
  flow: "var(--flow-bar)",
  gain: "var(--gain-bar)",
  loss: "var(--loss-bar)"
};

/**
 * The "What changed" waterfall (DESIGN_SPEC): custom SVG floating rectangles with dashed
 * connectors on a linear money scale that includes zero. Hover, focus or tap a bar for its
 * subtotal, signed component and basis. Pair it with a "View figures" table.
 */
export function Waterfall({ steps, height = 190, compactHeight = 170, label }: { steps: readonly WaterfallStep[]; height?: number; compactHeight?: number; label: string }) {
  const { ref, width } = useElementWidth<HTMLDivElement>();
  const [active, setActive] = useState<string | null>(null);
  const compact = width > 0 && width < 480;
  const h = compact ? compactHeight : height;
  const geometry = waterfallGeometry(
    steps.map((s) => ({ key: s.key, value: s.value === null ? null : toChartNumber(s.value), kind: s.kind })),
    { width: Math.max(width, 1), height: h, padding: { top: 12, right: 8, bottom: 26, left: compact ? 44 : 50 }, maxBarWidth: compact ? 30 : 46, minBarHeight: 1.5 }
  );
  const activeStep = steps.find((s) => s.key === active) ?? null;

  return (
    <div ref={ref} className="relative min-w-0" style={{ height: h }}>
      {width > 0 ? (
        <svg width={width} height={h} role="group" aria-label={label} className="block overflow-visible">
          <defs>
            <pattern id="waterfall-hatch" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <line x1="0" y1="0" x2="0" y2="5" stroke="var(--estimated)" strokeWidth="1.5" />
            </pattern>
          </defs>
          {geometry.ticks.map((tick) => (
            <g key={tick.value}>
              <line x1={compact ? 44 : 50} x2={width - 8} y1={tick.y} y2={tick.y} stroke="var(--grid)" />
              <text x={compact ? 38 : 44} y={tick.y + 4} textAnchor="end" fontSize={11} fill="var(--seg-ink)">
                {formatAxisMoney(tick.value)}
              </text>
            </g>
          ))}
          {geometry.connectors.map((c) => (
            <line key={c.key} x1={c.x1} x2={c.x2} y1={c.y} y2={c.y} stroke="var(--connector)" strokeDasharray="3 3" />
          ))}
          {geometry.bars.map((bar, i) => {
            const step = steps[i];
            const fill =
              bar.kind === "unresolved"
                ? "url(#waterfall-hatch)"
                : bar.kind === "anchor"
                  ? FILL.anchor
                  : bar.kind === "flow"
                    ? FILL.flow
                    : bar.sign < 0
                      ? FILL.loss
                      : FILL.gain;
            const amount =
              step.value === null
                ? `unresolved${step.reason ? `: ${step.reason}` : ""}`
                : formatGbp(step.value, { decimals: 2, signed: step.kind !== "anchor" });
            return (
              <g
                key={bar.key}
                tabIndex={0}
                role="img"
                aria-label={`${step.name}: ${amount}`}
                onPointerEnter={() => setActive(bar.key)}
                onPointerLeave={() => setActive(null)}
                onFocus={() => setActive(bar.key)}
                onBlur={() => setActive(null)}
                onClick={() => setActive((current) => (current === bar.key ? null : bar.key))}
                className="cursor-default outline-none [&:focus-visible>rect.bar]:stroke-teal [&:focus-visible>rect.bar]:[stroke-width:2]"
              >
                <rect x={bar.cx - Math.max(bar.width, 22) / 2} y={12} width={Math.max(bar.width, 22)} height={h - 38} fill="transparent" />
                <rect
                  className="bar"
                  x={bar.x}
                  y={bar.y}
                  width={bar.width}
                  height={bar.height}
                  rx={1.5}
                  fill={fill}
                  stroke={bar.kind === "unresolved" ? "var(--estimated)" : active === bar.key ? "var(--ink)" : "none"}
                  strokeDasharray={bar.kind === "unresolved" ? "3 2" : undefined}
                />
                <text x={bar.cx} y={h - 8} textAnchor="middle" fontSize={compact ? 10 : 11} fill="var(--seg-ink)">
                  {step.label}
                </text>
              </g>
            );
          })}
        </svg>
      ) : null}
      {activeStep ? (
        <div className="pointer-events-none absolute right-0 top-0 z-10 max-w-[min(300px,90%)] rounded-md border border-tooltip-line bg-tooltip-bed px-2.5 py-[7px] text-legend leading-[1.5] text-white shadow-readout">
          <p className="font-[650]">{activeStep.name}</p>
          <p className="tabular-nums">
            {activeStep.value === null ? "Unresolved" : formatGbp(activeStep.value, { decimals: 2, signed: activeStep.kind !== "anchor" })}
          </p>
          {activeStep.kind !== "anchor" && activeStep.before != null && activeStep.after != null ? (
            <p className="tabular-nums text-pine-muted">
              {formatGbp(activeStep.before, { decimals: 2 })} → {formatGbp(activeStep.after, { decimals: 2 })}
            </p>
          ) : null}
          {activeStep.basis ? <p className="whitespace-normal text-pine-muted">{activeStep.basis}</p> : null}
          {activeStep.reason ? <p className="whitespace-normal text-pine-benchmark">{activeStep.reason}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
