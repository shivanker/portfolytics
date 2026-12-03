/**
 * Load a Hargreaves Lansdown account's transaction history into the ledger.
 *
 *   npx tsx scripts/import-hargreaves.ts --profile <profile.json> \
 *     --file <first.csv> [--file <next.csv> ...] [--user <email> [--commit]]
 *
 * A file is the "Portfolio Summary" CSV the account's transaction history downloads. The
 * profile names the account and its funds, and says what the account held before the first
 * file and what the broker shows it holds now (docs/importers/hargreaves-lansdown.md):
 *
 *   { "account": { "institutionSlug": "hargreaves_lansdown", "institutionName", "durableKey",
 *                  "name", "accountType", "currency": "GBP" },
 *     "clientNumber": "<digits>",
 *     "funds": { "<ISIN>": { "name", "statementNames": ["<name as the history spells it>"], "figi"? } },
 *     "dealingCharges"?: [{ "from": "YYYY-MM-DD", "amount": "<pounds>" }],
 *     "opening"?: { "date", "evidence",
 *                   "holdings": [{ "isin", "units", "pricePence", "priceSource" }] },
 *     "closing": { "date", "cash", "evidence", "holdings": [{ "isin", "units" }] } }
 *
 * The opening becomes a deposit of the holdings' value and a purchase of each fund on the
 * opening date (AGENTS.md "Acquisitions Without A Cash Record"); every later row is the
 * history's own, with real cash. The closing is the check that the files are complete: the
 * opening plus every row must equal its units and cash.
 *
 * Without --user this checks the files against themselves and the profile and touches no
 * database. With --user it also checks them against the ledger, read-only; with --commit it
 * stores the profile and each file's exact text as raw payloads and commits one batch for the
 * opening and one per file, oldest first, all in one transaction (all or nothing), then compares the ledger's units and cash for the
 * account with the closing. It refuses while anything fails to add up, a fund is missing from
 * the profile, the account holds rows from another source in the period, or a row conflicts
 * with the ledger. Re-running, or running on a newer export with a newer closing, imports only
 * rows the ledger lacks. Undo with scripts/rollback-import-batch.ts, newest batch first.
 *
 * Run on the host with DATABASE_URL and DIRECT_DATABASE_URL pointing at localhost. Unlocks the
 * user's vault with their password (PORTFOLYTICS_PASSWORD or a prompt) or `--recovery-code`.
 */
import fs from "node:fs";
import path from "node:path";
import { TransactionType } from "@prisma/client";
import { D, Decimal } from "@/lib/decimal";
import { planHargreavesImport, type HargreavesPlan } from "@/lib/import/hargreaves";
import type { CanonicalTransaction } from "@/lib/ledger/types";
import { operatorErrorText, readInput, ScriptRefusal, UsageError } from "@/lib/script-errors";
import { SCRIPT_UNLOCK_USAGE } from "@/lib/vault/context";

function args(name: string): string[] {
  return process.argv.flatMap((value, index) => (value === `--${name}` && process.argv[index + 1] ? [process.argv[index + 1]] : []));
}

function tally(values: string[]): string {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()].map(([key, count]) => `${key}=${count}`).join(" ") || "none";
}

function fail(problems: string[]): never {
  console.log(`Problems (${problems.length}):`);
  for (const problem of problems.slice(0, 40)) console.log(`  - ${problem}`);
  if (problems.length > 40) console.log(`  ... and ${problems.length - 40} more`);
  throw new ScriptRefusal("Refusing to go further while there are problems");
}

function printPlan(plan: HargreavesPlan) {
  const { ledger, profile, account } = plan;
  const sum = (rows: CanonicalTransaction[], type: TransactionType) =>
    rows.filter((tx) => tx.type === type).reduce((total, tx) => total.plus(D(tx.amount)), new Decimal(0));
  console.log(`Account:     ${plan.accountKey} "${account.name}" ${account.accountType} ${account.currency}`);
  if (profile.opening) {
    console.log(`Opening:     ${profile.opening.date}  ${ledger.opening.length} rows  ${profile.opening.holdings.length} funds worth ${ledger.openingValue.toFixed(2)}`);
  }
  for (const file of plan.files) {
    const rows = file.transactions;
    console.log(
      `File:        ${file.name}  ${file.parsed.from ?? "?"} to ${file.parsed.to ?? "?"}  ${String(rows.length).padStart(3)} rows` +
        `  bought ${sum(rows, TransactionType.BUY).toFixed(2).padStart(10)}  sold ${sum(rows, TransactionType.SELL).toFixed(2).padStart(9)}` +
        `  fees ${sum(rows, TransactionType.FEE).toFixed(2).padStart(8)}  interest ${sum(rows, TransactionType.INTEREST).toFixed(2).padStart(5)}` +
        `  rebates ${sum(rows, TransactionType.DIVIDEND).toFixed(2).padStart(6)}`
    );
  }
  if (ledger.repeated) console.log(`Repeated:    ${ledger.repeated} rows are in more than one file and are loaded once`);
  console.log(`Ledger rows: ${plan.transactions.length} (${tally(plan.transactions.map((tx) => tx.type))})`);
  const charged = plan.transactions.filter((tx) => D(tx.fees).gt(0));
  if (charged.length) console.log(`Dealing charges inside ${charged.length} deals: ${charged.reduce((total, tx) => total.plus(D(tx.fees)), new Decimal(0)).toFixed(2)}`);
  if (ledger.lowestCash) console.log(`Lowest cash at a day's end: ${ledger.lowestCash.balance.toFixed(2)} on ${ledger.lowestCash.date}`);
  console.log(`After the last row (${ledger.to ?? "?"}), against the closing read on ${profile.closing.date}:`);
  console.log(`  cash           ${ledger.cash.toFixed(2).padStart(12)}   closing ${D(profile.closing.cash).toFixed(2)}`);
  for (const holding of ledger.holdings) {
    const closing = profile.closing.holdings.find((entry) => entry.isin === holding.isin);
    console.log(`  ${holding.isin}   ${holding.units.toFixed().padStart(12)}   closing ${closing ? D(closing.units).toFixed() : "none"}   ${holding.name}`);
  }
}

async function main() {
  const [email] = args("user");
  const [profilePath] = args("profile");
  const filePaths = args("file");
  const commit = process.argv.includes("--commit");
  if (!profilePath || !filePaths.length || (commit && !email)) {
    throw new UsageError(
      `Usage: import-hargreaves.ts --profile <profile.json> --file <history.csv> [--file ...] [--user <email> [--commit]]\n${SCRIPT_UNLOCK_USAGE}`
    );
  }

  const profileText = readInput(`Reading ${profilePath}`, () => fs.readFileSync(profilePath, "utf8"));
  // The file is Latin-1: its header has a pound sign that is not valid UTF-8.
  const files = filePaths.map((filePath) => ({ name: path.basename(filePath), text: readInput(`Reading ${filePath}`, () => fs.readFileSync(filePath, "latin1")) }));
  const { plan, problems } = readInput("The files", () => planHargreavesImport({ profileName: path.basename(profilePath), profileText, files }));
  if (plan) printPlan(plan);
  if (!plan || problems.length) fail(problems);
  if (!email) {
    console.log("The files add up to the closing. No database was read; pass --user to check against the ledger.");
    return;
  }

  // Everything below needs the database; import it only now so the offline check has no need of one.
  const { prisma } = await import("@/lib/prisma");
  try {
    const { unlockScriptVault } = await import("@/lib/vault/context");
    const { checkHargreavesAgainstLedger, commitHargreavesImport } = await import("@/lib/import/hargreaves-loader");
    const { rebuildAfterLedgerChange } = await import("@/lib/valuation/jobs");
    const { context: vault } = await unlockScriptVault({ prisma });

    const check = await checkHargreavesAgainstLedger(prisma, vault, plan);
    console.log(`Account:     ${check.accountExists ? "exists" : "will be created"}`);
    console.log(`Classified:  ${Object.entries(check.dispositions).map(([key, count]) => `${key}=${count}`).join(" ") || "none"}`);
    for (const batch of check.fresh) console.log(`  ${batch.filename}: ${batch.fresh} of ${batch.rows} rows are new`);
    console.log(`Funds (${check.instruments.length}): ${tally(check.instruments.map((instrument) => instrument.status))}`);
    for (const instrument of check.instruments) console.log(`  ${instrument.status.padEnd(8)}  ${instrument.isin}  ${instrument.name ?? ""}`);
    if (check.problems.length) fail(check.problems);
    if (!commit) {
      console.log("Check only. Re-run with --commit to apply.");
      return;
    }

    const result = await commitHargreavesImport(prisma, vault, plan);
    for (const batch of result.batches) {
      console.log(
        batch.status === "committed"
          ? `${batch.filename}: batch ${batch.batchId} inserted=${batch.inserted} duplicate=${batch.duplicate}`
          : `${batch.filename}: nothing new`
      );
    }
    if (result.batches.some((batch) => batch.status === "committed")) {
      const { valuation } = await rebuildAfterLedgerChange(prisma, vault, { backfill: false });
      console.log(`Valuation rebuild: ${valuation.status}${"runId" in valuation && valuation.runId ? ` (run ${valuation.runId})` : ""}`);
    }
    const { closing } = result;
    if (closing.differences.length) {
      for (const difference of closing.differences) console.log(`  - ${difference}`);
      throw new ScriptRefusal("The ledger does not match the closing; inspect before going further");
    }
    console.log(`On ${closing.date} the ledger's cash (${closing.cash.toFixed(2)}) and ${closing.units.length} funds for this account match the closing.`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  // A refusal or a usage mistake prints its fixed message; anything else only its class and location.
  console.error(operatorErrorText(error));
  process.exitCode = 1;
});
