/**
 * Import statement files through the same flow the Imports page uses: the format registry
 * (Trading 212 history exports, Interactive Brokers activity statements, the generic CSV), the
 * file's own self-check, raw-first storage, and a staged batch.
 *
 *   npx tsx scripts/import-statement.ts --user <email> --file <statement> [--file <next> ...]
 *     [--format <format id>]
 *     [--account-id <id> | --institution <slug> --account-name <name> --currency <CUR>
 *                          [--account-type <TYPE>] [--account-number <number>]]
 *     [--identified-account-type <TYPE>] [--time-zone <IANA zone>]
 *     [--commit [--accept-self-check-failure] [--no-backfill]] [--show-figures]
 *
 * The account options name the account for a file that does not name its own (a Trading 212
 * export, a generic CSV); `--identified-account-type` is the wrapper label for a new account a
 * file names itself (an Interactive Brokers statement). Files are taken in the order given;
 * give statements oldest first. A new account is created by the first file committed, and the
 * files after it go into that account. On a later run name that account with --account-id:
 * asking for a new account again would make a second one.
 *
 * Without --commit this is a check: each file is staged, its preview is printed, and the staged
 * batch and its upload are discarded again. With --commit each file is committed after its
 * preview, unless rows conflict or are invalid, or its self-check failed and
 * --accept-self-check-failure was not given; the valuation is rebuilt once at the end (with a
 * market-data backfill unless --no-backfill). Re-running imports only rows the ledger lacks.
 * Undo with scripts/rollback-import-batch.ts, newest batch first.
 *
 * The output gives counts and reasons. --show-figures also prints the self-check's figures,
 * which are the account's own balances: use it on your own terminal only.
 *
 * Run on the host with DATABASE_URL and DIRECT_DATABASE_URL set. Unlocks the user's vault with
 * their password (PORTFOLYTICS_PASSWORD or a prompt) or `--recovery-code`.
 */
import fs from "node:fs";
import path from "node:path";
import { AccountType } from "@prisma/client";
import { previewStatementUpload, type AccountRequest, type StatementPreview } from "@/lib/import/statements";
import { commitImportBatch, discardStagedImportBatch } from "@/lib/ledger/ingestion";
import { loadAccounts } from "@/lib/ledger/loader";
import { prisma } from "@/lib/prisma";
import { rebuildAfterLedgerChange } from "@/lib/valuation/jobs";
import { SCRIPT_UNLOCK_USAGE, unlockScriptVault } from "@/lib/vault/context";

const USAGE =
  "Usage: import-statement.ts --user <email> --file <statement> [--file <next> ...] [--format <id>] " +
  "[--account-id <id> | --institution <slug> --account-name <name> --currency <CUR> [--account-type <TYPE>] [--account-number <n>]] " +
  "[--identified-account-type <TYPE>] [--time-zone <zone>] [--commit [--accept-self-check-failure] [--no-backfill]] [--show-figures]";

function values(name: string): string[] {
  const found: string[] = [];
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === `--${name}` && argv[i + 1] !== undefined) found.push(argv[i + 1]);
    else if (argv[i].startsWith(`--${name}=`)) found.push(argv[i].slice(name.length + 3));
  }
  return found;
}

function value(name: string): string | undefined {
  return values(name)[0];
}

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function accountType(text: string | undefined, option: string): AccountType | undefined {
  if (text === undefined) return undefined;
  const upper = text.trim().toUpperCase();
  if (!(Object.values(AccountType) as string[]).includes(upper)) {
    throw new Error(`--${option} must be one of ${Object.values(AccountType).join(", ")}`);
  }
  return upper as AccountType;
}

function accountRequest(): AccountRequest | null {
  const accountId = value("account-id");
  const name = value("account-name");
  if (accountId && name) throw new Error("Give --account-id or the new account's options, not both");
  if (accountId) return { mode: "existing", accountId };
  if (!name) return null;
  const currency = value("currency");
  if (!currency) throw new Error("A new account needs --currency");
  return {
    mode: "new",
    institutionSlug: value("institution"),
    name,
    currency,
    accountType: accountType(value("account-type"), "account-type"),
    accountNumber: value("account-number")
  };
}

function tally(items: string[]): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]);
}

/** Prints a preview: counts and reasons always, balances only with --show-figures. */
function printPreview(preview: StatementPreview, showFigures: boolean): void {
  const { counts } = preview;
  console.log(`  format:   ${preview.format.label} (${preview.format.reason})`);
  if (preview.period) console.log(`  period:   ${preview.period.from} to ${preview.period.to}`);
  if (preview.timeZone) console.log(`  times in: ${preview.timeZone}`);
  for (const account of preview.accounts) console.log(`  account:  ${account.status}, ${account.institution}${account.accountType ? `, ${account.accountType}` : ""}`);
  console.log(`  rows:     ${counts.rows} (new ${counts.new}, already imported ${counts.duplicate}, conflict ${counts.conflict}, invalid ${counts.invalid}), held out ${counts.heldOut}`);
  for (const [reason, count] of tally(preview.heldOut.map((row) => row.reason))) console.log(`    held out x${count}: ${reason}`);
  if (preview.heldOut.length < counts.heldOut) console.log(`    (${counts.heldOut - preview.heldOut.length} more held-out rows are not listed in a preview)`);
  const problemRows = preview.rows.filter((row) => row.disposition === "CONFLICT" || row.disposition === "INVALID");
  for (const [message, count] of tally(problemRows.flatMap((row) => row.messages))) console.log(`    problem x${count}: ${message}`);
  if (preview.selfCheck) {
    const failed = preview.selfCheck.figures.filter((figure) => !figure.ok);
    console.log(`  self-check: ${preview.selfCheck.passed ? "passed" : "FAILED"} (${preview.selfCheck.figures.length} figures, ${failed.length} differ)`);
    for (const problem of preview.selfCheck.problems) console.log(`    ${problem}`);
    if (showFigures) {
      for (const figure of preview.selfCheck.figures) {
        console.log(`    ${figure.ok ? "ok  " : "DIFF"} ${figure.kind} ${figure.label}: rows give ${figure.computed}, the file says ${figure.reported}`);
      }
    } else {
      for (const figure of failed) console.log(`    differs: ${figure.kind} ${figure.label}`);
    }
  } else {
    console.log("  self-check: the file states no totals to check against");
  }
  for (const evidence of preview.evidence) {
    console.log(`  evidence: as of ${evidence.asOf}, positions ${evidence.positions ?? "not stated"}, cash ${evidence.cash ? `${evidence.cash.length} currencies` : "not stated"} (${evidence.disposition})${evidence.reason ? `: ${evidence.reason}` : ""}`);
  }
  for (const warning of preview.warnings) console.log(`  warning:  ${warning}`);
  for (const note of preview.notes) console.log(`  note:     ${note}`);
}

async function main() {
  const files = values("file");
  if (!value("user") || files.length === 0) throw new Error(`${USAGE}\n${SCRIPT_UNLOCK_USAGE}`);
  const commit = flag("commit");
  const acceptSelfCheckFailure = flag("accept-self-check-failure");
  const showFigures = flag("show-figures");
  let account = accountRequest();
  const identifiedAccountType = accountType(value("identified-account-type"), "identified-account-type");
  const contents = files.map((file) => ({ file, content: fs.readFileSync(file, "utf8") }));

  const { context: vault } = await unlockScriptVault({ prisma });
  // A request for a new account makes one each time it is committed, so the files after the
  // first must name the account the first one made.
  const accountsBefore = account?.mode === "new" ? new Set((await loadAccounts(prisma, vault)).map((existing) => existing.id)) : null;

  let committedAny = false;
  let stopped = false;
  for (const { file, content } of contents) {
    console.log(`${path.basename(file)}`);
    const preview = await previewStatementUpload(prisma, vault, {
      content,
      fileName: path.basename(file),
      formatId: value("format"),
      account,
      accountType: identifiedAccountType,
      timeZone: value("time-zone")
    });
    printPreview(preview, showFigures);

    if (!commit) {
      await discardStagedImportBatch(prisma, vault, preview.id);
      console.log("  check only: the staged batch and its upload were discarded");
      continue;
    }
    const blocked = preview.counts.conflict > 0 || preview.counts.invalid > 0;
    const selfCheckFailed = preview.selfCheck !== null && !preview.selfCheck.passed;
    if (blocked || (selfCheckFailed && !acceptSelfCheckFailure)) {
      await discardStagedImportBatch(prisma, vault, preview.id);
      console.log(
        blocked
          ? "  NOT committed: rows conflict with the ledger or are invalid. The staged batch was discarded."
          : "  NOT committed: the self-check failed (--accept-self-check-failure commits it anyway). The staged batch was discarded."
      );
      stopped = true;
      break;
    }
    const batch = await commitImportBatch(prisma, vault, preview.id, { acceptSelfCheckFailure });
    committedAny = true;
    if (account?.mode === "new" && accountsBefore) {
      const made = (await loadAccounts(prisma, vault)).filter((existing) => !accountsBefore.has(existing.id));
      if (made.length !== 1) throw new Error("The first file did not create exactly one account; the remaining files were not imported.");
      account = { mode: "existing", accountId: made[0].id };
      console.log(`  created account ${made[0].id}; name it with --account-id on a later run`);
    }
    console.log(`  committed batch ${batch.id}: inserted ${batch.insertedCount}, duplicate ${batch.duplicateCount}, conflict ${batch.conflictCount}, error ${batch.errorCount}`);
  }

  if (committedAny) {
    const { valuation } = await rebuildAfterLedgerChange(prisma, vault, { backfill: !flag("no-backfill") });
    console.log(`Valuation rebuild: ${valuation.status}`);
  }
  if (stopped) {
    console.log("Stopped at the file above; later files were not read into the ledger.");
    process.exitCode = 1;
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
