"use client";

import { useId } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import type { AnalyticsFilters } from "@/lib/analytics/types";
import { useAnalyticsNavigation } from "@/components/analytics/shell/AnalyticsNavigation";
import { benchmarkHref } from "@/components/analytics/shell/url-state";
import { benchmarkShortName } from "@/lib/ui/format";

export type BenchmarkOption = AnalyticsFilters["benchmarks"][number];

/**
 * Benchmark picker (DESIGN_SPEC "Benchmark picker"): a native select beside the Overview
 * shadow card title and in the Performance comparison. Changing it updates every benchmark
 * figure on the page through the URL; it never changes portfolio IRR. The user's default
 * benchmark is omitted from the URL.
 */
export function BenchmarkPicker({
  benchmarks,
  selected,
  defaultCode,
  surface = "panel",
  showProxy = false,
  className = ""
}: {
  benchmarks: readonly BenchmarkOption[];
  /** The code in effect (query.benchmark?.code). */
  selected: string | null;
  /** filters.settings.defaultBenchmarkCode. */
  defaultCode: string | null;
  surface?: "panel" | "pine";
  /** Print "GBP accumulating ETF proxy · VWRP.L" under the select. */
  showProxy?: boolean;
  className?: string;
}) {
  const pathname = usePathname() ?? "/";
  const searchParams = useSearchParams();
  const { navigate } = useAnalyticsNavigation();
  const proxyId = useId();
  const current = benchmarks.find((b) => b.code === selected) ?? null;

  return (
    <div className={className}>
      <label className="sr-only" htmlFor={`${proxyId}-select`}>
        Benchmark
      </label>
      <select
        id={`${proxyId}-select`}
        className={`select ${surface === "pine" ? "border-pine-grid bg-pine-seg text-pine-ink hover:bg-pine-fill" : ""}`}
        value={selected ?? ""}
        aria-describedby={proxyId}
        title={current ? `${current.name}: GBP accumulating ETF proxy ${current.symbol}` : undefined}
        onChange={(event) => {
          const code = event.target.value;
          const option = benchmarks.find((b) => b.code === code);
          navigate(benchmarkHref(pathname, searchParams, code, defaultCode), { label: option ? benchmarkShortName(option.name) : undefined });
        }}
      >
        {selected === null ? <option value="">No benchmark</option> : null}
        {benchmarks.map((b) => (
          <option key={b.code} value={b.code} title={`GBP accumulating ETF proxy · ${b.symbol}`}>
            {benchmarkShortName(b.name)}
          </option>
        ))}
      </select>
      <span id={proxyId} className={showProxy ? "mt-1 block text-legend text-muted" : "sr-only"}>
        {current ? `GBP accumulating ETF proxy · ${current.symbol}` : "No benchmark selected"}
      </span>
    </div>
  );
}
