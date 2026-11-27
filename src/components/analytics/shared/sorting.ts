/**
 * Table sorting (DESIGN_SPEC "Positions"): sort on underlying numbers, unknowns last in
 * both directions, ties broken by identity. Pure. Decimal-string columns compare with
 * Decimal, never through floats.
 */
import { Decimal } from "@/lib/decimal";

export type SortDirection = "asc" | "desc";
export type SortValue = number | string | Decimal | null | undefined;

/** The value a column sorts on. Wrap decimal strings with `decimalKey` so they compare exactly. */
export type SortAccessor<T> = (row: T) => SortValue;

/** A decimal string as an exact sort key (null for unknown). */
export function decimalKey(value: string | null | undefined): Decimal | null {
  if (value === null || value === undefined || value === "") return null;
  try {
    return new Decimal(value);
  } catch {
    return null;
  }
}

function isUnknown(v: SortValue): boolean {
  return v === null || v === undefined || (typeof v === "number" && !Number.isFinite(v));
}

function compareKnown(a: Exclude<SortValue, null | undefined>, b: Exclude<SortValue, null | undefined>): number {
  if (Decimal.isDecimal(a) && Decimal.isDecimal(b)) return (a as Decimal).comparedTo(b as Decimal);
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b), "en-GB", { sensitivity: "base", numeric: true });
}

export function sortRows<T>(rows: readonly T[], accessor: SortAccessor<T>, direction: SortDirection, tieBreak: (row: T) => string): T[] {
  return rows
    .map((row, index) => ({ row, index, value: accessor(row) }))
    .sort((x, y) => {
      const xu = isUnknown(x.value);
      const yu = isUnknown(y.value);
      if (xu !== yu) return xu ? 1 : -1; // unknowns last in both directions
      if (!xu && !yu) {
        const c = compareKnown(x.value as Exclude<SortValue, null | undefined>, y.value as Exclude<SortValue, null | undefined>);
        if (c !== 0) return direction === "asc" ? c : -c;
      }
      const t = tieBreak(x.row).localeCompare(tieBreak(y.row), "en-GB", { sensitivity: "base", numeric: true });
      return t !== 0 ? t : x.index - y.index;
    })
    .map((entry) => entry.row);
}

