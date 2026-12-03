/**
 * Load Charles Schwab's brokerage and Equity Award Center exports into one ledger account.
 *
 *   npx tsx scripts/import-schwab.ts --profile <profile.json> \
 *     [--brokerage <transactions.csv>] [--awards <EquityAwardsCenter.csv>] [--user <email> [--commit]]
 *
 * The profile names the account and supplies what the exports lack (docs/importers/schwab.md):
 *
 *   { "account": { "institutionSlug": "schwab", "institutionName"?, "durableKey", "name",
 *                  "accountType", "currency" },
 *     "brokerageRef": "...111",            how the award export names the brokerage account
 *     "awardsRef": "...222",               how the brokerage export names the award account
 *     "instruments": { "<Symbol>": { "exchange", "figi"?, "name"? } },
 *     "vestFairMarketValues"?: { "YYYY-MM-DD": "<price>" },
 *     "externalJournals"?: { "<Description>": "<what it was>" },
 *     "openingCash"?: { "date", "amount", "evidence" },
 *     "expected"?: { "asOf", "source", "cash", "positions": { "<Symbol>": "<quantity>" } },
 *     "sources"?: { ... } }                where each of the above came from; not used here
 *
 * Three modes:
 *   - without --user, an offline check of the files against each other and the profile; no
 *     database. It refuses while the exports disagree with each other or with themselves (see
 *     src/lib/import/schwab.ts), while cash goes negative beyond what the rules explain, or while
 *     the closing cash and positions differ from `expected`;
 *   - with --user, also checks against that user's ledger, read-only: the stored account, the
 *     instrument catalogue, and every row's identity (a row that conflicts with the ledger stops it);
 *   - with --user and --commit, stores each exact file as a raw occurrence before its rows, commits
 *     one batch per file with rows the ledger lacks (all in one transaction, after the ledger check
 *     runs again inside it: all or nothing), compares the ledger's holdings and cash for the
 *     account with `expected`, and rebuilds the valuation.
 * Re-running, or running on a newer export, imports only rows the ledger lacks. Undo a batch with
 * scripts/rollback-import-batch.ts.
 *
 * Run on the host. The ledger modes need DATABASE_URL and DIRECT_DATABASE_URL pointing at
 * localhost, and unlock the user's vault with their password (PORTFOLYTICS_PASSWORD or a prompt)
 * or `--recovery-code`.
 */
import fs from "node:fs";
import path from "node:path";
import { D, Decimal } from "@/lib/decimal";
import { checkSchwabExports, schwabAccount, schwabProfileSchema, type SchwabFile, type SchwabParseResult, type SchwabProfile } from "@/lib/import/schwab";
import type { SchwabExportFiles, SchwabLedgerCheck } from "@/lib/import/schwab-import";
import { operatorErrorText, readInput, readProfile, ScriptRefusal, UsageError } from "@/lib/script-errors";
import { SCRIPT_UNLOCK_USAGE, unlockScriptVault } from "@/lib/vault/context";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function tally(values: string[] | Record<string, number> | undefined): string {
  if (!values) return "none";
  const counts = Array.isArray(values) ? values.reduce<Record<string, number>>((all, value) => ({ ...all, [value]: (all[value] ?? 0) + 1 }), {}) : values;
  return Object.entries(counts).map(([key, count]) => `${key}=${count}`).join(" ") || "none";
}

function printParse(parsed: SchwabParseResult, files: SchwabExportFiles, profile: SchwabProfile, rowsAfterExpected: number | null) {
  const account = schwabAccount(profile);
  const { transactions } = parsed;
  const sum = (type: string) => transactions.filter((tx) => tx.type === type).reduce((total, tx) => total.plus(D(tx.amount ?? 0)), new Decimal(0));
  for (const file of ["awards", "brokerage"] as const) {
    const result = parsed[file];
    const source = files[file];
    if (!result || !source) continue;
    console.log(
      `${`${file}:`.padEnd(12)} ${path.basename(source.filename)}  ${result.from} to ${result.to}  ${result.transactions.length} ledger rows, ` +
        `held out ${result.heldOut.length} (${tally(result.heldOut.map((row) => row.reason))})`
    );
  }
  console.log(`Account:     ${account.institutionSlug}:${account.durableKey} "${account.name}" ${account.accountType} ${account.currency}`);
  console.log(`Ledger rows: ${transactions.length} (${tally(transactions.map((tx) => tx.type))})`);
  console.log(
    `Deposits ${sum("DEPOSIT").toFixed(2)}  withdrawals ${sum("WITHDRAWAL").toFixed(2)}  dividends ${sum("DIVIDEND").toFixed(2)}  ` +
      `tax on dividends ${sum("TAX").toFixed(2)}  interest ${sum("INTEREST").toFixed(2)}  fees ${sum("FEE").toFixed(2)}`
  );
  for (const file of ["awards", "brokerage"] as const) {
    const vests = parsed.vests.filter((vest) => vest.file === file);
    if (!vests.length) continue;
    const shares = vests.reduce((total, vest) => total.plus(vest.shares), new Decimal(0));
    const value = vests.reduce((total, vest) => total.plus(vest.shares.mul(vest.fairMarketValue)), new Decimal(0));
    const fromProfile = new Set(vests.filter((vest) => vest.valueSource === "profile").map((vest) => vest.vestDate));
    console.log(
      `Vests delivered to the ${file} account: ${vests.length} lots on ${new Set(vests.map((vest) => vest.vestDate)).size} dates, ` +
        `${shares.toFixed()} shares worth ${value.toFixed(2)}` +
        (fromProfile.size ? `; fair market value from the profile for ${[...fromProfile].sort().join(", ")}` : "")
    );
  }
  if (parsed.lapseTaxRates.length) {
    const rates = parsed.lapseTaxRates.map((entry) => entry.rate).sort((a, b) => a.cmp(b));
    console.log(
      `Tax taken on ${rates.length} delivered vests, off their deposits: ${rates[0].mul(100).toFixed(2)}% to ${rates[rates.length - 1].mul(100).toFixed(2)}% of their value`
    );
  }
  if (parsed.lowestCash) console.log(`Lowest end-of-day cash: ${parsed.lowestCash.balance.toFixed(2)} on ${parsed.lowestCash.date}`);
  if (parsed.lowestLedgerCash?.balance.isNegative()) {
    console.log(
      `Lowest with tax on a vest owed: ${parsed.lowestLedgerCash.balance.toFixed(2)} on ${parsed.lowestLedgerCash.date} (the ledger's cash, short by the tax until the vest is sold)`
    );
  }
  console.log("After the last row:");
  console.log(`  cash         ${parsed.cash.toFixed(2)}`);
  for (const position of parsed.positions) {
    if (!position.quantity.isZero()) console.log(`  ${position.symbol.padEnd(12)} ${position.quantity.toFixed()}`);
  }
  if (profile.expected) {
    console.log(`Expected on ${profile.expected.asOf}: ${profile.expected.source} (compared with the rows up to that day)`);
    if (rowsAfterExpected) console.log(`  ${rowsAfterExpected} rows are dated after it: they are imported, and expected does not check them`);
  }
}

function printLedgerCheck(check: SchwabLedgerCheck) {
  console.log(`Ledger account ${check.accountKey}: ${check.accountExists ? "exists" : "will be created"}`);
  for (const file of ["awards", "brokerage"] as const) {
    if (check.dispositions[file]) console.log(`Classified ${file}: ${tally(check.dispositions[file])}`);
  }
  console.log(`Instruments (${check.instruments.length}):`);
  for (const instrument of [...check.instruments].sort((a, b) => a.symbol.localeCompare(b.symbol))) {
    console.log(`  ${instrument.status.padEnd(9)} ${instrument.symbol.padEnd(8)} ${instrument.exchange ?? ""}${instrument.figi ? `  figi ${instrument.figi}` : ""}`);
  }
}

function refuseOnProblems(problems: string[]) {
  if (!problems.length) return;
  console.log(`Problems (${problems.length}):`);
  for (const problem of problems.slice(0, 30)) console.log(`  - ${problem}`);
  if (problems.length > 30) console.log(`  ... and ${problems.length - 30} more`);
  throw new ScriptRefusal("Refusing to go further while there are problems");
}

async function main() {
  const email = arg("user");
  const profilePath = arg("profile");
  const paths: Record<SchwabFile, string | undefined> = { brokerage: arg("brokerage"), awards: arg("awards") };
  const commit = process.argv.includes("--commit");
  if (!profilePath || (!paths.brokerage && !paths.awards) || (commit && !email)) {
    throw new UsageError(
      "Usage: import-schwab.ts --profile <profile.json> [--brokerage <csv>] [--awards <csv>] [--user <email> [--commit]]\n" +
        "  without --user: offline check of the files and the profile (no database)\n" +
        "  --user: also check against the user's ledger (read-only); --commit: import\n" +
        SCRIPT_UNLOCK_USAGE
    );
  }

  const profile = readProfile(schwabProfileSchema, profilePath);
  const files: SchwabExportFiles = {};
  for (const file of ["brokerage", "awards"] as const) {
    const filePath = paths[file];
    if (filePath) files[file] = { filename: path.basename(filePath), content: readInput(`Reading ${filePath}`, () => fs.readFileSync(filePath, "utf8")) };
  }
  // The exports are read here in every mode, so a file the reader refuses says why before any database is opened.
  const offline = readInput("The exports", () => checkSchwabExports({ brokerage: files.brokerage?.content, awards: files.awards?.content }, profile));

  if (!email) {
    const { parsed, problems, rowsAfterExpected } = offline;
    printParse(parsed, files, profile, rowsAfterExpected);
    refuseOnProblems(problems);
    console.log("Offline check passed. Re-run with --user <email> to check against the ledger.");
    return;
  }

  // The ledger modes only: the offline check needs no database.
  const { prisma } = await import("@/lib/prisma");
  const { checkSchwabAgainstLedger, importSchwabExports } = await import("@/lib/import/schwab-import");
  try {
    const { context: vault } = await unlockScriptVault({ prisma });

    if (!commit) {
      const check = await checkSchwabAgainstLedger(prisma, vault, files, profile);
      printParse(check.parsed, files, profile, check.rowsAfterExpected);
      printLedgerCheck(check);
      refuseOnProblems(check.problems);
      console.log("Check only. Re-run with --commit to apply.");
      return;
    }

    const outcome = await importSchwabExports(prisma, vault, files, profile);
    printParse(outcome.check.parsed, files, profile, outcome.check.rowsAfterExpected);
    printLedgerCheck(outcome.check);
    if (outcome.status === "REFUSED") return refuseOnProblems(outcome.check.problems);
    for (const batch of outcome.batches) {
      if (batch.status === "NOTHING_NEW") console.log(`${batch.filename}: nothing new`);
      else {
        console.log(
          `${batch.filename}: batch ${batch.batchId} inserted=${batch.inserted} duplicate=${batch.duplicate} conflict=${batch.conflict} error=${batch.error}`
        );
      }
    }
    if (outcome.valuation) console.log(`Valuation rebuild: ${outcome.valuation}`);
    if (outcome.status === "LEDGER_DIFFERS") {
      for (const difference of outcome.ledgerDifferences) console.log(`  - the ledger's ${difference}`);
      throw new ScriptRefusal("The ledger does not match the expected closing state; inspect before going further");
    }
    if (profile.expected) console.log(`The ledger's cash and positions for this account match: ${profile.expected.source}`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  // A refusal or a usage mistake prints its fixed message; anything else only its class and location.
  console.error(operatorErrorText(error));
  process.exitCode = 1;
});
