/**
 * Read an Interactive Brokers activity statement (CSV) and check it against itself.
 *
 *   npx tsx scripts/check-ibkr-statement.ts --file <statement.csv> [--rows]
 *
 * Read-only and offline: it touches neither the database nor the network. It prints the
 * ledger rows the statement would become (with --rows, every row) and verifies that they
 * reproduce the statement's own ending cash in each currency and its open positions.
 * It exits non-zero when the statement cannot be trusted as a complete record.
 */
import fs from "node:fs";
import path from "node:path";
import { Decimal } from "@/lib/decimal";
import { parseIbkrStatement } from "@/lib/import/ibkr-statement";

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
  if (!filePath) throw new Error("Usage: check-ibkr-statement.ts --file <statement.csv> [--rows]");
  const content = fs.readFileSync(filePath, "utf8");
  const header = /^Account Information,Data,Account,(\S+?)\s*$/m.exec(content)?.[1] ?? "unknown";
  const parsed = parseIbkrStatement(content, {
    account: {
      institutionSlug: "interactive-brokers",
      durableKey: `num:${header}`,
      name: `Interactive Brokers (${header})`
    }
  });
  const { statement, transactions } = parsed;

  console.log(`File:        ${path.basename(filePath)}`);
  console.log(`Account:     ${statement.accountId}, base currency ${statement.baseCurrency}`);
  console.log(`Period:      ${statement.from} to ${statement.to}`);
  console.log(`Ledger rows: ${transactions.length} (${tally(transactions.map((tx) => tx.type))})`);
  console.log(`Currencies:  ${tally(transactions.map((tx) => tx.currency))}`);
  for (const [reason, count] of Object.entries(parsed.ignored)) console.log(`Ignored:     ${count} ${reason}`);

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

  console.log("Cash (opening + rows vs the statement's ending cash):");
  for (const line of parsed.cash) {
    console.log(
      `  ${line.currency}  opening ${line.starting.toFixed()}  rows give ${line.computed.toFixed()}  ` +
        `statement ${line.reported.toFixed()}  ${line.computed.minus(line.reported).abs().lt("0.000001") ? "ok" : "DIFFERENT"}`
    );
  }
  console.log("Positions (opening + trades vs the statement's open positions):");
  for (const position of parsed.positions) {
    console.log(
      `  ${position.symbol.padEnd(8)} opening ${position.prior.toFixed()}  trades give ${position.computed.toFixed()}  ` +
        `statement ${position.reported.toFixed()}  ${position.computed.eq(position.reported) ? "ok" : "DIFFERENT"}`
    );
  }

  if (parsed.problems.length) {
    console.log(`Problems (${parsed.problems.length}):`);
    for (const problem of parsed.problems) console.log(`  - ${problem}`);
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
