import type { ReactNode } from "react";
import Link from "next/link";
import type { DecimalString } from "@/lib/analytics/types";
import { cssVar, type ColorToken } from "@/lib/ui/tokens";
import { formatGbp, formatWeight, moneyTone, toChartNumber, toneClass } from "@/lib/ui/format";
import { EstimatedMark } from "@/components/analytics/shared/states";

export type MixItem = {
  key: string;
  label: string;
  /** Share of the total; null when the total is incomplete (weight unknown). */
  weight: number | null;
  value?: DecimalString | null;
  color: ColorToken;
  href?: string;
};

/**
 * The compact 100% mix bar (DESIGN_SPEC "Allocation at a glance"): one horizontal stack.
 * Decorative: always pair it with <MixList>, which carries labels, values and weights.
 */
export function MixBar({ items, className = "" }: { items: readonly MixItem[]; className?: string }) {
  const known = items.filter((i) => i.weight !== null && i.weight > 0);
  if (!known.length) return null;
  return (
    <div aria-hidden="true" className={`my-2.5 mb-[15px] flex h-6 gap-0.5 overflow-hidden rounded ${className}`}>
      {known.map((item) => (
        <span
          key={item.key}
          className="h-full"
          style={{ flex: `${item.weight} 1 0%`, background: cssVar(item.color) }}
          title={`${item.label} ${formatWeight(item.weight)}${item.value ? ` · ${formatGbp(item.value)}` : ""}`}
        />
      ))}
    </div>
  );
}

/**
 * The labelled list under a mix bar: swatch, label, weight and (with `showValues`) whole pounds
 * in muted type (DESIGN_SPEC "Allocation at a glance": directly labelled pounds and weight).
 * On phones the name may wrap and the pounds sit beneath the bold, right-aligned weight.
 */
export function MixList({ items, showValues = false, label }: { items: readonly MixItem[]; showValues?: boolean; label?: string }) {
  return (
    <ul className="ruled-list" aria-label={label}>
      {items.map((item) => (
        <li key={item.key}>
          <span className="inline-flex min-w-0 items-center gap-2">
            <i aria-hidden="true" className="swatch flex-none" style={{ background: cssVar(item.color) }} />
            {item.href ? (
              <Link href={item.href} className="row-link">
                {item.label}
              </Link>
            ) : (
              <span>{item.label}</span>
            )}
          </span>
          <span className="flex flex-none items-baseline gap-3 whitespace-nowrap max-sm:flex-col-reverse max-sm:items-end max-sm:gap-0">
            {showValues && item.value ? <span className="text-muted max-sm:text-legend">{formatGbp(item.value)}</span> : null}
            <strong className="font-strong">{item.weight === null ? <span className="font-normal text-muted">weight unknown</span> : formatWeight(item.weight)}</strong>
          </span>
        </li>
      ))}
    </ul>
  );
}

export type PairedBarRow = { key: string; label: ReactNode; value: DecimalString | null; color: ColorToken; note?: ReactNode };

/**
 * Two or more bars on a shared zero and common maximum (DESIGN_SPEC "The shadow portfolio"):
 * direct row labels act as the legend and the final values are printed.
 */
export function PairedBars({ rows }: { rows: readonly PairedBarRow[] }) {
  const numbers = rows.map((r) => Math.max(0, toChartNumber(r.value) ?? 0));
  const max = Math.max(...numbers, 0);
  return (
    <div>
      {rows.map((row, i) => (
        <div key={row.key} className="my-3">
          <div className="mb-1 flex items-center justify-between gap-3 text-compact">
            <span>{row.label}</span>
            <strong className="font-strong">{row.value === null ? "—" : formatGbp(row.value)}</strong>
          </div>
          <div className="h-2 overflow-hidden rounded-sm bg-rail">
            <i className="block h-full" style={{ width: max > 0 ? `${(numbers[i] / max) * 100}%` : "0%", background: cssVar(row.color) }} />
          </div>
          {row.note ? <p className="mt-1 text-legend text-muted">{row.note}</p> : null}
        </div>
      ))}
    </div>
  );
}

/** 0–100% share bars (concentration's largest 1, 5 and 10). */
export function ShareBars({ rows, color = "actual" }: { rows: ReadonlyArray<{ key: string; label: ReactNode; weight: number | null }>; color?: ColorToken }) {
  return (
    <div>
      {rows.map((row) => (
        <div key={row.key} className="my-3">
          <div className="mb-1 flex items-center justify-between gap-3 text-compact">
            <span>{row.label}</span>
            <strong className="font-strong">{formatWeight(row.weight)}</strong>
          </div>
          <div className="h-2 overflow-hidden rounded-sm bg-rail">
            <i className="block h-full" style={{ width: `${Math.max(0, Math.min(1, row.weight ?? 0)) * 100}%`, background: cssVar(color) }} />
          </div>
        </div>
      ))}
    </div>
  );
}

export type RankedItem = {
  key: string;
  name: string;
  symbol?: string | null;
  href?: string;
  amount: DecimalString;
  estimated?: boolean;
  /** An <InspectorButton> with the amount's components. */
  inspector?: ReactNode;
};

/** One ranked row: name link, symbol, signed £ with tone (and an optional inspector). */
export function RankedListItem({ item }: { item: RankedItem }) {
  return (
    <li>
      <span className="min-w-0">
        {item.href ? (
          <Link href={item.href} className="row-link">
            {item.name}
          </Link>
        ) : (
          item.name
        )}{" "}
        {item.symbol ? <small className="text-legend text-muted">{item.symbol}</small> : null}
      </span>
      <span className="flex items-center gap-1.5 whitespace-nowrap">
        {item.inspector}
        <strong className={`font-strong ${toneClass(moneyTone(item.amount))}`}>{formatGbp(item.amount, { signed: true })}</strong>
        {item.estimated ? <EstimatedMark label="" /> : null}
      </span>
    </li>
  );
}

/** A ranked list of signed amounts (top movers). `notes` render as extra muted rows. */
export function RankedList({ items, label, notes = [] }: { items: readonly RankedItem[]; label?: string; notes?: readonly ReactNode[] }) {
  return (
    <ul className="ruled-list" aria-label={label}>
      {items.map((item) => (
        <RankedListItem key={item.key} item={item} />
      ))}
      {notes.map((note, i) => (
        <li key={`note-${i}`} className="text-compact text-muted">
          {note}
        </li>
      ))}
    </ul>
  );
}
