/**
 * What the commit and rollback routes answer about a batch: its id, status, counts, and what
 * happened to the statement's evidence. Bounded in size whatever the batch holds. The batch's
 * rows (up to the 20,000-row cap) and its statement summary (every held-out row) are left out:
 * the platform refuses a buffered response above 4.5 MB, and a commit that had already stood
 * would then look failed. The Imports page and the user's export show the rest.
 */
import type { ImportBatchStatus } from "@prisma/client";
import type { JsonValue } from "@/lib/vault/repos/json";
import type { VaultImportBatch } from "@/lib/vault/repos/import-batches";

export type ImportBatchOutcome = {
  id: string;
  status: ImportBatchStatus;
  rowCount: number;
  insertedCount: number;
  duplicateCount: number;
  conflictCount: number;
  errorCount: number;
  skippedCount: number;
  heldOutCount: number;
  committedAt: Date | null;
  rolledBackAt: Date | null;
  /** The statement's evidence sets by commit outcome; all zero for a file that states none. */
  evidence: { stored: number; duplicate: number; conflict: number };
};

export function importBatchOutcome(batch: VaultImportBatch): ImportBatchOutcome {
  const evidence = { stored: 0, duplicate: 0, conflict: 0 };
  for (const disposition of evidenceDispositions(batch.statement)) {
    if (disposition === "STORED") evidence.stored += 1;
    else if (disposition === "DUPLICATE") evidence.duplicate += 1;
    else if (disposition === "CONFLICT") evidence.conflict += 1;
  }
  return {
    id: batch.id,
    status: batch.status,
    rowCount: batch.rowCount,
    insertedCount: batch.insertedCount,
    duplicateCount: batch.duplicateCount,
    conflictCount: batch.conflictCount,
    errorCount: batch.errorCount,
    skippedCount: batch.skippedCount,
    heldOutCount: batch.heldOutCount,
    committedAt: batch.committedAt,
    rolledBackAt: batch.rolledBackAt,
    evidence
  };
}

/**
 * The commit outcome of each evidence set in a statement summary. Read leniently, without the
 * summary's schema: this runs after the ledger change has stood, so it must not throw.
 */
function evidenceDispositions(statement: JsonValue | null): string[] {
  if (!statement || typeof statement !== "object" || Array.isArray(statement)) return [];
  const evidence = statement.evidence;
  if (!Array.isArray(evidence)) return [];
  const out: string[] = [];
  for (const item of evidence) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const result = item.result;
    if (result && typeof result === "object" && !Array.isArray(result) && typeof result.disposition === "string") out.push(result.disposition);
  }
  return out;
}
