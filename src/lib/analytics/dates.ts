/**
 * Calendar-day helpers for analytics. A `LocalDate` is a "YYYY-MM-DD" civil date with no
 * time zone. Arithmetic runs on UTC-midnight instants, so it never depends on the host's
 * zone or on daylight-saving changes. Converting a ledger instant to a day is the only
 * zone-aware step (`toLocalDate`).
 */
import type { LocalDate } from "@/lib/analytics/types";

const DAY_MS = 86_400_000;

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

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function digit(value: string, index: number): number {
  const code = value.charCodeAt(index) - 48;
  return code >= 0 && code <= 9 ? code : -1;
}

/**
 * Year, month, and day of a real calendar date written "YYYY-MM-DD", or null. One pass over
 * the characters, no regular expression and no Date: the analytics loops call this for every
 * day of every series. Years before 100 are refused, as `Date.UTC` would read them as 19xx.
 */
function parseLocalDate(value: unknown): { year: number; month: number; day: number } | null {
  if (typeof value !== "string" || value.length !== 10 || value.charCodeAt(4) !== 45 || value.charCodeAt(7) !== 45) return null;
  const y0 = digit(value, 0);
  const y1 = digit(value, 1);
  const y2 = digit(value, 2);
  const y3 = digit(value, 3);
  const m0 = digit(value, 5);
  const m1 = digit(value, 6);
  const d0 = digit(value, 8);
  const d1 = digit(value, 9);
  if (y0 < 0 || y1 < 0 || y2 < 0 || y3 < 0 || m0 < 0 || m1 < 0 || d0 < 0 || d1 < 0) return null;
  const year = y0 * 1000 + y1 * 100 + y2 * 10 + y3;
  const month = m0 * 10 + m1;
  const day = d0 * 10 + d1;
  if (year < 100 || month < 1 || month > 12 || day < 1) return null;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const last = month === 2 && leap ? 29 : DAYS_IN_MONTH[month - 1];
  return day <= last ? { year, month, day } : null;
}

/** True when `value` is a real calendar date written as "YYYY-MM-DD". */
export function isLocalDate(value: unknown): value is LocalDate {
  return parseLocalDate(value) !== null;
}

function parts(d: LocalDate): { year: number; month: number; day: number } {
  const parsed = parseLocalDate(d);
  if (!parsed) throw new RangeError(`Invalid LocalDate: ${String(d)}`);
  return parsed;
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

const clockFormatters = new Map<string, Intl.DateTimeFormat>();

function clockFormatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = clockFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23"
    });
    clockFormatters.set(timeZone, formatter);
  }
  return formatter;
}

/** The wall clock in `timeZone` at an instant: civil date and time fields. */
function wallClock(instant: Date, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  if (Number.isNaN(instant.getTime())) throw new RangeError("Invalid Date");
  const values: Record<string, string> = {};
  for (const part of clockFormatterFor(timeZone).formatToParts(instant)) values[part.type] = part.value;
  return { year: Number(values.year), month: Number(values.month), day: Number(values.day), hour: Number(values.hour) % 24, minute: Number(values.minute), second: Number(values.second) };
}

/** The instant's wall-clock time in `timeZone`, as "15:42" (24-hour). */
export function toLocalTime(instant: Date, timeZone: string): string {
  const clock = wallClock(instant, timeZone);
  return `${pad(clock.hour, 2)}:${pad(clock.minute, 2)}`;
}

/**
 * The instant at which the wall clock in `timeZone` reads `hour:minute` on `date`. In an hour that
 * a change of clocks repeats, the earlier instant; in one it skips, the instant an hour later.
 */
export function zonedInstant(date: LocalDate, hour: number, minute: number, timeZone: string): Date {
  const { year, month, day } = parts(date);
  const wanted = Date.UTC(year, month - 1, day, hour, minute);
  const offsetAt = (ms: number) => {
    const clock = wallClock(new Date(ms), timeZone);
    return Date.UTC(clock.year, clock.month - 1, clock.day, clock.hour, clock.minute, clock.second) - Math.floor(ms / 1000) * 1000;
  };
  // The zone's offsets half a day either side cover any change of clocks near the wanted time:
  // of the candidates they give, the earliest that reads right; in a skipped hour none does, and
  // the latest (the offset before the change) is the instant an hour later.
  const HALF_DAY_MS = 12 * 3_600_000;
  const candidates = [...new Set([-HALF_DAY_MS, 0, HALF_DAY_MS].map((shift) => wanted - offsetAt(wanted + shift)))].sort((a, b) => a - b);
  for (const candidate of candidates) {
    const clock = wallClock(new Date(candidate), timeZone);
    if (clock.hour === hour && clock.minute === minute && Date.UTC(clock.year, clock.month - 1, clock.day) === Date.UTC(year, month - 1, day)) return new Date(candidate);
  }
  return new Date(candidates[candidates.length - 1]);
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
