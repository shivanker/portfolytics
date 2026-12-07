import type { ReactNode } from "react";
import Link from "next/link";
import { toneClass, type Tone } from "@/lib/ui/format";

export type Metric = {
  key: string;
  /** "Portfolio value". */
  label: string;
  /** Pre-formatted figure with its sign and unit: "+£244,407". */
  value: ReactNode;
  /** Colour cue for signed values; the sign is already in `value`. */
  tone?: Tone;
  /** Line under the figure: units, basis or comparator ("FTSE All-World · same cash flows"). */
  sub?: ReactNode;
  /** An <InspectorButton> with the figure's components. */
  inspector?: ReactNode;
  /** Makes the figure a link (e.g. benchmark difference → Performance). */
  href?: string;
  /** Accessible text for the link. */
  hrefLabel?: string;
  /** A small tag after the figure, e.g. `<LiveTag>` when it includes live prices (WP31). */
  tag?: ReactNode;
};

/**
 * A strip of directly comparable figures (DESIGN_SPEC "Summary strip"): four on desktop,
 * 2×2 on phones, separated by rules. Used by Overview, Holdings and holding detail.
 */
export function MetricStrip({ metrics, label, className = "" }: { metrics: readonly Metric[]; label: string; className?: string }) {
  return (
    <section
      aria-label={label}
      className={`mt-3 grid grid-cols-4 rounded-panel border border-line bg-panel px-[3px] py-[17px] max-sm:grid-cols-2 max-sm:gap-y-3 max-sm:px-0 max-sm:py-[13px] ${className}`}
    >
      {metrics.map((metric) => (
        <div
          key={metric.key}
          className="min-w-0 border-r border-line px-[18px] last:border-r-0 max-[1100px]:px-[13px] max-sm:[&:nth-child(2)]:border-r-0"
        >
          <div className="flex items-center gap-1.5 text-legend font-label text-muted">
            <span>{metric.label}</span>
            {metric.inspector}
          </div>
          <p className={`text-figure max-laptop:text-[24px] ${toneClass(metric.tone ?? "neutral")}`}>
            {metric.href ? (
              <Link href={metric.href} className="hover:underline hover:underline-offset-4" aria-label={metric.hrefLabel}>
                {metric.value}
              </Link>
            ) : (
              metric.value
            )}
            {metric.tag ? <span className="ml-1.5 align-middle text-[12px] tracking-normal">{metric.tag}</span> : null}
          </p>
          {metric.sub ? <p className="mt-px text-legend text-muted max-sm:text-[11px]">{metric.sub}</p> : null}
        </div>
      ))}
    </section>
  );
}
