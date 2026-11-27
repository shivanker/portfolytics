"use client";

import { useId, useState } from "react";
import { usePathname } from "next/navigation";
import type { Dimension } from "@/lib/analytics/types";
import { useAnalyticsNavigation } from "@/components/analytics/shell/AnalyticsNavigation";
import { hrefWith, withLocalParam } from "@/components/analytics/shell/url-state";
import { DEFAULT_DIMENSION, DIMENSION_OPTIONS, dimensionLabel, parseDimension, type ColourMode } from "@/components/analytics/diversification/dimensions";
import { useDiversificationState } from "@/components/analytics/diversification/DiversificationState";

/** The href for another dimension: keeps every other parameter, drops the stale selection. */
export function dimensionHref(pathname: string, search: string, dimension: Dimension): string {
  let params = withLocalParam(new URLSearchParams(search), "dimension", dimension === DEFAULT_DIMENSION ? null : dimension);
  params = withLocalParam(params, "slice", null);
  return hrefWith(pathname, params);
}

/**
 * The dimension selector (DESIGN_SPEC "Breakdown": the same selector drives the map, the
 * breakdown and the history). The server reads `dimension`, so a change navigates inside
 * a transition; the old figures stay visible, labelled, until the new ones arrive.
 */
export function DimensionSelect({ value }: { value: Dimension }) {
  const id = useId();
  const pathname = usePathname() ?? "/diversification";
  const { navigate } = useAnalyticsNavigation();
  const [shown, setShown] = useState(value);
  const [previous, setPrevious] = useState(value);
  if (previous !== value) {
    setPrevious(value);
    setShown(value);
  }
  return (
    <span className="inline-flex">
      <label htmlFor={id} className="sr-only">
        Group by
      </label>
      <select
        id={id}
        className="select min-w-[150px] max-sm:w-full"
        value={shown}
        onChange={(event) => {
          const next = parseDimension(event.target.value);
          setShown(next);
          const search = typeof window === "undefined" ? "" : window.location.search;
          navigate(dimensionHref(pathname, search, next), { replace: true, label: `${dimensionLabel(next)} view` });
        }}
      >
        {DIMENSION_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </span>
  );
}

const COLOUR_OPTIONS: ReadonlyArray<{ value: ColourMode; label: string }> = [
  { value: "category", label: "Category colour" },
  { value: "return", label: "Return colour" }
];

/** Category colour or period-return colour for the tiles (client-only state). */
export function ColourSelect() {
  const id = useId();
  const { colour, setColour } = useDiversificationState();
  return (
    <span className="inline-flex">
      <label htmlFor={id} className="sr-only">
        Tile colour
      </label>
      <select id={id} className="select max-sm:w-full" value={colour} onChange={(event) => setColour(event.target.value === "return" ? "return" : "category")}>
        {COLOUR_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </span>
  );
}
