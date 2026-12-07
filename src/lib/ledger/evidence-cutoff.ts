/**
 * Which ledger a piece of broker evidence is compared with (docs/simplification/IMPLEMENTATION.md
 * R1; the critic's section 6.1). There are two kinds of evidence:
 *
 * - **Precise**: a statement's own ending positions and cash (`storeStatementEvidence`, source
 *   `CSV`). Its as-of time is an instant, the end of the statement's last day in its own zone, so
 *   the rows at or before that instant count, and nothing later: a US statement's evening is the
 *   next morning in UTC, and the next US session must not be replayed against it. The date shown
 *   is the as-of time's date in the statement's zone.
 * - **Dated**: figures read off a broker's site for a day (a manual set or a snapshot file, source
 *   `MANUAL`). The rows up to the end of that date count, inclusive, in the zone of the offset the
 *   user wrote the time in; a set stored before the offset was kept is read in UTC, as before. The
 *   date shown is that date.
 *
 * Both ends are inclusive instants, and the date shown is computed from the date itself, never by
 * stepping back from an exclusive boundary. Evidence whose date is after today's date (in its own
 * zone) has no usable date: the broker cannot have seen that day, so it is compared with the
 * present ledger instead, and the caller says so.
 */
import { TransactionSource } from "@prisma/client";

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const SECOND_MS = 1_000;
const HALF_DAY_MS = DAY_MS / 2;

export type EvidenceKind = "precise" | "dated";

/** A statement's own evidence is precise; a manual set or a snapshot file is dated. */
export function evidenceKind(source: TransactionSource): EvidenceKind {
  return source === TransactionSource.CSV ? "precise" : "dated";
}

/** The ledger an evidence set is compared with: rows at or before `end` (epoch ms, inclusive), shown as through `through` (YYYY-MM-DD). */
export type EvidenceCutoff = { end: number; through: string };

export type CutoffEvidence = { source: TransactionSource; asOf: Date; statedOffset?: { offsetMinutes: number } | null };

/**
 * The UTC offset, in minutes, that an ISO 8601 date-time's text states: `Z` is 0, `+01:00` (or
 * `+0100`) is 60, `-05:00` is -300. Null when the text states none or the offset is not a real one.
 */
export function statedOffsetMinutes(text: string): number | null {
  const trimmed = text.trim();
  if (/[Zz]$/.test(trimmed)) return 0;
  const match = /([+-])(\d{2}):?(\d{2})$/.exec(trimmed);
  if (!match) return null;
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  if (hours > 23 || minutes > 59) return null;
  return (match[1] === "-" ? -1 : 1) * (hours * 60 + minutes);
}

/** The calendar date (YYYY-MM-DD) that an instant falls on at a fixed UTC offset. */
function dateAt(instant: number, offsetMinutes: number): string {
  return new Date(instant + offsetMinutes * MINUTE_MS).toISOString().slice(0, 10);
}

/**
 * The cutoff of one evidence set, or null when it has no usable date (not a real instant, or a
 * date after today's in its own zone). `now` is the time of the comparison.
 */
export function evidenceCutoff(evidence: CutoffEvidence, now: Date): EvidenceCutoff | null {
  const asOf = evidence.asOf.getTime();
  if (!Number.isFinite(asOf) || !Number.isFinite(now.getTime())) return null;
  const stated = evidence.statedOffset?.offsetMinutes ?? null;
  if (evidenceKind(evidence.source) === "precise") {
    // A statement's as-of time is the last second of its last day in its zone. With the zone's
    // offset kept, that day is the as-of time's date there; for a set stored before the offset was
    // kept it is the date of the instant half a day before the following midnight, which is the
    // same day for every zone from UTC-12 to UTC+12. The comparison never depends on it: the end
    // is the instant itself.
    const through = stated !== null ? dateAt(asOf, stated) : dateAt(asOf + SECOND_MS - HALF_DAY_MS, 0);
    if (through > dateAt(now.getTime(), stated ?? 0)) return null;
    return { end: asOf, through };
  }
  const offset = stated ?? 0;
  const through = dateAt(asOf, offset);
  if (through > dateAt(now.getTime(), offset)) return null;
  const [year, month, day] = through.split("-").map(Number);
  // The end of that date at the offset: the next date's first instant there, less a millisecond.
  const end = Date.UTC(year, month - 1, day + 1) - offset * MINUTE_MS - 1;
  return { end, through };
}
