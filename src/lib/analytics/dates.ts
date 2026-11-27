/**
 * Calendar-day helpers for analytics. A `LocalDate` is a "YYYY-MM-DD" civil date with no
 * time zone. Arithmetic runs on UTC-midnight instants, so it never depends on the host's
 * zone or on daylight-saving changes. Converting a ledger instant to a day is the only
 * zone-aware step (`toLocalDate`).
 */
import type { LocalDate } from "@/lib/analytics/types";

const DAY_MS = 86_400_000;
const LOCAL_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    // Throws RangeError for an unknown zone, which is what callers should see.
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

/** True when `value` is a real calendar date written as "YYYY-MM-DD". */
export function isLocalDate(value: unknown): value is LocalDate {
  if (typeof value !== "string") return false;
  const match = LOCAL_DATE_PATTERN.exec(value);
  if (!match) return false;
  const [, y, m, d] = match;
  const instant = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  return (
    instant.getUTCFullYear() === Number(y) &&
    instant.getUTCMonth() === Number(m) - 1 &&
    instant.getUTCDate() === Number(d)
  );
}

function parts(d: LocalDate): { year: number; month: number; day: number } {
  if (!isLocalDate(d)) throw new RangeError(`Invalid LocalDate: ${String(d)}`);
  return { year: Number(d.slice(0, 4)), month: Number(d.slice(5, 7)), day: Number(d.slice(8, 10)) };
}

function utcMs(d: LocalDate): number {
  const { year, month, day } = parts(d);
  return Date.UTC(year, month - 1, day);
}

function fromUtcMs(ms: number): LocalDate {
  const instant = new Date(ms);
  return `${pad(instant.getUTCFullYear(), 4)}-${pad(instant.getUTCMonth() + 1, 2)}-${pad(instant.getUTCDate(), 2)}`;
}

/** The calendar day an instant falls on in `timeZone` (IANA name, e.g. "Europe/London"). */
export function toLocalDate(instant: Date, timeZone: string): LocalDate {
  if (Number.isNaN(instant.getTime())) throw new RangeError("Invalid Date");
  const values: Record<string, string> = {};
  for (const part of formatterFor(timeZone).formatToParts(instant)) values[part.type] = part.value;
  return `${values.year}-${values.month}-${values.day}`;
}

/** Today in `timeZone`. */
export function todayIn(timeZone: string, now: Date = new Date()): LocalDate {
  return toLocalDate(now, timeZone);
}

export function addDays(d: LocalDate, n: number): LocalDate {
  if (!Number.isInteger(n)) throw new RangeError(`addDays needs an integer, got ${n}`);
  return fromUtcMs(utcMs(d) + n * DAY_MS);
}

/** Adds calendar months, clamping the day of month: 2026-03-31 − 1 month = 2026-02-28. */
export function addMonths(d: LocalDate, n: number): LocalDate {
  if (!Number.isInteger(n)) throw new RangeError(`addMonths needs an integer, got ${n}`);
  const { year, month, day } = parts(d);
  const monthIndex = year * 12 + (month - 1) + n;
  const targetYear = Math.floor(monthIndex / 12);
  const targetMonth = monthIndex - targetYear * 12; // 0-based
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  return fromUtcMs(Date.UTC(targetYear, targetMonth, Math.min(day, lastDay)));
}

/** Whole days from `a` to `b` (b − a); negative when b is earlier. */
export function daysBetween(a: LocalDate, b: LocalDate): number {
  return Math.round((utcMs(b) - utcMs(a)) / DAY_MS);
}

/** Every day from `from` to `to`, both inclusive; nothing when from > to. */
export function* eachDay(from: LocalDate, to: LocalDate): Generator<LocalDate> {
  const end = utcMs(to);
  for (let ms = utcMs(from); ms <= end; ms += DAY_MS) yield fromUtcMs(ms);
}

export function startOfMonth(d: LocalDate): LocalDate {
  return `${d.slice(0, 7)}-01`;
}

export function endOfMonth(d: LocalDate): LocalDate {
  const { year, month } = parts(d);
  return fromUtcMs(Date.UTC(year, month, 0));
}

export function startOfYear(d: LocalDate): LocalDate {
  parts(d);
  return `${d.slice(0, 4)}-01-01`;
}

export function minLocalDate(a: LocalDate, b: LocalDate): LocalDate {
  return a <= b ? a : b;
}

export function maxLocalDate(a: LocalDate, b: LocalDate): LocalDate {
  return a >= b ? a : b;
}

/** UTC midnight of `d`, the value Prisma reads and writes for `@db.Date` columns. */
export function toDbDate(d: LocalDate): Date {
  return new Date(utcMs(d));
}

/** The calendar day of a `@db.Date` value (Prisma returns UTC midnight). */
export function fromDbDate(d: Date): LocalDate {
  if (Number.isNaN(d.getTime())) throw new RangeError("Invalid Date");
  return fromUtcMs(d.getTime() - (d.getTime() % DAY_MS + DAY_MS) % DAY_MS);
}
