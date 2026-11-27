import type { ReactNode } from "react";
import Link from "next/link";
import type { PointQuality, SectionError } from "@/lib/analytics/types";
import { formatInstant } from "@/lib/ui/format";
import { RetryButton } from "@/components/analytics/shared/RetryButton";

/** 2–3 muted baselines that keep a section's dimensions while it loads. Decorative. */
export function Skeleton({ lines = 3, height = 160 }: { lines?: 2 | 3; height?: number }) {
  const widths = ["92%", "74%", "56%"].slice(0, lines);
  return (
    <div aria-hidden="true" className="flex flex-col justify-end gap-3" style={{ minHeight: height }}>
      {widths.map((width) => (
        <span key={width} className="skeleton-line" style={{ width }} />
      ))}
    </div>
  );
}

/** Skeleton plus one polite announcement naming what is loading. */
export function LoadingState({ label, height }: { label: string; height?: number }) {
  return (
    <div>
      <p role="status" className="sr-only">
        Loading {label}…
      </p>
      <Skeleton height={height} />
    </div>
  );
}

/** A known-empty section: a short statement and optional actions. Never an empty axis grid. */
export function EmptyState({
  title,
  children,
  actions,
  surface = "panel",
  className = ""
}: {
  title?: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  surface?: "panel" | "pine";
  className?: string;
}) {
  const tone = surface === "pine" ? "border-pine-grid text-pine-muted" : "border-line text-muted";
  return (
    <div className={`rounded-md border border-dashed px-4 py-6 text-center ${tone} ${className}`}>
      {title ? <p className={`font-[600] ${surface === "pine" ? "text-pine-ink" : "text-ink"}`}>{title}</p> : null}
      {children ? <div className="mt-1 text-compact">{children}</div> : null}
      {actions ? <div className="mt-3 flex flex-wrap justify-center gap-2">{actions}</div> : null}
    </div>
  );
}

/**
 * A failed section (DESIGN_SPEC "Error"): "Couldn’t load portfolio growth", the time of any
 * earlier result, and Retry. Independent sections and navigation keep working.
 */
export function SectionErrorState({
  name,
  error,
  retry = true,
  surface = "panel"
}: {
  /** Lower-case section name: "portfolio growth". */
  name: string;
  error?: Pick<SectionError, "message" | "lastSuccessfulAt"> | null;
  retry?: boolean;
  surface?: "panel" | "pine";
}) {
  return (
    <div
      role="status"
      className={`rounded-md border px-4 py-5 ${surface === "pine" ? "border-pine-grid text-pine-ink" : "border-line bg-paper text-ink"}`}
    >
      <p className="font-[620]">Couldn’t load {name}</p>
      {error?.message ? <p className={`mt-1 text-compact ${surface === "pine" ? "text-pine-muted" : "text-muted"}`}>{error.message}</p> : null}
      <p className={`mt-1 text-legend ${surface === "pine" ? "text-pine-muted" : "text-muted"}`}>
        {error?.lastSuccessfulAt ? <>Last successful result {formatInstant(error.lastSuccessfulAt)}.</> : "No earlier result is available."}
      </p>
      {retry ? (
        <div className="mt-3">
          <RetryButton />
        </div>
      ) : null}
    </div>
  );
}

/** Quality label for an aggregate or a section (MARKET renders nothing). */
export function QualityTag({ quality, className = "" }: { quality: PointQuality | null | undefined; className?: string }) {
  if (!quality || quality === "MARKET") return null;
  const estimated = quality === "ESTIMATED";
  return (
    <span
      className={`inline-flex items-center gap-1 rounded border px-1.5 py-px text-[11px] font-[600] ${
        estimated ? "border-estimated/50 text-estimated" : "border-berry/50 text-berry"
      } ${className}`}
    >
      <span aria-hidden="true">{estimated ? "≈" : "!"}</span>
      {estimated ? "Includes estimated prices" : "Incomplete: some holdings unpriced"}
    </span>
  );
}

/** Small "≈ Estimated" marker next to a figure. */
export function EstimatedMark({ label = "Estimated" }: { label?: string }) {
  return (
    <span className="ml-1 whitespace-nowrap text-[11px] font-[600] text-estimated" title="Uses an estimated price">
      ≈ {label}
    </span>
  );
}

/** "Add transactions to see your portfolio" with Imports and Settings actions. */
export function EmptyLedgerState() {
  return (
    <EmptyState
      title="Add transactions to see your portfolio"
      actions={
        <>
          <Link href="/imports" className="btn btn-solid">
            Import transactions
          </Link>
          <Link href="/settings" className="btn">
            Connect a broker in Settings
          </Link>
        </>
      }
    >
      Portfolytics builds every figure from your ledger. Import a CSV or connect SnapTrade to start.
    </EmptyState>
  );
}
