import { useId, type ReactNode } from "react";
import type { PointQuality, SectionError } from "@/lib/analytics/types";
import { Panel, PanelHeader, type PanelVariant } from "@/components/analytics/shared/Panel";
import { EmptyState, LoadingState, QualityTag, SectionErrorState } from "@/components/analytics/shared/states";
import { ViewFigures, type FigureTableData } from "@/components/analytics/shared/ViewFigures";

export type FigureStatus = "ready" | "loading" | "empty" | "error";

/** The error a page DTO reports for one section, if any (`errors[].section` is the DTO key). */
export function sectionError(errors: readonly SectionError[] | undefined, section: string): SectionError | null {
  return errors?.find((error) => error.section === section) ?? null;
}

/**
 * The common frame for every figure (DESIGN_SPEC "Behaviour shared by every figure" and
 * "Figure frame and inspector"): panel, h2 and subtitle, actions, the state matrix
 * (loading, empty, error), a quality tag, the figure region named by its question with a
 * one-sentence summary, and the "View figures" table alternative.
 *
 * Server component. Interactive figures inside it are client components.
 */
export function FigureFrame({
  title,
  subtitle,
  question,
  summary,
  actions,
  status = "ready",
  error = null,
  errorName,
  empty,
  quality,
  figures,
  footer,
  variant = "default",
  bare = false,
  className = "",
  children
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  /** The question the figure answers; becomes the figure region's accessible name. */
  question: string;
  /** One sentence describing what the figure shows, read after the name. */
  summary?: string;
  actions?: ReactNode;
  status?: FigureStatus;
  error?: SectionError | null;
  /** Lower-case name for "Couldn’t load …"; defaults to the title when it is a string. */
  errorName?: string;
  /** Content for the empty state (defaults to a plain "Nothing to show for this period"). */
  empty?: ReactNode;
  quality?: PointQuality | null;
  figures?: FigureTableData | null;
  /** Notes under the figure (and under "View figures"). */
  footer?: ReactNode;
  variant?: PanelVariant;
  /** Render without the panel (e.g. the chart half of the pine lead). */
  bare?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  const titleId = useId();
  const summaryId = useId();
  const effective: FigureStatus = error ? "error" : status;
  const surface = variant === "pine" ? "pine" : "panel";

  const body =
    effective === "error" ? (
      <SectionErrorState name={errorName ?? (typeof title === "string" ? title.toLowerCase() : "this section")} error={error} surface={surface} />
    ) : effective === "loading" ? (
      <LoadingState label={errorName ?? (typeof title === "string" ? title.toLowerCase() : "this section")} />
    ) : effective === "empty" ? (
      typeof empty === "string" || empty === undefined ? (
        <EmptyState surface={surface}>{empty ?? "Nothing to show for this period."}</EmptyState>
      ) : (
        empty
      )
    ) : (
      <div role="group" aria-label={question} aria-describedby={summary ? summaryId : undefined}>
        {summary ? (
          <p id={summaryId} className="sr-only">
            {summary}
          </p>
        ) : null}
        {children}
      </div>
    );

  const content = (
    <>
      <PanelHeader
        title={title}
        titleId={titleId}
        subtitle={subtitle}
        actions={
          actions || (quality && quality !== "MARKET") ? (
            <>
              {effective === "ready" ? <QualityTag quality={quality} /> : null}
              {actions}
            </>
          ) : undefined
        }
      />
      <div aria-busy={effective === "loading" || undefined}>{body}</div>
      {effective === "ready" && figures ? <ViewFigures data={figures} /> : null}
      {effective === "ready" && footer ? <div className="text-sub mt-2.5">{footer}</div> : null}
    </>
  );

  if (bare) {
    return (
      <section aria-labelledby={titleId} className={`min-w-0 ${className}`}>
        {content}
      </section>
    );
  }
  return (
    <Panel variant={variant} aria-labelledby={titleId} className={className}>
      {content}
    </Panel>
  );
}
