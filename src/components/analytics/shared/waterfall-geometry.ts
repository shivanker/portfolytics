/**
 * Geometry for the "What changed" waterfall (DESIGN_SPEC "What changed"): anchored bars for
 * opening and closing, floating bars for each component, dashed connectors, and a linear
 * money scale that always includes zero. Pure; inputs are chart numbers.
 */
import { linearScale, niceDomain } from "@/components/analytics/shared/chart-utils";

export type WaterfallKind = "anchor" | "flow" | "change" | "unresolved";

export type WaterfallItem = {
  key: string;
  /** Anchors: the level (opening or closing value). Others: the signed change. null: unresolved. */
  value: number | null;
  kind: WaterfallKind;
};

export type WaterfallBar = {
  key: string;
  kind: WaterfallKind;
  /** Level before and after this bar (equal for an unresolved bar). */
  from: number;
  to: number;
  sign: -1 | 0 | 1;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Centre of the bar's slot, for the category label. */
  cx: number;
};

export type WaterfallConnector = { key: string; x1: number; x2: number; y: number };

export type WaterfallGeometry = {
  bars: WaterfallBar[];
  connectors: WaterfallConnector[];
  ticks: Array<{ value: number; y: number }>;
  zeroY: number;
  domain: [number, number];
};

export type WaterfallLayout = {
  width: number;
  height: number;
  padding: { top: number; right: number; bottom: number; left: number };
  /** Maximum bar width in px. */
  maxBarWidth?: number;
  /** Bars shorter than this are drawn at this height so a £0 or tiny component stays visible. */
  minBarHeight?: number;
};

export function waterfallGeometry(items: readonly WaterfallItem[], layout: WaterfallLayout): WaterfallGeometry {
  const { width, height, padding } = layout;
  const minBar = layout.minBarHeight ?? 1;
  const maxBar = layout.maxBarWidth ?? 42;

  // Running level: anchors set it, changes move it, unresolved items leave it unchanged.
  let level = 0;
  const spans = items.map((item) => {
    if (item.kind === "anchor") {
      const to = item.value ?? level;
      const span = { from: 0, to };
      level = to;
      return span;
    }
    if (item.value === null || item.kind === "unresolved") return { from: level, to: level };
    const span = { from: level, to: level + item.value };
    level = span.to;
    return span;
  });

  const { domain, ticks } = niceDomain(
    spans.flatMap((s) => [s.from, s.to]),
    { zeroBased: true, includeZero: true, tickCount: 4 }
  );
  const x0 = padding.left;
  const x1 = Math.max(padding.left + 1, width - padding.right);
  const y0 = padding.top;
  const y1 = Math.max(padding.top + 1, height - padding.bottom);
  const yScale = linearScale(domain, [y1, y0]);
  const slot = (x1 - x0) / Math.max(1, items.length);
  const barWidth = Math.max(4, Math.min(maxBar, slot * 0.58));

  const bars: WaterfallBar[] = items.map((item, i) => {
    const { from, to } = spans[i];
    const top = yScale(Math.max(from, to));
    const bottom = yScale(Math.min(from, to));
    const h = Math.max(minBar, bottom - top);
    const delta = item.kind === "anchor" ? to : to - from;
    const cx = x0 + slot * i + slot / 2;
    return {
      key: item.key,
      kind: item.value === null ? "unresolved" : item.kind,
      from,
      to,
      sign: delta > 0 ? 1 : delta < 0 ? -1 : 0,
      x: cx - barWidth / 2,
      // A tiny bar grows upwards from its level so it sits on the connector.
      y: bottom - top < minBar ? bottom - h : top,
      width: barWidth,
      height: h,
      cx
    };
  });

  const connectors: WaterfallConnector[] = bars.slice(0, -1).map((bar, i) => ({
    key: `${bar.key}-${bars[i + 1].key}`,
    x1: bar.x + bar.width,
    x2: bars[i + 1].x,
    y: yScale(bar.to)
  }));

  return { bars, connectors, ticks: ticks.map((value) => ({ value, y: yScale(value) })), zeroY: yScale(0), domain };
}
