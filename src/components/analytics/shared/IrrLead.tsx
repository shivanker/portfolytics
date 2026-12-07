import type { ReactNode } from "react";
import type { ReturnFigure } from "@/lib/analytics/types";
import { formatRate, returnBasis, returnReason } from "@/lib/ui/format";

/** A secondary row under the hero. `note` prints a short explanation beneath it (12px, pine-muted). */
export type LeadRow = { key: string; label: ReactNode; value: ReactNode; note?: ReactNode };

/**
 * The pine surface's two-column layout (DESIGN_SPEC "Layout by available width"): the IRR
 * lead on the left, the primary chart on the right. The lead never gets less than 240px (228px of text and 12px padding), so
 * "Time-weighted return" and its value share one line; below 900px it is exactly 240px, and
 * at 765px and below (where the chart would keep under 360px of plot) the two stack (UX review
 * item 6). Use with <IrrLead>.
 */
export function PineLead({ lead, children, label, className = "" }: { lead: ReactNode; children: ReactNode; label?: string; className?: string }) {
  return (
    <section
      aria-label={label}
      className={`panel-pine on-pine grid grid-cols-[minmax(240px,0.71fr)_minmax(0,2fr)] items-stretch gap-7 max-[1100px]:gap-[18px] max-laptop:grid-cols-[240px_minmax(0,1fr)] max-[765px]:grid-cols-1 max-[765px]:gap-[13px] ${className}`}
    >
      {lead}
      <div className="min-w-0">{children}</div>
    </section>
  );
}

/**
 * The IRR lead (DESIGN_SPEC "Return lead"): eyebrow, the hero rate in mint, its basis
 * ("Portfolio IRR · annualised" or "· period return"), and aligned secondary rows (TWR,
 * timing; or shadow IRR and difference; or position status). An undefined rate shows "—"
 * with its reason.
 */
export function IrrLead({
  eyebrow = "Money-weighted return",
  figure,
  subject = "Portfolio IRR",
  basisSuffix,
  rows = [],
  rowsTitle,
  inspector,
  tag,
  className = ""
}: {
  eyebrow?: ReactNode;
  figure: ReturnFigure | null;
  /** "Portfolio IRR", "Holding IRR". */
  subject?: string;
  /** Replaces the generated "annualised"/"period return" text (e.g. "Annualised · GBP"). */
  basisSuffix?: ReactNode;
  rows?: readonly LeadRow[];
  /** A heading that groups the rows, e.g. "Comparison from 1 Mar 2021" when they measure a
   *  shorter window than the hero. Optional. */
  rowsTitle?: ReactNode;
  /** An <InspectorButton surface="pine"> with dates, values and flows behind the rate. */
  inspector?: ReactNode;
  /** A small tag after the basis line, e.g. `<LiveTag>` when the rate includes live prices (WP31). */
  tag?: ReactNode;
  className?: string;
}) {
  const usable = figure !== null && figure.value !== null;
  const reason = usable ? (figure?.multipleRoots ? returnReason(figure) : "") : returnReason(figure);
  return (
    <div
      className={`flex min-w-0 flex-col border-r border-pine-grid pr-6 max-laptop:pr-3 max-[765px]:border-b max-[765px]:border-r-0 max-[765px]:pb-3 max-[765px]:pr-0 ${className}`}
    >
      <div className="flex items-center gap-2 text-[13px] font-[580] tracking-[0.005em]">
        {eyebrow}
        {inspector}
      </div>
      <p className="mt-1.5 whitespace-nowrap text-hero text-mint max-laptop:text-[clamp(34px,5.2vw,44px)] max-sm:mt-0.5 max-sm:text-hero-phone">
        {usable && figure?.estimated ? (
          <span className="mr-[0.08em] align-[0.3em] text-[0.5em]" title="Uses estimated prices">
            ≈<span className="sr-only">approximately </span>
          </span>
        ) : null}
        {formatRate(usable ? figure!.value : null)}
      </p>
      <p className="text-body text-pine-muted">
        {subject} · {basisSuffix ?? returnBasis(figure)}
        {usable && figure?.estimated ? " · includes estimated prices" : ""}
        {tag ? <> · {tag}</> : null}
      </p>
      {reason ? <p className="mt-1 text-legend text-pine-muted">{reason}</p> : null}
      {rows.length ? (
        <div className="mt-auto pt-[18px] max-[765px]:mt-[5px] max-[765px]:pt-0">
          {rowsTitle ? <p className="mb-1 text-legend font-[620] text-pine-muted max-[765px]:mb-1.5">{rowsTitle}</p> : null}
          <dl className="m-0 max-[765px]:grid max-[765px]:grid-cols-2 max-[765px]:gap-[9px]">
            {rows.map((row) => (
              <div
                key={row.key}
                className={`border-t border-pine-grid py-2 text-[13px] max-[765px]:border-t-0 max-[765px]:py-0 max-sm:text-legend ${row.note ? "max-[765px]:col-span-2" : ""}`}
              >
                <div className="flex justify-between gap-2.5 max-[765px]:block">
                  <dt>{row.label}</dt>
                  <dd className="m-0 whitespace-nowrap font-[620] max-[765px]:mt-0.5">{row.value}</dd>
                </div>
                {row.note ? <p className="mt-1 text-[12px] leading-[1.4] text-pine-muted">{row.note}</p> : null}
              </div>
            ))}
          </dl>
        </div>
      ) : null}
    </div>
  );
}
