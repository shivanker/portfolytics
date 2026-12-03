/**
 * Import a Snowball Analytics export for an account whose export has no cash position.
 *
 *   npx tsx scripts/import-snowball.ts --file <export.csv> --profile <profile.json>
 *   npx tsx scripts/import-snowball.ts --user <email> --file <export.csv> --profile <profile.json> [--commit]
 *
 * The profile names the account and supplies identifiers the export lacks:
 *
 *   { "account": { "institutionSlug", "institutionName", "durableKey", "name",
 *                  "accountType", "currency" },
 *     "instruments": { "<Symbol column value>": { "figi"?, "name"? } },
 *     "supersededFrom"?: "YYYY-MM-DD", "supersededThrough"?: "YYYY-MM-DD",
 *     "keepDividendsWithoutHolding"?: true,
 *     "internalCash"?: { "switches"?: [ { "note", "trades": [ { "date", "fund", "side", "value" } ] } ],
 *                        "chargeSalesUpTo": "50.00" } }
 *
 * `institutionSlug` must be one of the institution catalogue's (src/lib/ledger/institutions.ts);
 * `institutionName` is accepted and not used. `supersededFrom` holds out every row dated on or
 * after that day, for an account whose own broker statement is loaded from then on.
 * `supersededThrough` holds out every row dated on or before that day, for an account whose own
 * statements are loaded up to then. `keepDividendsWithoutHolding` imports dividends on shares the
 * file never recorded buying, which are otherwise held out. `internalCash` is for an account that
 * pays nothing out (`accountType` PENSION): the trades of each named switch get no deposit or
 * withdrawal, and every other sale pays a charge and gets a fee; `chargeSalesUpTo` is required,
 * and a sale above it stops the import.
 * docs/importers/snowball.md explains each.
 *
 * Without --user this is the offline check: it reads the file under the profile and prints
 * counts, touching no database. With --user it also checks the rows against that user's ledger
 * (read-only): the file's holdings at `supersededThrough` against the ledger's, no row of another
 * source in the file's period, and no Snowball row of an earlier run that this run would not
 * write. It prints what would be imported, what is held out and why, and the positions the file
 * ends with. With --commit it stores the exact file as a raw occurrence, stages a batch, and
 * commits it. Re-running the same export, or a newer one that only adds rows, imports only rows
 * the ledger does not have; a re-run that would write any row differently (another cutoff, a
 * corrected export, a changed cash rule) is refused until the earlier batch is rolled back with
 * scripts/rollback-import-batch.ts.
 *
 * Run on the host with DATABASE_URL and DIRECT_DATABASE_URL pointing at localhost. Unlocks the
 * user's vault with their password (PORTFOLYTICS_PASSWORD or a prompt) or `--recovery-code`.
 */
import fs from "node:fs";
import path from "node:path";
import { D, Decimal } from "@/lib/decimal";
import { checkSnowballExport, snowballProfileSchema } from "@/lib/import/snowball";
import { operatorErrorText, readInput, readProfile, ScriptRefusal, UsageError } from "@/lib/script-errors";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function tally(values: string[]): string {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()].map(([key, count]) => `${key}=${count}`).join(" ") || "none";
}

async function main() {
  const email = arg("user");
  const filePath = arg("file");
  const profilePath = arg("profile");
  const commit = process.argv.includes("--commit");
  if (!filePath || !profilePath || (commit && !email)) {
    throw new UsageError("Usage: import-snowball.ts [--user <email>] --file <export.csv> --profile <profile.json> [--commit]\n--commit needs --user.");
  }

  const profile = readProfile(snowballProfileSchema, profilePath);
  const content = readInput(`Reading ${filePath}`, () => fs.readFileSync(filePath, "utf8"));
  const checked = readInput("The export", () => checkSnowballExport({ filename: path.basename(filePath), content }, profile));
  const transactions = checked.parsed?.transactions ?? [];
  const heldOut = checked.parsed?.heldOut ?? [];
  const sum = (type: string) => transactions.filter((tx) => tx.type === type).reduce((total, tx) => total.plus(D(tx.amount ?? 0)), new Decimal(0));

  console.log(`File:        ${checked.filename}`);
  console.log(`Account:     ${checked.accountKey} "${checked.account.name}" ${checked.account.accountType} ${checked.account.currency}`);
  console.log(`Ledger rows: ${transactions.length} (${tally(transactions.map((tx) => tx.type))})`);
  console.log(`Held out:    ${heldOut.length} (${tally(heldOut.map((row) => row.reason))})`);

  if (!email) {
    if (checked.parsed?.oversold.length) console.log(`Rows that leave a negative quantity: ${checked.parsed.oversold.length}`);
    if (checked.problems.length) {
      console.log(`Problems (${checked.problems.length}):`);
      for (const problem of checked.problems.slice(0, 20)) console.log(`  - ${problem}`);
      throw new ScriptRefusal("The offline check failed");
    }
    console.log("Offline check passed. Add --user to check against a ledger.");
    return;
  }

  const [{ prisma }, { SCRIPT_UNLOCK_USAGE, unlockScriptVault }, { checkSnowballAgainstLedger, commitSnowballExport }, { rebuildAfterLedgerChange }] = await Promise.all([
    import("@/lib/prisma"),
    import("@/lib/vault/context"),
    import("@/lib/import/snowball-load"),
    import("@/lib/valuation/jobs")
  ]);
  try {
    const { context: vault } = await unlockScriptVault({ prisma }).catch((error: unknown) => {
      throw new ScriptRefusal(`${operatorErrorText(error)}\n${SCRIPT_UNLOCK_USAGE}`);
    });
    const check = await checkSnowballAgainstLedger(prisma, vault, checked);

    console.log(`Ledger:      account ${check.account}; classified ${Object.entries(check.dispositions).map(([key, count]) => `${key}=${count}`).join(" ") || "none"}`);
    console.log(`Deposits ${sum("DEPOSIT").toFixed(2)}  withdrawals ${sum("WITHDRAWAL").toFixed(2)}  fees ${sum("FEE").toFixed(2)}  ` +
      `dividends ${sum("DIVIDEND").toFixed(2)}  cash left ${checked.cashLeft.map((cash) => `${cash.amount.toFixed(2)} ${cash.currency}`).join(", ") || "none"}`);
    console.log(`Instruments (${check.instruments.length}):`);
    for (const instrument of check.instruments) {
      const extra = instrument.status === "existing" ? (instrument.adds.length ? `  (adds ${instrument.adds.join(", ")})` : "") : instrument.figi ? `  figi=${instrument.figi}` : "";
      console.log(`  ${instrument.status.padEnd(9)} ${instrument.label}${extra}`);
    }
    for (const row of heldOut) {
      if (row.reason === "CUSTOM_PRICE" || row.reason === "CUSTOM_SETTINGS" || row.reason === "SUPERSEDED") continue;
      console.log(`  line ${row.line}: ${row.date} ${row.event} ${row.symbol} ${row.amount ? `${row.amount} ${row.currency} ` : ""}- ${row.reason}`);
    }
    console.log("Positions the file ends with:");
    for (const position of checked.parsed?.positions ?? []) {
      const where = position.instrument.exchange ? `:${position.instrument.exchange}` : "";
      if (!position.quantity.isZero()) console.log(`  ${`${position.symbol}${where}`.padEnd(20)} ${position.quantity.toFixed()}`);
    }
    if (checked.parsed?.oversold.length) {
      console.log(`Rows that leave a negative quantity (${checked.parsed.oversold.length}):`);
      for (const row of checked.parsed.oversold) console.log(`  line ${row.line}: ${row.date} ${row.symbol} ${row.quantity.toFixed()}`);
    }
    if (check.problems.length) {
      console.log(`Problems (${check.problems.length}):`);
      for (const problem of check.problems.slice(0, 20)) console.log(`  - ${problem}`);
      throw new ScriptRefusal("Refusing to commit while there are problems");
    }
    if (!commit) {
      console.log("Check only. Re-run with --commit to apply.");
      return;
    }

    const result = await commitSnowballExport(prisma, vault, checked);
    if (!result.batchId) {
      console.log("Nothing new to import.");
      return;
    }
    console.log(`Committed batch ${result.batchId}: inserted=${result.inserted} duplicate=${result.duplicate} conflict=${result.conflict} error=${result.error}`);
    const { valuation } = await rebuildAfterLedgerChange(prisma, vault, { backfill: false });
    console.log(`Valuation rebuild: ${valuation.status}${"runId" in valuation && valuation.runId ? ` (run ${valuation.runId})` : ""}`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  // A refusal or a usage mistake prints its fixed message; anything else only its class and location.
  console.error(operatorErrorText(error));
  process.exitCode = 1;
});
