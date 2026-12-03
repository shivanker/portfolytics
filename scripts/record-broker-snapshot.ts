/**
 * Record what a broker shows for an account as reconciliation evidence, for an account with
 * no statement that states its positions (the user reads the figures off the broker's site).
 *
 *   npx tsx scripts/record-broker-snapshot.ts --file <snapshot.json> \
 *     [--user <email> --account <institution slug>:<durable key> [--commit]]
 *
 * The file lists every position and every cash balance the broker shows
 * (docs/importers/broker-snapshot-file.md):
 *
 *   { "asOf": "2026-01-15T09:30:00Z",
 *     "note"?: "where the figures came from",
 *     "positions": [ { "isin": "<ISIN>" | "figi": "<FIGI>" | "symbol": "<ticker>",
 *                      "quantity": "120.5", "marketValue"?: "1234.56", "currency"?: "GBP",
 *                      "note"?: "..." } ],
 *     "cashBalances": [ { "currency": "GBP", "balance": "10.00" } ] }
 *
 * Each list given is taken as complete: a holding the ledger has and the file lacks is compared
 * against zero. The ledger side is the account as of "asOf": its rows traded up to that instant.
 * A currency is an upper-case ISO code; give pence as pounds ("GBp" is refused). The file may be
 * at most 1,000,000 bytes, as in the app. A position names its instrument by exactly one of "isin", "figi", or "symbol"
 * (or "instrumentId", as the app's form does), and it must be an instrument the user has traded
 * or recorded evidence for. The notes are kept with the file's text, sealed, and not shown
 * anywhere else.
 *
 * With only --file it checks the file's format and touches no database. With --user and
 * --account it also prints the broker's figures beside the ledger's (read-only). With --commit
 * it records the file through the same path as the app's manual evidence form: the exact text
 * is stored as a raw payload, then the positions and cash as broker evidence, which the next
 * reconciliation run compares with the ledger. Evidence never changes the ledger.
 *
 * Run on the host with DATABASE_URL and DIRECT_DATABASE_URL pointing at localhost. Unlocks the
 * user's vault with their password (PORTFOLYTICS_PASSWORD or a prompt) or `--recovery-code`.
 */
import fs from "node:fs";
import { readBrokerSnapshotFile } from "@/lib/ledger/broker-snapshot-file";
import { MAX_MANUAL_SNAPSHOT_BYTES } from "@/lib/ledger/manual-snapshots";
import { SCRIPT_UNLOCK_USAGE } from "@/lib/vault/context";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

async function main() {
  const email = arg("user");
  const accountKey = arg("account");
  const filePath = arg("file");
  const commit = process.argv.includes("--commit");
  if (!filePath || Boolean(email) !== Boolean(accountKey) || (commit && !email)) {
    throw new Error(
      `Usage: record-broker-snapshot.ts --file <snapshot.json> [--user <email> --account <institution slug>:<durable key> [--commit]]\n${SCRIPT_UNLOCK_USAGE}`
    );
  }
  // The size limit the evidence path applies, before the file is read at all.
  if (fs.statSync(filePath).size > MAX_MANUAL_SNAPSHOT_BYTES) {
    throw new Error(`The file is larger than ${MAX_MANUAL_SNAPSHOT_BYTES} bytes, the most a snapshot may be`);
  }
  const content = fs.readFileSync(filePath, "utf8");
  const { summary } = readBrokerSnapshotFile(content);
  const counts = (record: Record<string, number> | null) =>
    record === null ? "none given" : Object.entries(record).map(([key, count]) => `${key}=${count}`).join(" ") || "an empty list";
  console.log(`File:      as of ${summary.asOf.toISOString()}`);
  console.log(`Positions: ${counts(summary.positions)}`);
  console.log(`Cash:      ${summary.cashBalances === null ? "none given" : `${summary.cashBalances} balances`}`);
  console.log(`Notes:     ${summary.notes}`);
  if (!email || !accountKey) {
    console.log("The file's format is valid. No database was read; pass --user and --account to compare it with the ledger.");
    return;
  }

  const { prisma } = await import("@/lib/prisma");
  try {
    const { unlockScriptVault } = await import("@/lib/vault/context");
    const { compareBrokerSnapshotFile, recordBrokerSnapshotFile } = await import("@/lib/ledger/broker-snapshot-file");
    const { context: vault } = await unlockScriptVault({ prisma });

    const comparison = await compareBrokerSnapshotFile(prisma, vault, { accountKey, content });
    console.log(`Account: ${accountKey} "${comparison.account.name}", broker figures as of ${comparison.asOf.toISOString()}`);
    console.log(`${"".padEnd(52)} ${"ledger".padStart(16)} ${"broker".padStart(16)} ${"broker - ledger".padStart(16)}`);
    for (const row of comparison.rows) {
      const places = row.kind === "cash" ? 2 : 4;
      console.log(
        `${row.label.slice(0, 52).padEnd(52)} ${row.ledger.toFixed(places).padStart(16)} ${row.broker.toFixed(places).padStart(16)} ` +
          `${row.broker.minus(row.ledger).toFixed(places).padStart(16)}`
      );
    }
    const differing = comparison.rows.filter((row) => row.differs).length;
    console.log(differing ? `${differing} of these differ.` : "The ledger matches the broker.");
    if (comparison.problems.length) {
      for (const problem of comparison.problems) console.log(`  - ${problem}`);
      throw new Error("Refusing to record a snapshot with problems");
    }
    if (!commit) {
      console.log("Check only. Re-run with --commit to record the snapshot as evidence.");
      return;
    }
    const { recorded } = await recordBrokerSnapshotFile(prisma, vault, { accountKey, content });
    console.log(
      `Recorded snapshot set ${recorded.snapshotSetId}: ${recorded.positionCount} positions, ${recorded.cashBalanceCount} cash balances. ` +
        "The next reconciliation run compares the ledger with it."
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
