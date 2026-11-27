"use client";

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import type { PeriodRow } from "@/lib/analytics/types";
import { hrefWith, withLocalParam } from "@/components/analytics/shell/url-state";
import { expandFor, parseExpanded, serializeExpanded, toggleExpanded, type PeriodTarget } from "@/components/analytics/performance/logic";

/** The page-local parameter holding expanded years ("years=2026,2024"). */
export const EXPANDED_PARAM = "years";

type SelectionValue = {
  /** Expanded year keys ("2026"). */
  expanded: readonly string[];
  toggle: (year: string) => void;
  /** Expand the target's year and move focus to its row (year bar or heatmap cell). */
  select: (target: PeriodTarget) => void;
  /** A focus request the period table has not served yet. */
  pending: (PeriodTarget & { seq: number }) | null;
  clearPending: (seq: number) => void;
  /** The most recent selection, highlighted in the table. */
  selected: PeriodTarget | null;
};

const SelectionContext = createContext<SelectionValue | null>(null);

/**
 * Cross-selection between the calendar-year bars, the monthly heatmap and the period table
 * (DESIGN_SPEC "IRR by calendar year", "Monthly returns"): selecting a bar or a cell expands
 * the matching year and focuses its row. Expansion is a page-local URL parameter written
 * with `history.replaceState`, so a direct link reproduces it without a server round trip.
 */
export function PerformanceSelectionProvider({ rows, children }: { rows: readonly Pick<PeriodRow, "start">[]; children: ReactNode }) {
  const pathname = usePathname() ?? "/performance";
  const searchParams = useSearchParams();
  const [expanded, setExpanded] = useState<string[]>(() => parseExpanded(searchParams.get(EXPANDED_PARAM), rows));
  const [pending, setPending] = useState<SelectionValue["pending"]>(null);
  const [selected, setSelected] = useState<PeriodTarget | null>(null);

  const write = useCallback(
    (next: string[]) => {
      setExpanded(next);
      if (typeof window === "undefined") return;
      const params = withLocalParam(new URLSearchParams(window.location.search || searchParams.toString()), EXPANDED_PARAM, serializeExpanded(next));
      window.history.replaceState(null, "", hrefWith(pathname, params));
    },
    [pathname, searchParams]
  );

  const toggle = useCallback((year: string) => write(toggleExpanded(expanded, year)), [expanded, write]);
  const select = useCallback(
    (target: PeriodTarget) => {
      write(expandFor(expanded, target));
      setSelected(target);
      setPending((p) => ({ ...target, seq: (p?.seq ?? 0) + 1 }));
    },
    [expanded, write]
  );
  const clearPending = useCallback((seq: number) => setPending((p) => (p && p.seq === seq ? null : p)), []);

  const value = useMemo(() => ({ expanded, toggle, select, pending, clearPending, selected }), [expanded, toggle, select, pending, clearPending, selected]);
  return <SelectionContext.Provider value={value}>{children}</SelectionContext.Provider>;
}

/** Outside the provider (isolated tests) selection is local and inert. */
const FALLBACK: SelectionValue = { expanded: [], toggle: () => {}, select: () => {}, pending: null, clearPending: () => {}, selected: null };

export function usePerformanceSelection(): SelectionValue {
  return useContext(SelectionContext) ?? FALLBACK;
}
