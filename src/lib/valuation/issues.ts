import type { LocalDate, ValuationIssueKind, ValuationIssueSeverity } from "@/lib/analytics/types";
import type { Decimal } from "@/lib/decimal";
import { formatAmount, formatLocalDate } from "@/lib/ui/format";

/** "2 Jan 2026", as the pages print dates, for issue messages. */
export function issueDate(date: LocalDate): string {
  return formatLocalDate(date);
}

/** "on 2 Jan 2026" or "from 2 Jan 2026 to 9 Jan 2026". */
export function issueRange(first: LocalDate, last: LocalDate): string {
  return first === last ? `on ${issueDate(first)}` : `from ${issueDate(first)} to ${issueDate(last)}`;
}

/** "£1,234.56" (magnitude) in the base currency, for issue messages. */
export function issueMoney(currency: string, value: Decimal): string {
  return formatAmount(value.abs(), currency, { decimals: 2 });
}

/**
 * One valuation issue as the engine reports it and `persist.ts` stores it (`ValuationIssue`).
 * `detail.message` is a short, user-safe, plain-English sentence that names the instrument and
 * the date where they apply (the evidence strip and the holding page show it verbatim); the
 * other detail keys are structured data
 * for the trust strip, the holding page, and `scripts/valuation.ts`.
 */
export type ValuationIssueRow = {
  kind: ValuationIssueKind;
  severity: ValuationIssueSeverity;
  accountId: string | null;
  instrumentId: string | null;
  date: LocalDate | null;
  detail: { message: string } & Record<string, unknown>;
};

/** Default severity per kind; a few kinds vary by reason (see the engine). */
export const DEFAULT_ISSUE_SEVERITY: Record<ValuationIssueKind, ValuationIssueSeverity> = {
  UNRESOLVED_SYMBOL: "info",
  PRICE_CHECK_FAILED: "warn",
  UNPRICED_POSITION: "error",
  STALE_MARKET_PRICE: "warn",
  FX_MISSING: "error",
  FX_STALE: "warn",
  SPLIT_MISSING_IN_LEDGER: "error",
  SPLIT_MISSING_IN_MARKET_DATA: "info",
  IN_KIND_TRANSFER: "info",
  NEGATIVE_QUANTITY: "warn",
  UNKNOWN_TRANSACTION: "warn",
  VALUE_JUMP: "warn",
  SHADOW_CLAMPED: "info",
  PRICE_NOT_CHECKED: "info",
  LIVE_DATA_SET_ASIDE: "info"
};

/**
 * Collapses repeated day-level findings (an unpriced position, a stale close, a stale FX rate)
 * into one issue per subject, with the first and last affected day and a day count, so a
 * position carried for two years is one issue rather than 700.
 */
export class IssueSpells {
  private readonly spells = new Map<
    string,
    {
      kind: ValuationIssueKind;
      severity: ValuationIssueSeverity;
      accountId: string | null;
      instrumentId: string | null;
      firstDate: LocalDate;
      lastDate: LocalDate;
      days: number;
      detail: Record<string, unknown>;
    }
  >();

  /**
   * Records that `subject` was affected on `date`. `update` may fold day-specific values
   * into the spell's detail (for example a maximum age). Call at most once per subject per day.
   */
  touch(
    subject: {
      kind: ValuationIssueKind;
      severity?: ValuationIssueSeverity;
      accountId?: string | null;
      instrumentId?: string | null;
      /** Distinguishes several spells for the same kind and position (a reason, a currency). */
      key?: string;
    },
    date: LocalDate,
    update?: (detail: Record<string, unknown>) => void
  ) {
    const accountId = subject.accountId ?? null;
    const instrumentId = subject.instrumentId ?? null;
    const id = `${subject.kind}|${accountId ?? ""}|${instrumentId ?? ""}|${subject.key ?? ""}`;
    let spell = this.spells.get(id);
    if (!spell) {
      spell = {
        kind: subject.kind,
        severity: subject.severity ?? DEFAULT_ISSUE_SEVERITY[subject.kind],
        accountId,
        instrumentId,
        firstDate: date,
        lastDate: date,
        days: 0,
        detail: {}
      };
      this.spells.set(id, spell);
    }
    spell.lastDate = date;
    spell.days += 1;
    update?.(spell.detail);
  }

  /** Builds the issue rows; `message` turns each spell into its sentence. */
  rows(
    message: (spell: {
      kind: ValuationIssueKind;
      accountId: string | null;
      instrumentId: string | null;
      firstDate: LocalDate;
      lastDate: LocalDate;
      days: number;
      detail: Record<string, unknown>;
    }) => string
  ): ValuationIssueRow[] {
    return [...this.spells.values()].map((spell) => ({
      kind: spell.kind,
      severity: spell.severity,
      accountId: spell.accountId,
      instrumentId: spell.instrumentId,
      date: spell.firstDate,
      detail: {
        ...spell.detail,
        firstDate: spell.firstDate,
        lastDate: spell.lastDate,
        days: spell.days,
        message: message(spell)
      }
    }));
  }
}

/** Issue counts by kind and by severity, for run stats and the CLI. */
export function countIssues(rows: ValuationIssueRow[]) {
  const byKind: Partial<Record<ValuationIssueKind, number>> = {};
  const bySeverity: Record<ValuationIssueSeverity, number> = { info: 0, warn: 0, error: 0 };
  for (const row of rows) {
    byKind[row.kind] = (byKind[row.kind] ?? 0) + 1;
    bySeverity[row.severity] += 1;
  }
  return { byKind, bySeverity, total: rows.length };
}
