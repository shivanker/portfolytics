"use client";

import { useLayoutEffect, useState, type ReactNode } from "react";
import { usePopover } from "@/components/analytics/shared/usePopover";

export type InspectorRow = { label: ReactNode; value: ReactNode; strong?: boolean; key?: string };

/** Label/value rows for an inspector or readout. */
export function InspectorRows({ rows, className = "" }: { rows: readonly InspectorRow[]; className?: string }) {
  return (
    <dl className={`grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-compact ${className}`}>
      {rows.map((row, index) => (
        <div key={row.key ?? index} className="contents">
          <dt className="text-muted">{row.label}</dt>
          <dd className={`m-0 text-right tabular-nums ${row.strong ? "font-[650]" : ""}`}>{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Space kept between an open inspector and the viewport edge, in px (DESIGN_SPEC phone gutter). */
const VIEWPORT_MARGIN = 16;

/**
 * Horizontal shift that keeps a panel spanning [left, right] inside a viewport of `width`
 * with `margin` on both sides; a panel wider than the space is pinned to the left margin.
 */
export function clampShift(left: number, right: number, width: number, margin = VIEWPORT_MARGIN): number {
  if (right - left > width - 2 * margin) return margin - left;
  if (right > width - margin) return width - margin - right;
  if (left < margin) return margin - left;
  return 0;
}

/**
 * A definition or detail inspector (DESIGN_SPEC "Figure frame and inspector", UX review
 * item 5): an 18px ⓘ with a 44px hit area that opens a labelled dialog with the figure's
 * components, dates and basis. On desktop the dialog is a popover shifted to stay inside
 * the viewport; on phones (≤640px) it is a bottom sheet with 15–16px side margins. Either
 * way it has a Close button, takes focus when it opens, scrolls vertically when long, and
 * returns focus to the ⓘ when closed by Close, Escape or the ⓘ itself. An outside click
 * closes it too.
 */
export function InspectorButton({
  label,
  title,
  rows = [],
  children,
  align = "left",
  surface = "panel",
  buttonText
}: {
  /** Accessible name, e.g. "How portfolio value is made up". */
  label: string;
  title?: ReactNode;
  rows?: readonly InspectorRow[];
  children?: ReactNode;
  align?: "left" | "right";
  surface?: "panel" | "pine";
  /** Visible text instead of the ⓘ glyph. */
  buttonText?: ReactNode;
}) {
  const { containerRef, open, panelId, toggle, close, triggerProps, triggerRef, panelRef } = usePopover();
  const [shift, setShift] = useState(0);
  const glyphTone = surface === "pine" ? "border-pine-grid text-pine-muted hover:text-pine-ink" : "border-line text-muted hover:text-ink";

  // Focus moves into the dialog as it opens; on desktop the popover shifts back inside the viewport.
  useLayoutEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    if (!panel) return;
    panel.focus({ preventScroll: true });
    const measure = () => {
      if (window.matchMedia?.("(max-width: 640px)").matches) return setShift(0);
      panel.style.transform = "none";
      const rect = panel.getBoundingClientRect();
      panel.style.transform = "";
      setShift(clampShift(rect.left, rect.right, document.documentElement.clientWidth || window.innerWidth));
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [open, panelRef]);

  return (
    <span className="relative inline-block align-middle" ref={containerRef}>
      <button
        type="button"
        ref={triggerRef}
        aria-label={buttonText ? undefined : label}
        {...triggerProps}
        onClick={toggle}
        className={
          buttonText
            ? `text-action text-legend ${surface === "pine" ? "text-pine-muted" : "text-muted"}`
            : `relative inline-grid h-[18px] w-[18px] place-items-center rounded-full border text-[11px] leading-none before:absolute before:-inset-[13px] before:content-[''] ${glyphTone}`
        }
      >
        {buttonText ?? <span aria-hidden="true">i</span>}
      </button>
      {open ? (
        <>
          <span aria-hidden="true" className="inspector-backdrop" onClick={() => close("dismiss", true)} />
          <div
            id={panelId}
            ref={panelRef}
            role="dialog"
            aria-label={label}
            tabIndex={-1}
            className={`popover inspector-panel text-left font-normal tracking-normal focus-visible:outline-offset-[-2px] ${align === "right" ? "right-0" : "left-0"}`}
            style={shift ? { transform: `translateX(${shift}px)` } : undefined}
          >
            <div className="mb-2 flex items-start justify-between gap-3">
              {title ? <p className="pt-[3px] text-compact font-[650]">{title}</p> : <span />}
              <button type="button" className="inspector-close" onClick={() => close("dismiss", true)}>
                Close<span className="sr-only"> {label}</span>
              </button>
            </div>
            {rows.length ? <InspectorRows rows={rows} /> : null}
            {children ? <div className="mt-2 text-legend text-muted">{children}</div> : null}
          </div>
        </>
      ) : null}
    </span>
  );
}
