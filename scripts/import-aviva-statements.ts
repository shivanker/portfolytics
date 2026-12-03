/**
 * Load an Aviva workplace pension's yearly statements into the ledger.
 *
 *   npx tsx scripts/import-aviva-statements.ts --profile <profile.json> \
 *     --file <first.pdf> [--file <next.pdf> ...] [--user <email> [--commit]]
 *
 * The profile names the account and the plan, and gives each fund its full name:
 *
 *   { "account": { "institutionSlug": "aviva_mymoney", "institutionName", "durableKey",
 *                  "name", "accountType", "currency" },
 *     "planNumber": "AB1234567",
 *     "funds": { "<ISIN>": { "name", "figi"?, "statementNames"? } } }
 *
 * (docs/importers/aviva-pension.md has a full example.) A file is the statement PDF, read with
 * `pdftotext -layout` (poppler, which must be installed on this host), or a `.txt` file of that
 * output made elsewhere.
 *
 * Without --user this checks the statements against themselves and each other and touches no
 * database. With --user it also checks them against the ledger, read-only; with --commit it
 * stores each statement's exact text as a raw payload and commits one batch per statement,
 * oldest first, all in one transaction (all or nothing), then compares the ledger's units and cash for the account with the last
 * statement. It refuses to go further unless every statement adds up to its own summary, the
 * statements cover the plan without a gap from its opening, every fund has a name in the
 * profile, the account holds no rows from another source in the period, and no row conflicts
 * with the ledger. Re-running imports only rows the ledger lacks. Undo with
 * scripts/rollback-import-batch.ts, newest batch first.
 *
 * Run on the host with DATABASE_URL and DIRECT_DATABASE_URL pointing at the database. With
 * --user it unlocks the user's vault with their password (PORTFOLYTICS_PASSWORD or a prompt) or
 * `--recovery-code`.
 */
import fs from "node:fs";
import path from "node:path";
import { TransactionType } from "@prisma/client";
import { Decimal } from "@/lib/decimal";
import { avivaProfileSchema, checkAvivaStatements, type AvivaStatementFile } from "@/lib/import/aviva-statement";
import { readStatementText } from "@/lib/import/pdf-text";
import { operatorErrorText, readInput, readProfile, ScriptRefusal, UsageError } from "@/lib/script-errors";
import type { CanonicalTransaction } from "@/lib/ledger/types";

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
  const paths = args("file");
  const commit = process.argv.includes("--commit");
  if (!profilePath || !paths.length || (commit && !email)) {
    throw new UsageError("Usage: import-aviva-statements.ts --profile <profile.json> --file <statement.pdf> [--file ...] [--user <email> [--commit]]");
  }

  const profile = readProfile(avivaProfileSchema, profilePath);
  const files: AvivaStatementFile[] = paths.map((filePath) => ({ filename: path.basename(filePath), ...readInput(`Reading ${filePath}`, () => readStatementText(filePath)) }));
  const checked = readInput("The statements", () => checkAvivaStatements(files, profile));
  const { account, accountKey, statements, transactions } = checked;

  const sum = (rows: CanonicalTransaction[], type: TransactionType) =>
    rows.filter((tx) => tx.type === type).reduce((total, tx) => total.plus(new Decimal(String(tx.amount))), new Decimal(0));
  console.log(`Plan:        ${profile.planNumber} -> ${accountKey} "${account.name}" ${account.accountType} ${account.currency}`);
  for (const { filename, parsed } of statements) {
    const rows = parsed.transactions;
    console.log(
      `Statement:   ${filename}  ${parsed.statement.from} to ${parsed.statement.to}  ${String(rows.length).padStart(3)} rows` +
        `  paid in ${sum(rows, TransactionType.DEPOSIT).toFixed(2).padStart(10)}  charges ${sum(rows, TransactionType.FEE).toFixed(2).padStart(8)}` +
        `  interest ${sum(rows, TransactionType.INTEREST).toFixed(2).padStart(6)}  closing value ${parsed.closing.toFixed(2).padStart(11)}`
    );
  }
  console.log(`Ledger rows: ${transactions.length} (${tally(transactions.map((tx) => tx.type))})`);
  console.log(
    `Totals:      paid in ${sum(transactions, TransactionType.DEPOSIT).toFixed(2)}  charges ${sum(transactions, TransactionType.FEE).toFixed(2)}` +
      `  interest ${sum(transactions, TransactionType.INTEREST).toFixed(2)}  bought ${sum(transactions, TransactionType.BUY).toFixed(2)}` +
      `  sold ${sum(transactions, TransactionType.SELL).toFixed(2)}`
  );
  const last = statements.at(-1)?.parsed;
  if (last) {
    console.log(`Ending ${last.statement.to}: value ${last.closing.toFixed(2)}`);
    console.log(`  cash           ${last.cash.reported.toFixed(2)}${last.cash.stated ? "" : " (no cash line; the holdings make up the closing value)"}`);
    for (const holding of last.holdings) {
      console.log(`  ${holding.isin}   ${holding.units.toFixed(4).padStart(12)} units  ${holding.value.toFixed(2).padStart(11)}  ${profile.funds[holding.isin]?.name ?? holding.name}`);
    }
  }

  if (checked.problems.length) printProblems(checked.problems);
  if (!email) {
    console.log("The statements add up and follow on from each other. No database was read; pass --user to check against the ledger.");
    return;
  }

  // Everything below needs the database; import it only now so the offline check has no need of one.
  const { prisma } = await import("@/lib/prisma");
  try {
    const { unlockScriptVault } = await import("@/lib/vault/context");
    const { AvivaImportRefused, checkAvivaStatementsAgainstLedger, commitAvivaStatements } = await import("@/lib/import/aviva-statement-load");
    const { rebuildAfterLedgerChange } = await import("@/lib/valuation/jobs");
    const { context: vault } = await unlockScriptVault({ prisma });

    const printCheck = (check: Awaited<ReturnType<typeof checkAvivaStatementsAgainstLedger>>) => {
      console.log(`Account:     ${check.account}`);
      console.log(`Classified:  ${Object.entries(check.dispositions).map(([key, count]) => `${key}=${count}`).join(" ") || "none"}`);
      console.log(`Funds (${check.funds.length}): ${tally(check.funds.map((fund) => fund.status))}`);
      for (const fund of check.funds) console.log(`  ${fund.status.padEnd(9)} ${fund.isin}  ${fund.name}`);
    };

    if (!commit) {
      const check = await checkAvivaStatementsAgainstLedger(prisma, vault, checked);
      printCheck(check);
      if (check.problems.length) printProblems(check.problems);
      console.log("Check only. Re-run with --commit to apply.");
      return;
    }

    let result: Awaited<ReturnType<typeof commitAvivaStatements>>;
    try {
      result = await commitAvivaStatements(prisma, vault, checked);
    } catch (error) {
      if (error instanceof AvivaImportRefused) printProblems(error.problems);
      throw error;
    }
    printCheck(result.check);
    for (const batch of result.batches) {
      console.log(
        batch.batchId
          ? `${batch.filename}: batch ${batch.batchId} inserted=${batch.inserted} duplicate=${batch.duplicate} conflict=${batch.conflict} error=${batch.error}`
          : `${batch.filename}: nothing new`
      );
    }
    if (result.batches.some((batch) => batch.batchId)) {
      const { valuation } = await rebuildAfterLedgerChange(prisma, vault, { backfill: false });
      console.log(`Valuation rebuild: ${valuation.status}${"runId" in valuation && valuation.runId ? ` (run ${valuation.runId})` : ""}`);
    }
    if (result.differences.length) {
      for (const difference of result.differences) console.log(`  - ${difference}`);
      throw new ScriptRefusal("The ledger does not match the last statement; inspect before going further");
    }
    console.log(`On ${last?.statement.to} the ledger's cash (${result.cash.toFixed(2)}) and ${last?.holdings.length} funds for this account match the statement.`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  // A refusal or a usage mistake prints its fixed message; anything else only its class and location.
  console.error(operatorErrorText(error));
  process.exitCode = 1;
});
