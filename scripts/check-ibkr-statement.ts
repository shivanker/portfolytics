/**
 * Read an Interactive Brokers activity statement (CSV) and check it against itself.
 *
 *   npx tsx scripts/check-ibkr-statement.ts --file <statement.csv> [--time-zone <IANA zone>] [--rows]
 *
 * Read-only and offline: it touches neither the database nor the network. It runs the same
 * format the upload flow uses (`src/lib/import/formats/ibkr-activity.ts`), prints the ledger rows
 * the statement would become (with --rows, every row), the rows it holds out and why, the
 * evidence it states, and verifies that the rows reproduce the statement's own ending cash in
 * each currency and its open positions. It exits non-zero when the statement cannot be trusted
 * as a complete record (a figure disagrees, or a row is held out). Times are read in US Eastern
 * unless `--time-zone` names the zone the statement is written in, as the upload form's option does.
 */
import fs from "node:fs";
import path from "node:path";
import { Decimal } from "@/lib/decimal";
import { getFormat } from "@/lib/import/formats";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function tally(values: string[]): string {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()].map(([key, count]) => `${key}=${count}`).join(" ") || "none";
}

function main() {
  const filePath = arg("file");
  if (!filePath) throw new Error("Usage: check-ibkr-statement.ts --file <statement.csv> [--time-zone <IANA zone>] [--rows]");
  const content = fs.readFileSync(filePath, "utf8");
  const format = getFormat("ibkr-activity-statement")!;
  if (!format.detect(content, path.basename(filePath))) throw new Error("Not an Interactive Brokers activity statement");
  const timeZone = arg("time-zone") ?? format.defaultTimeZone ?? undefined;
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
          `${tx.instrument?.symbol ?? ""}${tx.quantity ? ` qty ${tx.quantity}` : ""}  ${tx.description ?? ""}`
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

  if (!check.passed || parsed.heldOut.length) {
    if (check.problems.length) {
      console.log(`Problems (${check.problems.length}):`);
      for (const problem of check.problems) console.log(`  - ${problem}`);
    }
    if (!check.passed) console.log("The rows do not reproduce the statement's own totals.");
    if (parsed.heldOut.length) console.log("Some rows are held out, so the statement is not a complete record as imported.");
    process.exitCode = 1;
    return;
  }
  console.log("The statement's rows reproduce its ending cash and positions.");
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
