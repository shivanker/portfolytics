/**
 * Apply a ledger correction file through the import engine.
 *
 *   npx tsx scripts/import-corrections.ts --user <email> --file <path> [--new-instruments] [--commit]
 *
 * Without --commit this is a read-only check: it validates the file and reports how each
 * row would be classified. With --commit it stores the file as a raw occurrence, stages a
 * batch, and commits it only if every row is new. Undo with the batch's rollback.
 *
 * A correction normally names instruments the catalogue already has, so that a mistyped symbol
 * cannot make a second copy of one. --new-instruments lets a row add an instrument the catalogue
 * lacks (shares that arrived by an in-kind transfer and were never traded in a statement), but
 * only one the row names by a valid ISIN or FIGI (check digits that agree) and gives a name.
 *
 * Run on the host with DATABASE_URL and DIRECT_DATABASE_URL pointing at localhost. Unlocks the
 * user's vault with their password (PORTFOLYTICS_PASSWORD or a prompt) or `--recovery-code`.
 */
import fs from "node:fs";
import path from "node:path";
import { RawPayloadKind, TransactionSource } from "@prisma/client";
import { CORRECTION_PROVIDER, parseCorrectionFile } from "@/lib/import/corrections";
import { classifyCanonicalTransaction, commitImportBatch, createImportPreview } from "@/lib/ledger/ingestion";
import { isIsin, isValidFigi } from "@/lib/ledger/identifiers";
import { findInstrumentByIdentity } from "@/lib/ledger/instruments";
import { prisma } from "@/lib/prisma";
import { SCRIPT_UNLOCK_USAGE, unlockScriptVault } from "@/lib/vault/context";
import { findAccountByKey } from "@/lib/vault/repos/accounts";
import { storeRawPayload } from "@/lib/raw-payloads";
import { rebuildAfterLedgerChange } from "@/lib/valuation/jobs";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function tally(values: string[]): string {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()].map(([key, count]) => `${key}=${count}`).join(" ");
}

async function main() {
  const email = arg("user");
  const filePath = arg("file");
  const commit = process.argv.includes("--commit");
  const newInstruments = process.argv.includes("--new-instruments");
  if (!email || !filePath) {
    throw new Error(`Usage: import-corrections.ts --user <email> --file <path> [--new-instruments] [--commit]\n${SCRIPT_UNLOCK_USAGE}`);
  }

  const content = fs.readFileSync(filePath, "utf8");
  const { file, transactions } = parseCorrectionFile(content);

  const { context: vault, user } = await unlockScriptVault({ prisma });

  // A correction repairs an existing account; a typo in the key must not create a new one.
  const durableKey = `${file.account.institutionSlug}:${file.account.durableKey}`;
  const account = await findAccountByKey(prisma, vault, durableKey);
  if (!account) throw new Error(`Account ${durableKey} does not exist for this user`);
  if (account.name !== file.account.name || account.currency !== file.account.currency) {
    throw new Error(
      `Account name/currency in the file (${file.account.name}, ${file.account.currency}) must equal ` +
        `the stored account (${account.name}, ${account.currency}); committing would overwrite them`
    );
  }

  const problems: string[] = [];
  const dispositions: string[] = [];
  const added = new Set<string>();
  for (const tx of transactions) {
    const classified = await classifyCanonicalTransaction(prisma, vault, tx);
    dispositions.push(classified.disposition);
    if (classified.disposition !== "NEW") {
      problems.push(`${tx.externalId}: classified ${classified.disposition}`);
    }
    if (tx.instrument) {
      // Corrections attach to instruments the ledger already knows; never mint a twin.
      const lookup = await findInstrumentByIdentity(prisma, tx.instrument);
      // A new instrument must be named by an identifier that is valid (the file's identity was already
      // checked whole by parseCorrectionFile), not merely present.
      const upper = (value: string | undefined) => value?.trim().toUpperCase() ?? "";
      const namedByIdentifier = isIsin(upper(tx.instrument.isin)) || isValidFigi(upper(tx.instrument.figi));
      if (lookup.status === "UNRESOLVED" && newInstruments && namedByIdentifier && tx.instrument.name) {
        added.add(tx.instrument.isin ?? tx.instrument.figi ?? "");
      } else if (lookup.status !== "RESOLVED") {
        problems.push(
          `${tx.externalId}: instrument ${tx.instrument.symbol} is ${lookup.status}` +
            (lookup.status === "UNRESOLVED" ? " (--new-instruments adds one named by a valid ISIN or FIGI with a name)" : "")
        );
      } else if (lookup.aliasesToAttach.length) {
        problems.push(
          `${tx.externalId}: instrument ${tx.instrument.symbol} would gain aliases ` +
            JSON.stringify(lookup.aliasesToAttach)
        );
      }
    }
  }

  console.log(`Correction: ${file.title}`);
  console.log(`Account:    ${durableKey}`);
  console.log(`Rows:       ${transactions.length} (${tally(transactions.map((tx) => tx.type))})`);
  console.log(`Classified: ${tally(dispositions)}`);
  if (added.size) console.log(`Instruments the catalogue lacks, to be added: ${added.size}`);
  if (problems.length) {
    console.log(`Problems (${problems.length}):`);
    for (const problem of problems.slice(0, 20)) console.log(`  - ${problem}`);
    throw new Error("Refusing to commit while rows are not cleanly new");
  }
  if (!commit) {
    console.log("Check only. Re-run with --commit to apply.");
    return;
  }

  const filename = path.basename(filePath);
  const raw = await storeRawPayload({
    prisma,
    vault,
    kind: RawPayloadKind.MANUAL_JSON,
    provider: CORRECTION_PROVIDER,
    sourceRef: filename,
    content,
    metadata: { filename, title: file.title, reason: file.reason }
  });
  const preview = await createImportPreview({
    prisma,
    vault,
    filename,
    rawPayloadId: raw.id,
    provider: CORRECTION_PROVIDER,
    source: TransactionSource.MANUAL,
    transactions
  });
  if (preview.rows.some((row) => row.disposition !== "NEW")) {
    throw new Error(`Batch ${preview.id} staged but not committed: some rows are no longer new`);
  }
  const committed = await commitImportBatch(prisma, vault, preview.id);
  console.log(
    `Committed batch ${committed.id}: inserted=${committed.insertedCount} ` +
      `duplicate=${committed.duplicateCount} conflict=${committed.conflictCount} error=${committed.errorCount}`
  );
  if (committed.insertedCount !== transactions.length) {
    throw new Error("Committed row count differs from the file; inspect the batch");
  }
  const { valuation } = await rebuildAfterLedgerChange(prisma, vault, { backfill: false });
  console.log(`Valuation rebuild: ${valuation.status}${"runId" in valuation && valuation.runId ? ` (run ${valuation.runId})` : ""}`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
