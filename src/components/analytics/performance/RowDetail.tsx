"use client";

import { useCallback, useState, type ReactNode } from "react";

/**
 * Inline row inspectors for tables inside a scrolling region, where a popover would be
 * clipped: an ⓘ disclosure button on the row and a full-width detail row beneath it with the
 * exact figures. Keyboard and screen-reader friendly (aria-expanded, aria-controls).
 */
export function useOpenRows() {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = useCallback((key: string) => {
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  return { isOpen: (key: string) => open.has(key), toggle };
}

/**
 * The ⓘ that opens a row's exact figures. Inline (default) it draws an 18px glyph with a 44px
 * hit area that can overlap neighbours; `cell` makes the button itself a 44px square, for a
 * cell of its own beside an expander (UX review item 11).
 */
export function RowDetailButton({ label, open, onToggle, controls, cell = false }: { label: string; open: boolean; onToggle: () => void; controls: string; cell?: boolean }) {
  const glyph = `inline-grid h-[18px] w-[18px] flex-none place-items-center rounded-full border text-[11px] font-normal leading-none ${
    open ? "border-ink bg-ink text-white" : "border-line text-muted group-hover:text-ink hover:text-ink"
  }`;
  if (cell) {
    return (
      <button
        type="button"
        aria-label={label}
        aria-expanded={open}
        aria-controls={open ? controls : undefined}
        onClick={onToggle}
        className="group inline-grid h-11 w-11 place-items-center rounded-md focus-visible:outline-offset-[-2px]"
      >
        <span aria-hidden="true" className={glyph}>
          i
        </span>
      </button>
    );
  }
  return (
    <button
      type="button"
      aria-label={label}
      aria-expanded={open}
      aria-controls={open ? controls : undefined}
      onClick={onToggle}
      className={`relative before:absolute before:-inset-[13px] before:content-[''] ${glyph}`}
    >
      <span aria-hidden="true">i</span>
    </button>
  );
}

export type DetailItem = { key: string; label: ReactNode; value: ReactNode; strong?: boolean };

/** The detail row: label/value pairs that wrap across the table width, then notes. */
export function RowDetail({ id, colSpan, title, items, children }: { id: string; colSpan: number; title: ReactNode; items: readonly DetailItem[]; children?: ReactNode }) {
  return (
    <tr id={id} className="bg-paper">
      {/* Not the pinned identity cell on phones: the detail keeps itself in view as the table scrolls. */}
      <td colSpan={colSpan} className="!whitespace-normal !text-left max-sm:!static max-sm:!max-w-none max-sm:!bg-paper">
        <div className="max-sm:sticky max-sm:left-3 max-sm:max-w-[calc(100vw-64px)]">
          <p className="text-compact font-[650] text-ink">{title}</p>
          <dl className="m-0 mt-1.5 grid grid-cols-[repeat(auto-fill,minmax(205px,1fr))] gap-x-6 gap-y-1 text-compact">
            {items.map((item) => (
              <div key={item.key} className="flex justify-between gap-3 border-b border-list-rule py-0.5">
                <dt className="text-muted">{item.label}</dt>
                <dd className={`m-0 tabular-nums ${item.strong ? "font-[650]" : ""}`}>{item.value}</dd>
              </div>
            ))}
          </dl>
          {children ? <p className="mt-1.5 max-w-[760px] text-legend text-muted">{children}</p> : null}
        </div>
      </td>
    </tr>
  );
}
