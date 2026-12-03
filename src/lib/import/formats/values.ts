/**
 * Small helpers the CSV formats share: reading a CSV with line numbers, strict number and time
 * parsing (never a float), and the occurrence key that keeps two identical rows of one file apart
 * without depending on where they sit in the file.
 */
import { parse, type Options } from "csv-parse/sync";
import { Decimal } from "@/lib/decimal";
import { identityFacts } from "@/lib/ledger/dedup";
import type { CanonicalTransaction } from "@/lib/ledger/types";
import { MAX_FILE_LINES } from "@/lib/import/limits";
import { StatementFormatError } from "./types";

export type CsvLine = { line: number; cells: string[] };

/**
 * A CSV file as its header and its data rows, each with the line it starts on. The parser stops
 * one record past `MAX_FILE_LINES`, a second defence behind the upload's line count (review 2,
 * finding 1); each record keeps only its cells and its line, not csv-parse's per-record `info`.
 */
export function readCsv(content: string): { header: string[]; rows: CsvLine[] } {
  let records: CsvLine[];
  try {
    const options: Options<CsvLine, string[]> = {
      bom: true,
      skip_empty_lines: true,
      relax_column_count: true,
      to: MAX_FILE_LINES + 1,
      on_record: (record, context) => ({ line: context.lines, cells: record.map((cell) => cell.trim()) })
    };
    // csv-parse 7 types `on_record` without `columns` as returning a record of cells; at run time
    // it returns whatever the callback gives.
    records = parse(content, options as unknown as Options) as unknown as CsvLine[];
  } catch {
    throw new StatementFormatError("The file is not a readable CSV file.");
  }
  if (records.length > MAX_FILE_LINES) throw new StatementFormatError(`The file has more than ${MAX_FILE_LINES.toLocaleString("en-GB")} records.`);
  if (records.length === 0) throw new StatementFormatError("The file has no rows.");
  const [first, ...rest] = records;
  return { header: first.cells, rows: rest };
}

/** The header of a CSV file without parsing the rest (for detection). Null when it has none. */
export function csvHeader(content: string): string[] | null {
  const text = content.startsWith("﻿") ? content.slice(1) : content;
  const end = text.search(/\r?\n/);
  const firstLine = end === -1 ? text : text.slice(0, end);
  if (!firstLine.trim()) return null;
  try {
    const [record] = parse(firstLine, { relax_column_count: true }) as string[][];
    return record ? record.map((cell) => cell.trim()) : null;
  } catch {
    return null;
  }
}

/** The decimal places the ledger stores exactly (`numeric(36,12)`; `storedNumeric` would round beyond). */
export const STORED_DECIMAL_PLACES = 12;

/**
 * An exact decimal from a cell: digits, an optional sign, and an optional fraction of at most
 * twelve places. Null for an empty cell; throws a readable message otherwise. A value with more
 * places holds its row out rather than being rounded when stored (review 2, finding 10).
 */
export function cellDecimal(value: string | undefined, column: string): Decimal | null {
  const text = (value ?? "").trim();
  if (text === "") return null;
  if (!/^[-+]?\d+(\.\d+)?$/.test(text)) throw new CellError(`${column} "${text}" is not a number`);
  const decimal = new Decimal(text);
  if (decimal.decimalPlaces() > STORED_DECIMAL_PLACES) throw new CellError(`${column} "${text}" has more than ${STORED_DECIMAL_PLACES} decimal places, which the ledger cannot store exactly`);
  return decimal;
}

/**
 * A currency code from a cell, upper-cased, except that `GBp` (and `GBX` in any case) is pence,
 * `GBX`: upper-casing `GBp` would read a pence figure as pounds (review 2, finding 10). Empty for
 * an empty cell; the caller checks the result is a three-letter code.
 */
export function currencyCell(value: string | undefined): string {
  const text = (value ?? "").trim();
  if (text === "GBp" || text.toUpperCase() === "GBX") return "GBX";
  return text.toUpperCase();
}

/** The reason a row whose cell count differs from its header's is held out. */
export function cellCountReason(cells: number, header: number, what = "the header"): string {
  return `The row has ${cells} cells but ${what} has ${header}, so its values may sit under the wrong columns (an unquoted comma) or be cut short; the row is not imported.`;
}

/** Exact decimal text for storage and the API (no exponent, no float). */
export function decimalString(value: Decimal): string {
  return value.toFixed();
}

/** A cell that cannot be read; the row is held out with this message (followed by "; the row is not imported."). */
export class CellError extends Error {}

/** A row held out with a complete reason of its own: the message is the reason as written. */
export class RowHeldOut extends CellError {}

/** The reason a held-out row is recorded with, from an error a format's row threw. */
export function heldOutReason(error: CellError): string {
  return error instanceof RowHeldOut ? error.message : `${error.message}; the row is not imported.`;
}

/**
 * Times written as `YYYY-MM-DD HH:MM:SS` (or with `T`), with optional fractional seconds and an
 * optional `Z` or `+00:00`, read as UTC; or a bare `YYYY-MM-DD` at midnight UTC.
 */
export function utcTime(value: string | undefined, column: string): Date {
  const text = (value ?? "").trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?)?(Z|[+-]00:?00)?$/.exec(text);
  if (!match) throw new CellError(`${column} "${text}" is not a date and time this importer reads (YYYY-MM-DD HH:MM:SS)`);
  const [, y, mo, d, h = "0", mi = "0", s = "0", fraction = ""] = match;
  const ms = fraction ? Math.floor(Number(`0${fraction}`) * 1000) : 0;
  const date = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s), ms));
  if (date.getUTCFullYear() !== Number(y) || date.getUTCMonth() !== Number(mo) - 1 || date.getUTCDate() !== Number(d)) {
    throw new CellError(`${column} "${text}" is not a real date`);
  }
  return date;
}

/** `DD/MM/YYYY` (UK order) at midnight UTC. */
export function ukDate(value: string, column: string): Date {
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value.trim());
  if (!match) throw new CellError(`${column} "${value}" is not a date this importer reads`);
  const [, d, mo, y] = match.map(Number);
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) throw new CellError(`${column} "${value}" is not a real date`);
  return date;
}

/**
 * Numbers identical rows of one file in the order they appear: the first is 1, the next
 * identical one 2. Used for a file's own ids that repeat (`ID`, `ID#2`).
 */
export function occurrenceCounter(): (key: string) => number {
  const seen = new Map<string, number>();
  return (key) => {
    const next = (seen.get(key) ?? 0) + 1;
    seen.set(key, next);
    return next;
  };
}

/**
 * Gives every row without a file id its `stableRowKey`: its occurrence, in file order, among the
 * rows whose import identity hashes exactly the same facts (`identityFacts`: account, type, the
 * trade day, instrument, quantity, price, amount, currency). Two equal movements on one day are
 * therefore occurrences 1 and 2 whatever their times, and re-importing the file, or a later file
 * that overlaps it, gives each row the same identity wherever it sits. Call it on the rows in file
 * order, before sorting them.
 */
export function numberOccurrences(transactions: CanonicalTransaction[]): void {
  const facts = occurrenceCounter();
  for (const tx of transactions) {
    if (tx.externalId) continue;
    tx.stableRowKey = String(facts(identityFacts(tx)));
  }
}
