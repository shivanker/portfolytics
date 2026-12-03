/**
 * Read Interactive Brokers activity statements (CSV), check each against itself, and check that
 * they follow on from each other.
 *
 *   npx tsx scripts/check-ibkr-statement.ts --file <statement.csv> [--file <next.csv> ...] [--time-zone <IANA zone>] [--rows]
 *
 * Read-only and offline: it touches neither the database nor the network. For each file it runs
 * the same format the upload flow uses (`src/lib/import/formats/ibkr-activity.ts`), prints the
 * ledger rows the statement would become (with --rows, every row), the rows it holds out and
 * why, the evidence it states, and verifies that the rows reproduce the statement's own ending
 * cash in each currency and its open positions. With several files, it then checks each
 * account's statements as a chain (`checkIbkrStatementChain`): no gap or overlap between periods,
 * and every statement's ending cash and positions equal the next one's opening. It exits non-zero
 * when a statement cannot be trusted as a complete record (a figure disagrees, or a row is held
 * out) or the chain does not line up. Times are read in US Eastern unless `--time-zone` names the
 * zone the statements are written in, as the upload form's option does.
 */
import fs from "node:fs";
import path from "node:path";
import { Decimal } from "@/lib/decimal";
import { getFormat } from "@/lib/import/formats";
import { checkIbkrStatementChain, parseIbkrStatement, type IbkrStatementResult } from "@/lib/import/ibkr-statement";
import { operatorErrorText, UsageError } from "@/lib/script-errors";

const USAGE = "Usage: check-ibkr-statement.ts --file <statement.csv> [--file <next.csv> ...] [--time-zone <IANA zone>] [--rows]";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function args(name: string): string[] {
  return process.argv.flatMap((value, index) => (value === `--${name}` && process.argv[index + 1] ? [process.argv[index + 1]] : []));
}

function tally(values: string[]): string {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()].map(([key, count]) => `${key}=${count}`).join(" ") || "none";
}

/** Checks one file and prints what it found; returns its parse for the chain, and whether it is a complete record. */
function checkFile(filePath: string, zoneArg: string | undefined): { result: IbkrStatementResult; ok: boolean } {
  let content: string;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    throw new UsageError(`Cannot read the file ${filePath}`);
  }
  const format = getFormat("ibkr-activity-statement")!;
  if (!format.detect(content, path.basename(filePath))) throw new UsageError(`${path.basename(filePath)}: not an Interactive Brokers activity statement`);
  const timeZone = zoneArg ?? format.defaultTimeZone ?? undefined;
  const parsed = format.parse(content, timeZone ? { timeZone } : {});
  const { transactions } = parsed;
  const check = parsed.check!(transactions);

  console.log(`File:        ${path.basename(filePath)}`);
  console.log(`Account:     ${parsed.accounts[0].brokerAccountRef}, base currency ${parsed.accounts[0].currency}`);
  console.log(`Period:      ${parsed.period?.from} to ${parsed.period?.to}`);
  console.log(`Time zone:   ${timeZone}`);
  console.log(`Ledger rows: ${transactions.length} (${tally(transactions.map((tx) => tx.type))})`);
  console.log(`Currencies:  ${tally(transactions.map((tx) => tx.currency))}`);
  for (const note of parsed.notes) console.log(`Note:        ${note}`);

  if (process.argv.includes("--rows")) {
    console.log("Rows:");
    for (const tx of transactions) {
      console.log(
        `  ${tx.tradeDate.toISOString().slice(0, 19)}Z ${tx.type.padEnd(10)} ` +
          `${new Decimal(tx.amount ?? 0).toFixed().padStart(18)} ${tx.currency} ` +
          `${tx.instrument?.symbol ?? tx.instrument?.name ?? ""}${tx.quantity ? ` qty ${tx.quantity}` : ""}  ${tx.description ?? ""}`
      );
    }
  }

  console.log(`Held out:    ${parsed.heldOut.length}`);
  for (const row of parsed.heldOut) console.log(`  ${row.location}: ${row.reason}`);

  console.log("Cash (opening + rows vs the statement's ending cash):");
  for (const figure of check.figures.filter((f) => f.kind === "cash")) {
    console.log(`  ${figure.label}  opening ${figure.opening.toFixed()}  rows give ${figure.computed.toFixed()}  statement ${figure.reported.toFixed()}  ${figure.ok ? "ok" : "DIFFERENT"}`);
  }
  console.log("Positions (opening + trades vs the statement's open positions):");
  for (const figure of check.figures.filter((f) => f.kind === "position")) {
    console.log(`  ${figure.label.padEnd(8)} opening ${figure.opening.toFixed()}  trades give ${figure.computed.toFixed()}  statement ${figure.reported.toFixed()}  ${figure.ok ? "ok" : "DIFFERENT"}`);
  }
  for (const evidence of parsed.evidence) {
    console.log(
      `Evidence:    as of ${evidence.asOf.toISOString()}: ${evidence.positions ? `${evidence.positions.length} positions` : "positions not complete"}, ` +
        `${evidence.cash ? `${evidence.cash.length} cash balances` : "no cash"}${evidence.note ? ` (${evidence.note})` : ""}`
    );
  }

  const ok = check.passed && !parsed.heldOut.length;
  if (!ok) {
    if (check.problems.length) {
      console.log(`Problems (${check.problems.length}):`);
      for (const problem of check.problems) console.log(`  - ${problem}`);
    }
    if (!check.passed) console.log("The rows do not reproduce the statement's own totals.");
    if (parsed.heldOut.length) console.log("Some rows are held out, so the statement is not a complete record as imported.");
  } else {
    console.log("The statement's rows reproduce its ending cash and positions.");
  }
  // The chain compares the parser's own figures (positions keyed by contract id), read in the same zone.
  const result = parseIbkrStatement(content, { account: parsed.accounts[0], timeZone });
  return { result, ok };
}

function main() {
  const files = args("file");
  if (!files.length) throw new UsageError(USAGE);
  const zoneArg = arg("time-zone");
  const checked = files.map((file, index) => {
    if (index > 0) console.log("");
    return checkFile(file, zoneArg);
  });
  let ok = checked.every((entry) => entry.ok);

  if (checked.length > 1) {
    const byAccount = new Map<string, IbkrStatementResult[]>();
    for (const { result } of checked) byAccount.set(result.statement.accountId, [...(byAccount.get(result.statement.accountId) ?? []), result]);
    console.log("");
    for (const [account, statements] of byAccount) {
      if (statements.length < 2) {
        console.log(`Chain:       ${account}: one statement, nothing to chain`);
        continue;
      }
      const problems = checkIbkrStatementChain(statements);
      const periods = [...statements].sort((a, b) => (a.statement.from < b.statement.from ? -1 : 1)).map((s) => `${s.statement.from}..${s.statement.to}`);
      if (!problems.length) {
        console.log(`Chain:       ${account}: ${statements.length} statements follow on from each other (${periods.join(", ")})`);
        continue;
      }
      ok = false;
      console.log(`Chain:       ${account}: ${problems.length} problem${problems.length === 1 ? "" : "s"} (${periods.join(", ")})`);
      for (const problem of problems) console.log(`  - ${problem}`);
    }
  }
  if (!ok) process.exitCode = 1;
}

try {
  main();
} catch (error) {
  // A refusal or a usage mistake prints its fixed message; anything else only its class and location.
  console.error(operatorErrorText(error));
  process.exitCode = 1;
}
