/**
 * Roll back one import batch through the import engine.
 *
 *   npx tsx scripts/rollback-import-batch.ts --user <email> --batch <id> [--commit]
 *
 * Without --commit it only reports what the batch holds. The engine refuses a rollback
 * while another committed batch confirms this batch's transactions as duplicates.
 *
 * Run on the host with DATABASE_URL and DIRECT_DATABASE_URL pointing at localhost. Unlocks the
 * user's vault with their password (PORTFOLYTICS_PASSWORD or a prompt) or `--recovery-code`.
 */
import { rollbackImportBatch } from "@/lib/ledger/ingestion";
import { prisma } from "@/lib/prisma";
import { SCRIPT_UNLOCK_USAGE, unlockScriptVault } from "@/lib/vault/context";
import { getImportBatch } from "@/lib/vault/repos/import-batches";
import { countTransactions } from "@/lib/vault/repos/transactions";
import { rebuildAfterLedgerChange } from "@/lib/valuation/jobs";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

async function main() {
  const email = arg("user");
  const batchId = arg("batch");
  if (!email || !batchId) {
    throw new Error(`Usage: rollback-import-batch.ts --user <email> --batch <id> [--commit]\n${SCRIPT_UNLOCK_USAGE}`);
  }

  const { context: vault } = await unlockScriptVault({ prisma });

  const batch = await getImportBatch(prisma, vault, batchId);
  if (!batch) throw new Error(`Import batch ${batchId} not found for this user`);

  console.log(
    `Batch ${batch.id}: ${batch.source} ${batch.status}, file ${batch.filename ?? "-"}, ` +
      `${await countTransactions(prisma, vault, { importBatchId: batch.id })} transactions`
  );
  if (!process.argv.includes("--commit")) {
    console.log("Check only. Re-run with --commit to roll back.");
    return;
  }

  const rolledBack = await rollbackImportBatch(prisma, vault, batch.id);
  const remaining = await countTransactions(prisma, vault, { importBatchId: batch.id });
  console.log(`Batch ${rolledBack.id} is ${rolledBack.status}; ${remaining} transactions remain`);
  const { valuation } = await rebuildAfterLedgerChange(prisma, vault, { backfill: false });
  console.log(`Valuation rebuild: ${valuation.status}${"runId" in valuation && valuation.runId ? ` (run ${valuation.runId})` : ""}`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
