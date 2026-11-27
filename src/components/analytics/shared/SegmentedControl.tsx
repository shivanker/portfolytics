"use client";

import { useCallback } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { hrefWith, withLocalParam } from "@/components/analytics/shell/url-state";

export type SegmentOption<V extends string> = { value: V; label: string };

/**
 * Mutually exclusive mode buttons (chart modes, status tabs): native buttons with
 * aria-pressed in a labelled group. On the pine surface it uses the pine variant
 * automatically (inside an `.on-pine` ancestor).
 */
export function SegmentedControl<V extends string>({
  label,
  options,
  value,
  onChange,
  className = ""
}: {
  label: string;
  options: readonly SegmentOption<V>[];
  value: V;
  onChange: (value: V) => void;
  className?: string;
}) {
  return (
    <div role="group" aria-label={label} className={`seg ${className}`}>
      {options.map((option) => (
        <button key={option.value} type="button" className="seg-item" aria-pressed={option.value === value} onClick={() => onChange(option.value)}>
          {option.label}
        </button>
      ))}
    </div>
  );
}

/**
 * A page-local URL parameter (chart mode, sort, grouping) that updates the address bar
 * without a server round trip (Next syncs `history.replaceState` with useSearchParams).
 * The default value is omitted from the URL. A direct link reproduces the view.
 */
export function useLocalParam<V extends string>(key: string, fallback: V, allowed: readonly V[]): [V, (value: V) => void] {
  const pathname = usePathname() ?? "/";
  const searchParams = useSearchParams();
  const raw = searchParams.get(key);
  const value = raw !== null && (allowed as readonly string[]).includes(raw) ? (raw as V) : fallback;
  const setValue = useCallback(
    (next: V) => {
      const params = withLocalParam(searchParams, key, next === fallback ? null : next);
      window.history.replaceState(null, "", hrefWith(pathname, params));
    },
    [pathname, searchParams, key, fallback]
  );
  return [value, setValue];
}
