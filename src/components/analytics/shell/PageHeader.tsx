import type { ReactNode } from "react";
import type { ResolvedQuery, TrustSummary } from "@/lib/analytics/types";
import { periodLabel } from "@/components/analytics/shell/period";
import { formatDateRange, formatInstant, formatLocalDate } from "@/lib/ui/format";

type Valuation = TrustSummary["valuation"];

/** The right-hand indicator: valuation basis, latest valuation date and base currency. */
export function ValuationIndicator({ valuation, baseCurrency }: { valuation: Valuation | null; baseCurrency: string }) {
  const state = valuation?.state ?? "NOT_BUILT";
  const date = valuation?.valuationDate ? formatLocalDate(valuation.valuationDate) : null;
  const dot =
    state === "CURRENT" ? "bg-teal" : state === "UPDATING" ? "bg-teal animate-pulse" : state === "FAILED" ? "bg-berry" : "bg-gold";
  const text =
    state === "CURRENT"
      ? `Daily valuations to ${date} · ${baseCurrency}`
      : state === "UPDATING"
        ? `Updating valuations${date ? ` · showing ${date}` : ""} · ${baseCurrency}`
        : state === "STALE"
          ? `Valuation from ${date ?? "an earlier date"} · ${baseCurrency}`
          : state === "FAILED"
            ? `Last valuation failed${date ? ` · showing ${date}` : ""} · ${baseCurrency}`
            : `Valuation not built yet · ${baseCurrency}`;
  return (
    <p className="flex items-center gap-[7px] text-legend text-muted" title={valuation?.builtAt ? `Built ${formatInstant(valuation.builtAt)}` : undefined}>
      <span aria-hidden="true" className={`inline-block h-[7px] w-[7px] flex-none rounded-full ${dot}`} />
      {text}
    </p>
  );
}

/** "17 Aug 2020 – 20 Nov 2026 · Since inception". */
export function periodSubtitle(query: Pick<ResolvedQuery, "period">): string {
  return `${formatDateRange(query.period.start, query.period.end)} · ${periodLabel(query.period)}`;
}

/**
 * Page title row (DESIGN_SPEC "Routes and controls"): one h1, the inclusive date range and
 * period, and the valuation indicator. `breadcrumb` renders above the title (holding
 * detail's back link); `subtitle` replaces the generated range text.
 */
export function PageHeader({
  title,
  query,
  valuation,
  breadcrumb,
  subtitle,
  aside
}: {
  title: ReactNode;
  query: ResolvedQuery;
  valuation: Valuation | null;
  breadcrumb?: ReactNode;
  subtitle?: ReactNode;
  /** Extra content under the indicator (e.g. a demo-data tag). */
  aside?: ReactNode;
}) {
  return (
    <div className="mb-[22px] mt-8 flex items-end justify-between gap-5 max-sm:mb-3.5 max-sm:mt-5 max-sm:flex-col max-sm:items-start max-sm:gap-1 laptop:mt-8">
      <div className="min-w-0">
        {breadcrumb ? <div className="mb-[7px] text-legend text-muted">{breadcrumb}</div> : null}
        <h1 className="text-title text-ink max-sm:text-[36px] max-sm:leading-[1.08]">{title}</h1>
        <p className="mt-[7px] text-body text-muted max-sm:mt-[5px] max-sm:text-legend">{subtitle ?? periodSubtitle(query)}</p>
      </div>
      <div className="flex flex-col items-end gap-1 max-sm:hidden">
        <ValuationIndicator valuation={valuation} baseCurrency={query.baseCurrency} />
        {aside}
      </div>
    </div>
  );
}
