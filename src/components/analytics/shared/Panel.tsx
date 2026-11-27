import type { ReactNode } from "react";

export type PanelVariant = "default" | "wash" | "flush" | "pine";

const VARIANT_CLASS: Record<PanelVariant, string> = {
  default: "panel",
  wash: "panel panel-wash",
  flush: "panel-flush",
  pine: "panel-pine on-pine"
};

/**
 * A white panel (12px radius, ruled border, responsive padding), the wash variant for
 * contextual panels, the flush variant for full-bleed tables, or the pine chart surface.
 */
export function Panel({
  variant = "default",
  as: Tag = "section",
  className = "",
  children,
  ...rest
}: {
  variant?: PanelVariant;
  as?: "section" | "div" | "article";
  className?: string;
  children: ReactNode;
  id?: string;
  "aria-labelledby"?: string;
  "aria-label"?: string;
  "aria-busy"?: boolean;
}) {
  return (
    <Tag className={`${VARIANT_CLASS[variant]} ${className}`} {...rest}>
      {children}
    </Tag>
  );
}

/**
 * Panel heading row: h2 with an optional one-line subtitle, and actions (a link, a select,
 * a segmented control) on the right that wrap below on narrow widths.
 */
export function PanelHeader({
  title,
  subtitle,
  actions,
  titleId,
  className = "",
  level = 2
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  titleId?: string;
  className?: string;
  level?: 2 | 3;
}) {
  const Heading = level === 2 ? "h2" : "h3";
  return (
    <div className={`mb-[15px] flex flex-wrap items-start justify-between gap-3 max-sm:mb-3 ${className}`}>
      <div className="min-w-0">
        <Heading id={titleId} className={level === 2 ? "text-section max-sm:text-section-phone" : "text-[15px] font-heavy tracking-[-0.012em]"}>
          {title}
        </Heading>
        {subtitle ? <p className="text-sub mt-1">{subtitle}</p> : null}
      </div>
      {actions ? <div className="flex max-w-full flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}
