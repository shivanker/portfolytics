"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { sortRows, type SortAccessor, type SortDirection } from "@/components/analytics/shared/sorting";

/**
 * A locally scrolling, labelled table region (DESIGN_SPEC "Accessibility": constrain scroll
 * to the labelled table region). `maxHeight` pins the header within the scroller (add
 * `has-sticky-head` to the table). Add `pin-first` to pin the identity column on phones.
 */
export function TableScroller({
  label,
  maxHeight,
  className = "",
  overflowCue = false,
  children
}: {
  label: string;
  maxHeight?: number;
  className?: string;
  /** Show a small "More columns →" cue while columns are hidden to the right (UX review item 9). Optional. */
  overflowCue?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const more = useHiddenColumns(ref, overflowCue);
  const region = (
    <div ref={ref} className={`scroll-region ${className}`} role="region" aria-label={label} tabIndex={0} style={maxHeight ? { maxHeight } : undefined}>
      {children}
    </div>
  );
  if (!overflowCue) return region;
  return (
    <>
      <p aria-hidden="true" className={`m-0 px-3 pb-1 text-right text-legend text-muted ${more ? "" : "hidden"}`} data-overflow-cue>
        More columns →
      </p>
      {region}
    </>
  );
}

/** Whether a scroller has columns hidden to its right; tracks resizes and scrolling. */
function useHiddenColumns(ref: RefObject<HTMLDivElement | null>, enabled: boolean): boolean {
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!enabled || !element) return;
    const update = () => setHidden(element.scrollLeft + element.clientWidth < element.scrollWidth - 2);
    update();
    element.addEventListener("scroll", update, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(element);
    if (element.firstElementChild) observer?.observe(element.firstElementChild);
    return () => {
      element.removeEventListener("scroll", update);
      observer?.disconnect();
    };
  }, [ref, enabled]);
  return hidden;
}

/** Column header that sorts: a native button inside the th, with aria-sort. */
export function SortHeader({
  label,
  columnKey,
  sortKey,
  direction,
  onSort,
  align = "right",
  title
}: {
  label: ReactNode;
  columnKey: string;
  sortKey: string | null;
  direction: SortDirection;
  onSort: (key: string) => void;
  align?: "left" | "right";
  /** Explains the sort basis, e.g. "Sorted by GBP equivalent". */
  title?: string;
}) {
  const active = sortKey === columnKey;
  return (
    <th scope="col" aria-sort={active ? (direction === "asc" ? "ascending" : "descending") : "none"} className={align === "left" ? "is-left" : undefined}>
      <button type="button" className="inline-flex min-h-[24px] items-center gap-1 whitespace-nowrap text-inherit" onClick={() => onSort(columnKey)} title={title}>
        {label}
        <span aria-hidden="true" className={active ? "text-ink" : "text-transparent"}>
          {direction === "asc" ? "↑" : "↓"}
        </span>
      </button>
    </th>
  );
}

/**
 * Client-side sorting over server-derived rows. Clicking the active column flips the
 * direction; a new column starts descending (numbers) unless `ascendingFirst` lists it.
 */
export function useSortedRows<T>({
  rows,
  accessors,
  initialKey,
  initialDirection = "desc",
  tieBreak,
  ascendingFirst = []
}: {
  rows: readonly T[];
  accessors: Record<string, SortAccessor<T>>;
  initialKey: string | null;
  initialDirection?: SortDirection;
  tieBreak: (row: T) => string;
  ascendingFirst?: readonly string[];
}) {
  const [sortKey, setSortKey] = useState<string | null>(initialKey);
  const [direction, setDirection] = useState<SortDirection>(initialDirection);
  const sorted = useMemo(
    () => (sortKey && accessors[sortKey] ? sortRows(rows, accessors[sortKey], direction, tieBreak) : rows.slice()),
    [rows, accessors, sortKey, direction, tieBreak]
  );
  function onSort(key: string) {
    if (key === sortKey) setDirection((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSortKey(key);
      setDirection(ascendingFirst.includes(key) ? "asc" : "desc");
    }
  }
  return { sorted, sortKey, direction, onSort, setSortKey, setDirection };
}

/** Disclosure button for an expandable table row (announces its label and state). */
export function ExpandButton({ expanded, onToggle, controls, children }: { expanded: boolean; onToggle: () => void; controls?: string; children: ReactNode }) {
  return (
    <button type="button" aria-expanded={expanded} aria-controls={controls} onClick={onToggle} className="inline-flex min-h-[28px] items-center gap-1.5 text-left font-[650] [@media(pointer:coarse)]:min-h-[44px]">
      <span aria-hidden="true" className={`inline-block text-[10px] transition-transform ${expanded ? "rotate-90" : ""}`}>
        ▶
      </span>
      {children}
    </button>
  );
}
