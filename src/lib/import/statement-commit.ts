/**
 * The checks a statement upload's preview made against the other committed imports, made again
 * inside the commit's serializable transaction (`commitStagedBatch` in
 * `src/lib/ledger/ingestion.ts`). A preview reads only committed batches, so two previews staged
 * before either commits each pass; the commit must not trust that answer.
 *
 * - **Identity rules.** A batch staged under earlier row-identity rules than its format's current
 *   ones (`ROW_IDENTITY_SINCE`) is a stale preview: its rows carry identities today's files do not
 *   have. And a batch is refused while its account holds a committed import staged under earlier
 *   rules, as the preview refuses a file (`refuseEarlierIdentityRules`).
 * - **Period totals.** A period total (a figure a statement gives only for its whole period) is
 *   held out at preview when a committed statement of the same format and account covers an
 *   overlapping but different period. If that answer is different at commit (an overlapping
 *   statement was committed after the preview, or the one that overlapped was rolled back), the
 *   commit is refused.
 *
 * A refusal is `StalePreview` (409): nothing is written and the batch stays staged; discarding it
 * and uploading the file again gives a preview that matches the ledger. Messages name files and
 * periods only, never figures.
 */
import { ImportBatchStatus, type Prisma } from "@prisma/client";
import { readStatementSummary, ROW_IDENTITY_SINCE, type StatementSummary } from "@/lib/import/statement-summary";
import type { VaultContext } from "@/lib/vault/context";
import { listImportBatches } from "@/lib/vault/repos/import-batches";

/** The held-out row's location for a period total held out at preview (`stageParsed`). */
export const PERIOD_TOTAL_LOCATION = "Cash Report (a total for the whole period)";

/** A commit refused because the preview it was made from no longer describes the ledger. Nothing was written. */
export class StalePreview extends Error {
  readonly status = 409;
  readonly code = "PREVIEW_STALE";
  constructor(message: string) {
    super(message);
    this.name = "StalePreview";
  }
}

type Period = { from: string; to: string };

export function periodsOverlap(a: Period, b: Period): boolean {
  return a.from <= b.to && b.from <= a.to;
}

/** Whether a summary was staged under earlier identity rules than its format's current ones. */
export function stagedUnderEarlierRules(summary: StatementSummary): boolean {
  const since = ROW_IDENTITY_SINCE.get(summary.format);
  return since !== undefined && summary.version < since;
}

/** The committed statements of the given format and accounts whose period overlaps `period` but is not it. */
export function overlappingPeriods(committed: StatementSummary[], format: string, accountKeys: Set<string>, period: Period): Period[] {
  return committed
    .filter((summary) => summary.period && summary.format === format && summary.accounts.some((account) => accountKeys.has(account.accountKey)))
    .map((summary) => summary.period!)
    .filter((other) => periodsOverlap(period, other) && (other.from !== period.from || other.to !== period.to));
}

/** A staged row that is one of its statement's period totals (marked by the Interactive Brokers reader). */
function isStagedPeriodTotal(canonical: unknown): boolean {
  const metadata = (canonical as { metadata?: { ibkrStatement?: { summaryOnly?: unknown } } } | null)?.metadata;
  return metadata?.ibkrStatement?.summaryOnly === true;
}

/**
 * Refuses (`StalePreview`) the commit of a staged statement batch whose preview's checks against
 * the committed imports would answer differently now. Run inside the commit's transaction, before
 * any row is written.
 */
export async function recheckStatementPreview(
  db: Prisma.TransactionClient,
  vault: VaultContext,
  batch: { id: string; filename: string | null; rows: Array<{ canonical: unknown }> },
  summary: StatementSummary
): Promise<void> {
  if (stagedUnderEarlierRules(summary)) {
    throw new StalePreview(
      "This preview was made before the importer changed how it identifies rows, so its rows would not match the ledger's. Discard it on the Imports page and upload the file again."
    );
  }
  const keys = new Set(summary.accounts.map((account) => account.accountKey));
  const committed = (await listImportBatches(db, vault, { status: ImportBatchStatus.COMMITTED }))
    .filter((other) => other.id !== batch.id)
    .map((other) => ({ filename: other.filename, summary: readStatementSummary(other.statement) }))
    .filter((other): other is { filename: string | null; summary: StatementSummary } => other.summary !== null);

  if (ROW_IDENTITY_SINCE.has(summary.format)) {
    const earlier = committed.filter((other) => stagedUnderEarlierRules(other.summary) && other.summary.accounts.some((account) => keys.has(account.accountKey)));
    if (earlier.length) {
      throw new StalePreview(
        `Since this preview, this account has gained ${earlier.length === 1 ? "an import" : `${earlier.length} imports`} made before the importer changed how it identifies rows (${earlier
          .map((other) => other.filename ?? "unnamed file")
          .join(", ")}). Roll ${earlier.length === 1 ? "it" : "them"} back on the Imports page and import ${earlier.length === 1 ? "that file" : "those files"} again, then upload this file again.`
      );
    }
  }

  if (summary.period) {
    const overlapping = overlappingPeriods(
      committed.map((other) => other.summary),
      summary.format,
      keys,
      summary.period
    );
    const staged = summary.stagedPeriodTotals ?? batch.rows.filter((row) => isStagedPeriodTotal(row.canonical)).length;
    const heldOut = summary.heldOut.some((row) => row.location === PERIOD_TOTAL_LOCATION);
    if (staged > 0 && overlapping.length) {
      throw new StalePreview(
        `Since this preview, a statement of this account for an overlapping period was committed (${[...new Set(overlapping.map((p) => `${p.from} to ${p.to}`))].sort().join(", ")}), so this statement's total for its whole period would be counted twice. Discard this preview and upload the file again: the new preview holds the total out.`
      );
    }
    if (heldOut && !overlapping.length) {
      throw new StalePreview(
        "Since this preview, the statement whose period overlapped this one's was rolled back, so the total this preview held out would now be left out for no reason. Discard this preview and upload the file again."
      );
    }
  }
}
