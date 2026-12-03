/**
 * What `scripts/import-snowball.ts` does once a Snowball export has passed the offline check
 * (`checkSnowballExport` in `./snowball.ts`): check it against one user's ledger (read-only), and
 * commit it as one batch through the vault.
 *
 * The export is stored verbatim as the batch's raw payload before any of its rows is written
 * (docs/ARCHITECTURE.md "Ingestion Flow" step 1). Re-running the same or a newer export imports
 * only rows the ledger does not have. Undo with `scripts/rollback-import-batch.ts`.
 *
 * Nothing here logs; both functions return counts, statuses, and problems for the caller to
 * print. Problems name symbols, dates, and figures, so they are for the person running the
 * loader on their own host, never for a log line.
 */
import { RawPayloadKind, TransactionSource, type PrismaClient } from "@prisma/client";
import { SNOWBALL_PROVIDER, type CheckedSnowballExport } from "@/lib/import/snowball";
import { classifyCanonicalTransaction, commitImportBatch, createImportPreview } from "@/lib/ledger/ingestion";
import { findInstrumentByIdentity } from "@/lib/ledger/instruments";
import type { InstrumentIdentity } from "@/lib/ledger/types";
import { storeRawPayload } from "@/lib/raw-payloads";
import type { VaultContext } from "@/lib/vault/context";
import { findAccountByKey } from "@/lib/vault/repos/accounts";

export type SnowballLedgerCheck = {
  account: "exists" | "will be created";
  /** Every row's classification against the ledger, counted (NEW, DUPLICATE, CONFLICT, INVALID). */
  dispositions: Record<string, number>;
  /** Rows the ledger does not have yet. */
  newCount: number;
  instruments: Array<{ label: string; status: "existing" | "new"; adds: string[]; figi?: string }>;
  /** Everything that stops a commit, the offline check's problems included; empty when it may go ahead. */
  problems: string[];
};

export type SnowballCommitResult = {
  check: SnowballLedgerCheck;
  /** Null when the ledger already had every row (then nothing is stored). */
  batchId: string | null;
  rawPayloadId: string | null;
  inserted: number;
  duplicate: number;
  conflict: number;
  error: number;
};

/** Thrown by `commitSnowballExport` when the check finds problems; nothing has been written. */
export class SnowballImportRefused extends Error {
  constructor(readonly problems: string[]) {
    super(`Refusing to import while there are problems (${problems.length})`);
    this.name = "SnowballImportRefused";
  }
}

function tally(values: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

function instrumentLabel(identity: InstrumentIdentity): string {
  return identity.symbol ? `${identity.symbol}:${identity.exchange}` : `${identity.isin} ${identity.name}`;
}

/** The rows held out that the raw payload's metadata lists (custom prices and settings are only counted). */
function listedHeldOut(checked: CheckedSnowballExport) {
  return (checked.parsed?.heldOut ?? []).filter((row) => row.reason !== "CUSTOM_PRICE" && row.reason !== "CUSTOM_SETTINGS");
}

/**
 * The export against the user's ledger, read-only: the stored account must match the profile,
 * every instrument must resolve to one catalogue instrument or none, and no row may conflict
 * with the ledger or be invalid.
 */
export async function checkSnowballAgainstLedger(prisma: PrismaClient, vault: VaultContext, checked: CheckedSnowballExport): Promise<SnowballLedgerCheck> {
  const problems = [...checked.problems];
  const { account, accountKey } = checked;
  const transactions = checked.parsed?.transactions ?? [];
  const existing = await findAccountByKey(prisma, vault, accountKey);
  if (existing && (existing.name !== account.name || existing.currency !== account.currency || existing.accountType !== account.accountType)) {
    problems.push(`account ${accountKey} is stored as (${existing.name}, ${existing.currency}, ${existing.accountType}); committing this profile would overwrite it`);
  }

  const identities = new Map<string, InstrumentIdentity>();
  for (const tx of transactions) if (tx.instrument) identities.set(instrumentLabel(tx.instrument), tx.instrument);
  const instruments: SnowballLedgerCheck["instruments"] = [];
  for (const [label, identity] of identities) {
    const lookup = await findInstrumentByIdentity(prisma, identity);
    if (lookup.status === "RESOLVED") {
      instruments.push({ label, status: "existing", adds: lookup.aliasesToAttach.map((alias) => `${alias.aliasType}=${alias.aliasValue}`) });
    } else if (lookup.status === "UNRESOLVED") {
      instruments.push({ label, status: "new", adds: [], ...(identity.figi ? { figi: identity.figi } : {}) });
    } else {
      problems.push(`instrument ${label} is ${lookup.status}`);
    }
  }

  const dispositions: string[] = [];
  for (const tx of transactions) {
    const classified = await classifyCanonicalTransaction(prisma, vault, tx);
    dispositions.push(classified.disposition);
    if (classified.disposition === "CONFLICT" || classified.disposition === "INVALID") problems.push(`${tx.externalId}: classified ${classified.disposition}`);
  }

  return {
    account: existing ? "exists" : "will be created",
    dispositions: tally(dispositions),
    newCount: dispositions.filter((disposition) => disposition === "NEW").length,
    instruments: instruments.sort((a, b) => a.label.localeCompare(b.label)),
    problems
  };
}

/**
 * Checks, then commits: the export is stored as a raw payload and one batch is staged and
 * committed with its rows, unless the ledger already has every one of them (then nothing is
 * stored). Throws `SnowballImportRefused`, having written nothing, when the check finds problems.
 * The caller rebuilds the valuation (`rebuildAfterLedgerChange`) after a batch is committed.
 */
export async function commitSnowballExport(prisma: PrismaClient, vault: VaultContext, checked: CheckedSnowballExport): Promise<SnowballCommitResult> {
  const check = await checkSnowballAgainstLedger(prisma, vault, checked);
  if (check.problems.length || !checked.parsed) throw new SnowballImportRefused(check.problems);
  const { transactions, heldOut } = checked.parsed;
  if (check.newCount === 0) {
    return { check, batchId: null, rawPayloadId: null, inserted: 0, duplicate: transactions.length, conflict: 0, error: 0 };
  }

  const raw = await storeRawPayload({
    prisma,
    vault,
    kind: RawPayloadKind.CSV_TEXT,
    provider: SNOWBALL_PROVIDER,
    sourceRef: checked.filename,
    content: checked.content,
    metadata: {
      filename: checked.filename,
      profile: checked.profile,
      heldOut: listedHeldOut(checked),
      heldOutCounts: Object.entries(tally(heldOut.map((row) => row.reason)))
        .map(([reason, count]) => `${reason}=${count}`)
        .join(" ") || "none"
    }
  });
  const preview = await createImportPreview({
    prisma,
    vault,
    filename: checked.filename,
    rawPayloadId: raw.id,
    provider: SNOWBALL_PROVIDER,
    source: TransactionSource.CSV,
    transactions
  });
  if (preview.rows.some((row) => row.disposition === "CONFLICT" || row.disposition === "INVALID")) {
    throw new Error(`Batch ${preview.id} staged but not committed: some rows conflict or are invalid`);
  }
  const committed = await commitImportBatch(prisma, vault, preview.id);
  if (committed.insertedCount !== check.newCount) throw new Error(`Batch ${committed.id}: committed row count differs from the check; inspect the batch`);
  return {
    check,
    batchId: committed.id,
    rawPayloadId: raw.id,
    inserted: committed.insertedCount,
    duplicate: committed.duplicateCount,
    conflict: committed.conflictCount,
    error: committed.errorCount
  };
}
