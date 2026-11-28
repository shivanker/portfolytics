/**
 * Import a Snowball Analytics export for an account whose export has no cash position.
 *
 *   npx tsx scripts/import-snowball.ts --user <email> --file <export.csv> --profile <profile.json> [--commit]
 *
 * The profile names the account and supplies identifiers the export lacks:
 *
 *   { "account": { "institutionSlug", "institutionName", "durableKey", "name",
 *                  "accountType", "currency" },
 *     "instruments": { "<Symbol column value>": { "figi"?, "name"? } } }
 *
 * Without --commit this is a read-only check: it prints what would be imported, what is held
 * out and why, and the positions the file ends with. With --commit it stores the exact file
 * as a raw occurrence, stages a batch, and commits it. Re-running the same or a newer export
 * imports only rows the ledger does not have. Undo with scripts/rollback-import-batch.ts.
 *
 * Run on the host with DATABASE_URL and DIRECT_DATABASE_URL pointing at localhost. Unlocks the
 * user's vault with their password (PORTFOLYTICS_PASSWORD or a prompt) or `--recovery-code`.
 */
import fs from "node:fs";
import path from "node:path";
import { AccountType, RawPayloadKind, TransactionSource } from "@prisma/client";
import { z } from "zod";
import { D, Decimal } from "@/lib/decimal";
import { parseSnowballExport, SNOWBALL_PROVIDER } from "@/lib/import/snowball";
import { classifyCanonicalTransaction, commitImportBatch, createImportPreview } from "@/lib/ledger/ingestion";
import { findInstrumentByIdentity } from "@/lib/ledger/instruments";
import type { InstrumentIdentity } from "@/lib/ledger/types";
import { prisma } from "@/lib/prisma";
import { SCRIPT_UNLOCK_USAGE, unlockScriptVault } from "@/lib/vault/context";
import { findAccountByKey } from "@/lib/vault/repos/accounts";
import { storeRawPayload } from "@/lib/raw-payloads";
import { rebuildAfterLedgerChange } from "@/lib/valuation/jobs";

const profileSchema = z
  .object({
    account: z
      .object({
        institutionSlug: z.string().regex(/^[a-z0-9_-]+$/),
        institutionName: z.string().min(1),
        durableKey: z.string().min(1),
        name: z.string().min(1),
        accountType: z.nativeEnum(AccountType),
        currency: z.string().regex(/^[A-Z]{3}$/)
      })
      .strict(),
    instruments: z
      .record(z.string(), z.object({ figi: z.string().min(1).optional(), name: z.string().min(1).optional() }).strict())
      .default({})
  })
  .strict();

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function tally(values: string[]): string {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()].map(([key, count]) => `${key}=${count}`).join(" ") || "none";
}

function label(identity: InstrumentIdentity): string {
  return identity.symbol ? `${identity.symbol}:${identity.exchange}` : `${identity.isin} ${identity.name}`;
}

async function main() {
  const email = arg("user");
  const filePath = arg("file");
  const profilePath = arg("profile");
  const commit = process.argv.includes("--commit");
  if (!email || !filePath || !profilePath) {
    throw new Error(`Usage: import-snowball.ts --user <email> --file <export.csv> --profile <profile.json> [--commit]\n${SCRIPT_UNLOCK_USAGE}`);
  }

  const content = fs.readFileSync(filePath, "utf8");
  const profile = profileSchema.parse(JSON.parse(fs.readFileSync(profilePath, "utf8")));
  const { institutionName, ...account } = profile.account;
  const parsed = parseSnowballExport(content, { account, instruments: profile.instruments });
  const { transactions, heldOut } = parsed;

  const { context: vault, user } = await unlockScriptVault({ prisma });

  const problems: string[] = [];
  const durableKey = `${account.institutionSlug}:${account.durableKey}`;
  const existingAccount = await findAccountByKey(prisma, vault, durableKey);
  if (
    existingAccount &&
    (existingAccount.name !== account.name ||
      existingAccount.currency !== account.currency ||
      existingAccount.accountType !== account.accountType)
  ) {
    problems.push(
      `account ${durableKey} is stored as (${existingAccount.name}, ${existingAccount.currency}, ` +
        `${existingAccount.accountType}); committing this profile would overwrite it`
    );
  }

  // Instruments: say which the ledger already has and which this import would create.
  const identities = new Map<string, InstrumentIdentity>();
  for (const tx of transactions) if (tx.instrument) identities.set(label(tx.instrument), tx.instrument);
  const instrumentLines: string[] = [];
  for (const [key, identity] of identities) {
    const lookup = await findInstrumentByIdentity(prisma, identity);
    if (lookup.status === "RESOLVED") {
      const attach = lookup.aliasesToAttach.map((alias) => `${alias.aliasType}=${alias.aliasValue}`).join(", ");
      instrumentLines.push(`  existing  ${key}${attach ? `  (adds ${attach})` : ""}`);
    } else if (lookup.status === "UNRESOLVED") {
      instrumentLines.push(`  new       ${key}${identity.figi ? `  figi=${identity.figi}` : ""}`);
    } else {
      problems.push(`instrument ${key} is ${lookup.status}`);
    }
  }

  const dispositions: string[] = [];
  for (const tx of transactions) {
    const classified = await classifyCanonicalTransaction(prisma, vault, tx);
    dispositions.push(classified.disposition);
    if (classified.disposition === "CONFLICT" || classified.disposition === "INVALID") {
      problems.push(`${tx.externalId}: classified ${classified.disposition}`);
    }
  }
  const newCount = dispositions.filter((disposition) => disposition === "NEW").length;

  const sum = (type: string) =>
    transactions.filter((tx) => tx.type === type).reduce((total, tx) => total.plus(D(tx.amount ?? 0)), new Decimal(0));
  const cashLeft = transactions.reduce((total, tx) => total.plus(D(tx.amount ?? 0)), new Decimal(0));

  console.log(`File:        ${path.basename(filePath)}`);
  console.log(`Account:     ${durableKey} "${account.name}" ${account.accountType} ${account.currency}` +
    ` (${existingAccount ? "exists" : "will be created"})`);
  console.log(`Ledger rows: ${transactions.length} (${tally(transactions.map((tx) => tx.type))})`);
  console.log(`Classified:  ${tally(dispositions)}`);
  console.log(`Deposits ${sum("DEPOSIT").toFixed(2)}  withdrawals ${sum("WITHDRAWAL").toFixed(2)}  ` +
    `dividends ${sum("DIVIDEND").toFixed(2)}  cash left ${cashLeft.toFixed(2)}`);
  console.log(`Instruments (${identities.size}):`);
  for (const line of instrumentLines.sort()) console.log(line);
  console.log(`Held out:    ${heldOut.length} (${tally(heldOut.map((row) => row.reason))})`);
  for (const row of heldOut) {
    if (row.reason === "CUSTOM_PRICE" || row.reason === "CUSTOM_SETTINGS") continue;
    console.log(`  line ${row.line}: ${row.date} ${row.event} ${row.symbol} ` +
      `${row.amount ? `${row.amount} ${row.currency} ` : ""}- ${row.reason}`);
  }
  console.log("Positions the file ends with:");
  for (const position of parsed.positions) {
    if (!position.quantity.isZero()) console.log(`  ${position.symbol.padEnd(14)} ${position.quantity.toFixed()}`);
  }
  if (parsed.oversold.length) {
    console.log(`Rows that leave a negative quantity (${parsed.oversold.length}):`);
    for (const row of parsed.oversold) console.log(`  line ${row.line}: ${row.date} ${row.symbol} ${row.quantity.toFixed()}`);
  }
  if (!cashLeft.isZero()) problems.push(`the import would leave ${cashLeft.toFixed(2)} of cash in a cash-less account`);

  if (problems.length) {
    console.log(`Problems (${problems.length}):`);
    for (const problem of problems.slice(0, 20)) console.log(`  - ${problem}`);
    throw new Error("Refusing to commit while there are problems");
  }
  if (!commit) {
    console.log("Check only. Re-run with --commit to apply.");
    return;
  }
  if (newCount === 0) {
    console.log("Nothing new to import.");
    return;
  }

  // resolveAccount() names a new institution after its slug; give it the profile's name first.
  await prisma.institution.upsert({
    where: { slug: account.institutionSlug },
    update: {},
    create: { slug: account.institutionSlug, name: institutionName }
  });

  const filename = path.basename(filePath);
  const raw = await storeRawPayload({
    prisma,
    vault,
    kind: RawPayloadKind.CSV_TEXT,
    provider: SNOWBALL_PROVIDER,
    sourceRef: filename,
    content,
    metadata: {
      filename,
      profile,
      heldOut: heldOut.filter((row) => row.reason !== "CUSTOM_PRICE" && row.reason !== "CUSTOM_SETTINGS"),
      heldOutCounts: tally(heldOut.map((row) => row.reason))
    }
  });
  const preview = await createImportPreview({
    prisma,
    vault,
    filename,
    rawPayloadId: raw.id,
    provider: SNOWBALL_PROVIDER,
    source: TransactionSource.CSV,
    transactions
  });
  if (preview.rows.some((row) => row.disposition === "CONFLICT" || row.disposition === "INVALID")) {
    throw new Error(`Batch ${preview.id} staged but not committed: some rows conflict or are invalid`);
  }
  const committed = await commitImportBatch(prisma, vault, preview.id);
  console.log(
    `Committed batch ${committed.id}: inserted=${committed.insertedCount} ` +
      `duplicate=${committed.duplicateCount} conflict=${committed.conflictCount} error=${committed.errorCount}`
  );
  if (committed.insertedCount !== newCount) {
    throw new Error("Committed row count differs from the check; inspect the batch");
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
