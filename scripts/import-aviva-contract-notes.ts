/**
 * Load the trades in Aviva pension trade confirmations that the ledger does not have yet.
 *
 *   npx tsx scripts/import-aviva-contract-notes.ts --profile <profile.json> \
 *     --file <note.pdf> [--file <note.pdf> ...] [--user <email> [--commit]]
 *   npx tsx scripts/import-aviva-contract-notes.ts --profile <profile.json> \
 *     --history <transaction-history.json> [--user <email> [--commit]]
 *
 * The profile is the one scripts/import-aviva-statements.ts reads (docs/importers/aviva-pension.md),
 * with an optional `internalCash` entry. A file is a "Contract note" or "Deal confirmation notice"
 * PDF (read with `pdftotext -layout`, which must be installed on this host) or a `.txt` file of
 * that output.
 *
 * --history takes, in place of confirmations, a transcription of the plan's online
 * "Transaction history" page, which has no download:
 *   { "source", "planNumber", "from", "to", "readOn",
 *     "funds": { "<code on the page>": { "isin", "shownWorkingDaysAfterExecution"? } },
 *     "rows": [ { "date", "name", "code", "type": "Buy"|"Sell", "units", "order", "value", "executedOn"? } ],
 *     "rowCount"? }
 * The page dates a trade in one of Aviva's own funds a working day after it was priced;
 * `shownWorkingDaysAfterExecution` says so, and a new trade in a fund without it is refused. A new
 * trade whose working-day count crosses a bank holiday is refused unless its row gives `executedOn`.
 *
 * Without --user this reads and checks the files and touches no database. With --user the plan
 * must be tied to the account by a committed yearly statement, and each trade is first looked for
 * in the ledger: a row this importer wrote for the same order must agree with it exactly; any other
 * row must have the same fund and direction, units and value that agree at the precision the
 * sources print, and a date within five days. No row answers for two orders, and an ambiguous
 * match is refused rather than chosen. Trades found are left alone. A trade in a period a loaded
 * statement covers must be found there; one that is not is a problem, since the statement is the
 * complete record. With
 * --commit the rest are loaded as one batch under the rule for a source without a cash record
 * (deposit plus buy, sell plus withdrawal). With `internalCash` in the profile the plan pays
 * nothing out: the trades of each switch it names get no cash row, and every other sale pays a
 * charge and is followed by a fee; a sale above `chargeSalesUpTo` stops the import, and so does
 * a switch only part of which is among the trades and the ledger.
 * docs/importers/aviva-trade-confirmations.md explains each.
 *
 * Re-running imports only trades the ledger lacks; a re-run under a changed cash rule is refused
 * until the earlier batch is rolled back. When the yearly statement for the period
 * arrives, roll this batch back with scripts/rollback-import-batch.ts and load the statement.
 *
 * Run on the host with DATABASE_URL and DIRECT_DATABASE_URL pointing at the database. With
 * --user it unlocks the user's vault with their password (PORTFOLYTICS_PASSWORD or a prompt) or
 * `--recovery-code`.
 */
import fs from "node:fs";
import path from "node:path";
import {
  avivaContractNoteProfileSchema,
  checkAvivaContractNotes,
  checkAvivaTransactionHistory,
  type CheckedAvivaTrade
} from "@/lib/import/aviva-contract-note";
import { readStatementText } from "@/lib/import/pdf-text";
import { operatorErrorText, readInput, readProfile, ScriptRefusal, UsageError } from "@/lib/script-errors";

function args(name: string): string[] {
  return process.argv.flatMap((value, index) => (value === `--${name}` && process.argv[index + 1] ? [process.argv[index + 1]] : []));
}

function tally(values: string[]): string {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()].map(([key, count]) => `${key}=${count}`).join(" ") || "none";
}

function printProblems(problems: string[]): never {
  console.log(`Problems (${problems.length}):`);
  for (const problem of problems.slice(0, 40)) console.log(`  - ${problem}`);
  throw new ScriptRefusal("Refusing to go further while there are problems");
}

async function main() {
  const [email] = args("user");
  const [profilePath] = args("profile");
  const files = args("file");
  const histories = args("history");
  const commit = process.argv.includes("--commit");
  if (!profilePath || (files.length ? histories.length > 0 : histories.length !== 1) || (commit && !email)) {
    throw new UsageError(
      "Usage: import-aviva-contract-notes.ts --profile <profile.json> (--file <note.pdf> [--file ...] | --history <history.json>) [--user <email> [--commit]]"
    );
  }

  const profile = readProfile(avivaContractNoteProfileSchema, profilePath);
  const inputs = histories.length
    ? [{ filename: path.basename(histories[0]), text: readInput(`Reading ${histories[0]}`, () => fs.readFileSync(histories[0], "utf8")), extraction: { method: "transcribed by hand from the online transaction history" } }]
    : files.map((filePath) => ({ filename: path.basename(filePath), ...readInput(`Reading ${filePath}`, () => readStatementText(filePath)) }));
  const checked = readInput(histories.length ? "The history" : "The confirmations", () =>
    histories.length ? checkAvivaTransactionHistory(inputs[0], profile) : checkAvivaContractNotes(inputs, profile)
  );
  const { trades } = checked;
  const line = (trade: CheckedAvivaTrade) =>
    `${trade.executedOn} ${trade.side.padEnd(4)} ${trade.units.toFixed(4).padStart(11)} at ${trade.price.toFixed(4).padStart(8)} = ${trade.value.toFixed(2).padStart(10)}  ${profile.funds[trade.isin]?.name ?? trade.name}`;

  console.log(`Plan:        ${profile.planNumber} -> ${checked.accountKey} "${checked.account.name}"`);
  console.log(
    `${checked.fromHistory ? "History" : "Confirmations"}: ${checked.files.length} file(s), ${trades.length} trades (${tally(trades.map((trade) => trade.side))})` +
      (trades.length ? ` from ${trades[0].executedOn} to ${trades[trades.length - 1].executedOn}` : "")
  );
  if (checked.problems.length) printProblems(checked.problems);
  if (!email) {
    console.log("Every file reads and every trade names the profile's plan and one of its funds. No database was read; pass --user to match against the ledger.");
    return;
  }

  // Everything below needs the database; import it only now so the offline check has no need of one.
  const { prisma } = await import("@/lib/prisma");
  try {
    const { unlockScriptVault } = await import("@/lib/vault/context");
    const { AvivaTradesImportRefused, checkAvivaTradesAgainstLedger, commitAvivaTrades } = await import("@/lib/import/aviva-contract-note-load");
    const { rebuildAfterLedgerChange } = await import("@/lib/valuation/jobs");
    const { context: vault } = await unlockScriptVault({ prisma });

    const printCheck = (check: Awaited<ReturnType<typeof checkAvivaTradesAgainstLedger>>) => {
      console.log(`Statements loaded through: ${check.statementsThrough ?? "none"}`);
      console.log(`Already in the ledger: ${check.matched.length} (${tally(check.matched.map((pair) => pair.source))})`);
      console.log(`Matches no earlier run recorded (a commit records them): ${check.newMatches}`);
      if (checked.fromHistory) {
        const agreement = Object.entries(check.dateAgreement).map(([source, count]) => `${source}=${count.same}/${count.all}`);
        console.log(`Ledger date equals the history's execution date: ${agreement.join(" ") || "none"}`);
      }
      console.log(`Loaded by an earlier run: ${check.loadedEarlier}`);
      console.log(`New: ${check.toLoad.length}`);
      for (const trade of check.toLoad) console.log(`  ${line(trade)}`);
      console.log(`Funds (${check.funds.length}): ${tally(check.funds.map((fund) => fund.status))}`);
    };

    if (!commit) {
      const check = await checkAvivaTradesAgainstLedger(prisma, vault, checked);
      printCheck(check);
      if (check.problems.length) printProblems(check.problems);
      console.log("Check only. Re-run with --commit to apply.");
      return;
    }

    let result: Awaited<ReturnType<typeof commitAvivaTrades>>;
    try {
      result = await commitAvivaTrades(prisma, vault, checked);
    } catch (error) {
      if (error instanceof AvivaTradesImportRefused) printProblems(error.problems);
      throw error;
    }
    printCheck(result.check);
    if (!result.batchId) {
      console.log("Nothing new to import.");
      return;
    }
    if (!result.inserted) {
      console.log(`Committed batch ${result.batchId}: no rows; it records which ledger row answers for each matched order.`);
      return;
    }
    console.log(`Committed batch ${result.batchId}: inserted=${result.inserted}`);
    const { valuation } = await rebuildAfterLedgerChange(prisma, vault, { backfill: false });
    console.log(`Valuation rebuild: ${valuation.status}${"runId" in valuation && valuation.runId ? ` (run ${valuation.runId})` : ""}`);
    console.log(`The account now holds cash ${result.cash.toFixed(2)} and:`);
    for (const { isin, units } of result.units) {
      if (!units.isZero()) console.log(`  ${isin}  ${units.toFixed(4).padStart(12)}  ${profile.funds[isin]?.name ?? ""}`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  // A refusal or a usage mistake prints its fixed message; anything else only its class and location.
  console.error(operatorErrorText(error));
  process.exitCode = 1;
});
