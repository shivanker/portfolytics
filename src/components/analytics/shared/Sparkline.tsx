import type { Sparkline as SparklineData } from "@/lib/analytics/types";
import { formatLocalDate, formatPrice } from "@/lib/ui/format";
import { linePath, linearScale } from "@/components/analytics/shared/chart-utils";

/** "Price from US$30.12 on 20 Nov 2025 to US$45.63 on 20 Nov 2026 (price only)". */
export function sparklineSummary(data: NonNullable<SparklineData>): string {
  return `Price from ${formatPrice(data.firstPrice, data.currency)} on ${formatLocalDate(data.start)} to ${formatPrice(data.lastPrice, data.currency)} on ${formatLocalDate(
    data.end
  )}, price only${data.estimated ? ", partly estimated" : ""}`;
}

/**
 * One-year price sparkline (DESIGN_SPEC "One-year sparkline"): an unfilled line on its own
 * local scale, fixed width, breaking at gaps; one quote is a dot; no data is a dash. Plain
 * inline SVG, no chart library instance per row.
 */
export function Sparkline({ data, width = 70, height = 25, className = "" }: { data: SparklineData; width?: number; height?: number; className?: string }) {
  if (!data || data.points.every((p) => p === null)) {
    return (
      <span className={`text-muted ${className}`} aria-label="No price observations in the last year">
        —
      </span>
    );
  }
  const finite = data.points.filter((p): p is number => p !== null && Number.isFinite(p));
  const min = Math.min(...finite);
  const max = Math.max(...finite);
  const pad = 2;
  const x = linearScale([0, Math.max(1, data.points.length - 1)], [pad, width - pad]);
  const y = linearScale(min === max ? [min - 1, max + 1] : [min, max], [height - pad, pad]);
  const points = data.points.map((p, i) => (p === null ? null : { x: x(i), y: y(p) }));
  const summary = sparklineSummary(data);
  const stroke = data.estimated ? "var(--estimated)" : "var(--actual)";
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={summary} className={`inline-block align-middle ${className}`}>
      <title>{summary}</title>
      {finite.length === 1 ? (
        points.filter(Boolean).map((p) => <circle key="dot" cx={p!.x} cy={p!.y} r={2} fill={stroke} />)
      ) : (
        <path d={linePath(points)} fill="none" stroke={stroke} strokeWidth={1.4} strokeLinejoin="round" strokeDasharray={data.estimated ? "3 2" : undefined} />
      )}
    </svg>
  );
}
