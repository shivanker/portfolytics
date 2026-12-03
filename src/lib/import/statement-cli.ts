/**
 * What `scripts/import-statement.ts` does once its options are read: each file through the same
 * preview as an upload in the app (`previewStatementUpload`), then, with `commit`, a strict
 * commit (`commitImportBatch` with `expect: "NEW_OR_DUPLICATE"`): every row must be new or an
 * exact duplicate when the commit's transaction classifies it again, or nothing of that file is
 * written. Files are committed one at a time, in the order given, so a refusal at a later file
 * leaves the earlier files committed; the output names them, and the valuation is rebuilt for
 * them however the run ends.
 *
 * A commit the preview no longer describes (`StalePreview`: an overlapping statement committed or
 * rolled back since, or an import made under earlier identity rules) stops the run the same way.
 *
 * Output goes through `print` (the script's terminal). Without `showFigures` it gives counts,
 * reasons, and kinds only: a warning is printed as its kind, a conflicting row by the fields that
 * differ, and a self-check problem and a held-out row's reason with their figures masked, since
 * all of them can carry the account's own balances or amounts.
 */
import type { AccountType, PrismaClient } from "@prisma/client";
import { StalePreview } from "@/lib/import/statement-commit";
import { previewStatementUpload, type AccountRequest, type StatementPreview } from "@/lib/import/statements";
import { UploadError } from "@/lib/import/upload";
import { ledgerAccountKey } from "@/lib/ledger/accounts";
import { CommitRefused, commitImportBatch, discardStagedImportBatch, type CommittedBatch } from "@/lib/ledger/ingestion";
import type { CanonicalAccount } from "@/lib/ledger/types";
import { rebuildAfterLedgerChange } from "@/lib/valuation/jobs";
import type { VaultContext } from "@/lib/vault/context";
import { findAccountByKey } from "@/lib/vault/repos/accounts";

export type StatementCliOptions = {
  commit: boolean;
  acceptSelfCheckFailure: boolean;
  showFigures: boolean;
  /** Market-data backfill with the valuation rebuild after a commit. */
  backfill: boolean;
  formatId?: string;
  account: AccountRequest | null;
  identifiedAccountType?: AccountType;
  timeZone?: string;
};

export type StatementCliFile = { name: string; content: string };

export type StatementCliResult = {
  exitCode: 0 | 1;
  committed: Array<{ file: string; batchId: string; inserted: number; duplicate: number }>;
  /** The account a new-account request made (or reused), for `--account-id` on a later run. */
  accountId: string | null;
};

/** What a warning is about: its kind is printed always, its text (which may name balances) only with `showFigures`. */
const WARNING_KINDS: Array<[RegExp, string]> = [
  [/does not open where the previous statement/, "the statement does not open where the previous one ended"],
  [/but this one starts on/, "days are missing between this statement and the previous one"],
  [/times are read in/, "earlier statements of this account were read in another time zone"],
  [/uploaded this exact file before/, "this exact file was uploaded before"],
  [/rows are already in your account/, "some rows are already in another account"],
  [/is new to your ledger, but this statement opens with/, "a new account whose statement opens with cash or positions"],
  [/creates a new account/, "a new account at a broker you already have accounts with"],
  [/names its own account/, "the file names its own account, so the chosen account was not used"]
];

export function warningKind(warning: string): string {
  return WARNING_KINDS.find(([pattern]) => pattern.test(warning))?.[1] ?? "other";
}

/** A line with every figure in it replaced, for output without `showFigures`. */
export function maskFigures(text: string): string {
  return text.replace(/[-+]?\d[\d,]*(?:\.\d+)?/g, "#");
}

function tally(items: string[]): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]);
}

/** A row problem without the values: a conflict message `field: the ledger has X, the file has Y` keeps its field. */
function problemWithoutFigures(message: string): string {
  const conflict = /^([A-Za-z]+): the ledger has /.exec(message);
  return conflict ? `${conflict[1]} differs from the ledger` : maskFigures(message);
}

/** Prints a preview: counts, reasons, and kinds always; balances and the warnings' text only with `showFigures`. */
export function printPreview(preview: StatementPreview, showFigures: boolean, print: (line: string) => void): void {
  const { counts } = preview;
  print(`  format:   ${preview.format.label} (${preview.format.reason})`);
  if (preview.period) print(`  period:   ${preview.period.from} to ${preview.period.to}`);
  if (preview.timeZone) print(`  times in: ${preview.timeZone}`);
  for (const account of preview.accounts) print(`  account:  ${account.status}, ${account.institution}${account.accountType ? `, ${account.accountType}` : ""}`);
  print(`  rows:     ${counts.rows} (new ${counts.new}, already imported ${counts.duplicate}, conflict ${counts.conflict}, invalid ${counts.invalid}), held out ${counts.heldOut}`);
  // A reason can quote the row's figures (a trade's proceeds against its quantity times price).
  for (const [reason, count] of tally(preview.heldOut.map((row) => (showFigures ? row.reason : maskFigures(row.reason))))) print(`    held out x${count}: ${reason}`);
  if (preview.heldOut.length < counts.heldOut) print(`    (${counts.heldOut - preview.heldOut.length} more held-out rows are not listed in a preview)`);
  const problemRows = preview.rows.filter((row) => row.disposition === "CONFLICT" || row.disposition === "INVALID");
  const messages = problemRows.flatMap((row) => row.messages).map((message) => (showFigures ? message : problemWithoutFigures(message)));
  for (const [message, count] of tally(messages)) print(`    problem x${count}: ${message}`);
  if (preview.selfCheck) {
    const failed = preview.selfCheck.figures.filter((figure) => !figure.ok);
    print(`  self-check: ${preview.selfCheck.passed ? "passed" : "FAILED"} (${preview.selfCheck.figures.length} figures, ${failed.length} differ)`);
    for (const problem of preview.selfCheck.problems) print(`    ${showFigures ? problem : maskFigures(problem)}`);
    if (showFigures) {
      for (const figure of preview.selfCheck.figures) {
        print(`    ${figure.ok ? "ok  " : "DIFF"} ${figure.kind} ${figure.label}: rows give ${figure.computed}, the file says ${figure.reported}`);
      }
    } else {
      for (const figure of failed) print(`    differs: ${figure.kind} ${figure.label}`);
    }
  } else {
    print("  self-check: the file states no totals to check against");
  }
  for (const evidence of preview.evidence) {
    print(`  evidence: as of ${evidence.asOf}, positions ${evidence.positions ?? "not stated"}, cash ${evidence.cash ? `${evidence.cash.length} currencies` : "not stated"} (${evidence.disposition})${evidence.reason ? `: ${evidence.reason}` : ""}`);
  }
  for (const warning of preview.warnings) {
    print(showFigures ? `  warning:  ${warning}` : `  warning:  ${warningKind(warning)} (details withheld; --show-figures prints them)`);
  }
  for (const note of preview.notes) print(`  note:     ${note}`);
}

/** Why a preview may not be committed (or fails a check-only run), or null. */
function previewProblem(preview: StatementPreview, acceptSelfCheckFailure: boolean): string | null {
  if (preview.counts.conflict > 0 || preview.counts.invalid > 0) return "rows conflict with the ledger or are invalid";
  if (preview.selfCheck && !preview.selfCheck.passed && !acceptSelfCheckFailure) return "the self-check failed (--accept-self-check-failure commits it anyway)";
  return null;
}

/** The one ledger account a committed batch's rows went into, or null when it has no rows. */
async function accountOfBatch(prisma: PrismaClient, vault: VaultContext, batch: CommittedBatch): Promise<string | null> {
  const keys = new Set(batch.rows.map((row) => ledgerAccountKey((row.canonical as unknown as { account: CanonicalAccount }).account)));
  if (keys.size === 0) return null;
  if (keys.size > 1) throw new Error("The committed file's rows name more than one account; the remaining files were not imported.");
  const account = await findAccountByKey(prisma, vault, [...keys][0]);
  if (!account) throw new Error("The committed file's account could not be found; the remaining files were not imported.");
  return account.id;
}

export async function importStatementFiles(
  prisma: PrismaClient,
  vault: VaultContext,
  files: StatementCliFile[],
  options: StatementCliOptions,
  print: (line: string) => void
): Promise<StatementCliResult> {
  let account = options.account;
  const result: StatementCliResult = { exitCode: 0, committed: [], accountId: null };
  const stop = (reason: string) => {
    print(`  NOT committed: ${reason}. The staged batch and its upload were discarded.`);
    print(
      result.committed.length
        ? `Stopped here. Committed before this file: ${result.committed.map((entry) => `${entry.file} (batch ${entry.batchId})`).join(", ")}; they stay in the ledger. This file and the ones after it were not imported. Re-running after a fix adds only the rows the ledger lacks; roll back with scripts/rollback-import-batch.ts.`
        : "Stopped here. Nothing was committed; this file and the ones after it were not imported."
    );
    result.exitCode = 1;
  };

  try {
    for (const { name, content } of files) {
      print(name);
      let preview: StatementPreview;
      try {
        preview = await previewStatementUpload(prisma, vault, {
          content,
          fileName: name,
          formatId: options.formatId,
          account,
          accountType: options.identifiedAccountType,
          timeZone: options.timeZone
        });
      } catch (error) {
        if (!(error instanceof UploadError)) throw error;
        print(`  could not be read: ${error.message}`);
        result.exitCode = 1;
        if (!options.commit) continue;
        print(result.committed.length ? `Stopped here. Committed before this file: ${result.committed.map((entry) => entry.file).join(", ")}; they stay in the ledger.` : "Stopped here. Nothing was committed.");
        break;
      }
      printPreview(preview, options.showFigures, print);
      const problem = previewProblem(preview, options.acceptSelfCheckFailure);

      if (!options.commit) {
        await discardStagedImportBatch(prisma, vault, preview.id);
        if (problem) {
          print(`  check only: this file could not be committed as it is: ${problem}`);
          result.exitCode = 1;
        }
        print("  check only: the staged batch and its upload were discarded");
        continue;
      }
      if (problem) {
        await discardStagedImportBatch(prisma, vault, preview.id);
        stop(problem);
        break;
      }

      let batch: CommittedBatch;
      try {
        batch = await commitImportBatch(prisma, vault, preview.id, { acceptSelfCheckFailure: options.acceptSelfCheckFailure, expect: "NEW_OR_DUPLICATE" });
      } catch (error) {
        if (error instanceof StalePreview) {
          // Another import committed or rolled back since the preview changed what it decided.
          await discardStagedImportBatch(prisma, vault, preview.id);
          stop(`the ledger changed since the preview: ${error.message}`);
          break;
        }
        if (!(error instanceof CommitRefused)) throw error;
        await discardStagedImportBatch(prisma, vault, preview.id);
        stop(`the ledger changed since the preview, and ${error.problems.length === 1 ? "a row" : `${error.problems.length} rows`} would not go in as previewed (${error.problems.slice(0, 3).join("; ")})`);
        break;
      }
      result.committed.push({ file: name, batchId: batch.id, inserted: batch.insertedCount, duplicate: batch.duplicateCount });
      print(`  committed batch ${batch.id}: inserted ${batch.insertedCount}, duplicate ${batch.duplicateCount}, conflict ${batch.conflictCount}, error ${batch.errorCount}`);
      if (batch.conflictCount > 0 || batch.errorCount > 0) {
        // The strict commit refuses these; a batch that has them anyway stops the run.
        print("Stopped here: the committed batch has conflicting or invalid rows. Inspect it before importing more.");
        result.exitCode = 1;
        break;
      }
      if (account?.mode === "new") {
        // The account the commit wrote into, from its own rows: a new-account request makes one each time.
        const accountId = await accountOfBatch(prisma, vault, batch);
        if (accountId) {
          account = { mode: "existing", accountId };
          result.accountId = accountId;
          print(`  the files go into account ${accountId}; name it with --account-id on a later run`);
        }
      }
    }
  } finally {
    if (result.committed.length) {
      const { valuation } = await rebuildAfterLedgerChange(prisma, vault, { backfill: options.backfill });
      print(`Valuation rebuild: ${valuation.status}`);
    }
  }
  return result;
}
