/**
 * Apply a ledger correction file through the import engine.
 *
 *   npx tsx scripts/import-corrections.ts --user <email> --file <path> [--new-instruments] [--commit]
 *
 * Without --commit this is a read-only check: it validates the file and reports how each
 * row would be classified. With --commit it stores the file as a raw occurrence, stages a
 * batch, and commits it only if every row is new. Undo with the batch's rollback.
 *
 * A correction normally names instruments the catalogue already has, so that a mistyped symbol
 * cannot make a second copy of one. --new-instruments lets a row add an instrument the catalogue
 * lacks (shares that arrived by an in-kind transfer and were never traded in a statement), but
 * only one the row names by a valid ISIN or FIGI (check digits that agree) and gives a name.
 *
 * Run on the host with DATABASE_URL and DIRECT_DATABASE_URL pointing at localhost. Unlocks the
 * user's vault with their password (PORTFOLYTICS_PASSWORD or a prompt) or `--recovery-code`.
 */
import fs from "node:fs";
import path from "node:path";
import { parseCorrectionFile } from "@/lib/import/corrections";
import { checkCorrectionAgainstLedger, commitCorrection, CorrectionRefused } from "@/lib/import/corrections-load";
import { prisma } from "@/lib/prisma";
import { operatorErrorText, readInput, ScriptRefusal, UsageError } from "@/lib/script-errors";
import { SCRIPT_UNLOCK_USAGE, unlockScriptVault } from "@/lib/vault/context";
import { rebuildAfterLedgerChange } from "@/lib/valuation/jobs";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function tally(values: string[]): string {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()].map(([key, count]) => `${key}=${count}`).join(" ");
}

function refuse(problems: string[]): never {
  console.log(`Problems (${problems.length}):`);
  for (const problem of problems.slice(0, 20)) console.log(`  - ${problem}`);
  throw new ScriptRefusal("Refusing to commit while rows are not cleanly new");
}

async function main() {
  const email = arg("user");
  const filePath = arg("file");
  const commit = process.argv.includes("--commit");
  const newInstruments = process.argv.includes("--new-instruments");
  if (!email || !filePath) {
    throw new UsageError(`Usage: import-corrections.ts --user <email> --file <path> [--new-instruments] [--commit]\n${SCRIPT_UNLOCK_USAGE}`);
  }

  const content = readInput(`Reading ${filePath}`, () => fs.readFileSync(filePath, "utf8"));
  const parsed = readInput("The correction file", () => parseCorrectionFile(content));
  const { file, transactions } = parsed;

  const { context: vault } = await unlockScriptVault({ prisma });

  // The same check the commit's transaction runs again (src/lib/import/corrections-load.ts).
  const check = await checkCorrectionAgainstLedger(prisma, vault, parsed, { newInstruments });
  console.log(`Correction: ${file.title}`);
  console.log(`Account:    ${check.accountKey}`);
  console.log(`Rows:       ${transactions.length} (${tally(transactions.map((tx) => tx.type))})`);
  console.log(`Classified: ${tally(check.dispositions)}`);
  if (check.added.length) console.log(`Instruments the catalogue lacks, to be added: ${check.added.length}`);
  if (check.problems.length) refuse(check.problems);
  if (!commit) {
    console.log("Check only. Re-run with --commit to apply.");
    return;
  }

  // Every row must be new at commit and the check must still pass there, or nothing is written.
  let committed;
  try {
    ({ committed } = await commitCorrection(prisma, vault, { filename: path.basename(filePath), content, parsed, newInstruments }));
  } catch (error) {
    if (error instanceof CorrectionRefused) refuse(error.problems);
    throw error;
  }
  console.log(
    `Committed batch ${committed.batchId}: inserted=${committed.inserted} ` +
      `duplicate=${committed.duplicate} conflict=${committed.conflict} error=${committed.error}`
  );
  const { valuation } = await rebuildAfterLedgerChange(prisma, vault, { backfill: false });
  console.log(`Valuation rebuild: ${valuation.status}${"runId" in valuation && valuation.runId ? ` (run ${valuation.runId})` : ""}`);
}

main()
  .catch((error: unknown) => {
    // A refusal or a usage mistake prints its fixed message; anything else only its class and location.
    console.error(operatorErrorText(error));
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
