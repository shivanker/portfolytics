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
import { planLoaderBatches, stageAndCommit } from "@/lib/import/loader-commit";
import { classifyTransactions } from "@/lib/ledger/ingestion";
import { findInstrumentByIdentity } from "@/lib/ledger/instruments";
import type { InstrumentIdentity } from "@/lib/ledger/types";
import type { VaultContext } from "@/lib/vault/context";
import { findAccountByKey } from "@/lib/vault/repos/accounts";
import type { Db } from "@/lib/vault/rows";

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
export async function checkSnowballAgainstLedger(prisma: Db, vault: VaultContext, checked: CheckedSnowballExport): Promise<SnowballLedgerCheck> {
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
  const classifiedRows = await classifyTransactions(prisma, vault, transactions);
  for (const [index, tx] of transactions.entries()) {
    const classified = classifiedRows[index];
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
 * committed with its rows, unless every one of them is an exact duplicate of a stored row (then
 * nothing is stored). The commit's transaction runs the check again and requires every row to be
 * new or an exact duplicate; otherwise nothing is written (`LoaderCommitRefused`, from
 * `./loader-commit.ts`). Throws `SnowballImportRefused`, having written nothing, when the check
 * finds problems. The caller rebuilds the valuation (`rebuildAfterLedgerChange`) after a batch is
 * committed.
 */
export async function commitSnowballExport(prisma: PrismaClient, vault: VaultContext, checked: CheckedSnowballExport): Promise<SnowballCommitResult> {
  const check = await checkSnowballAgainstLedger(prisma, vault, checked);
  if (check.problems.length || !checked.parsed) throw new SnowballImportRefused(check.problems);
  const { transactions, heldOut } = checked.parsed;

  const split = await planLoaderBatches(prisma, vault, [
    {
      filename: checked.filename,
      provider: SNOWBALL_PROVIDER,
      kind: RawPayloadKind.CSV_TEXT,
      source: TransactionSource.CSV,
      content: checked.content,
      metadata: {
        profile: checked.profile,
        heldOut: listedHeldOut(checked),
        heldOutCounts: Object.entries(tally(heldOut.map((row) => row.reason)))
          .map(([reason, count]) => `${reason}=${count}`)
          .join(" ") || "none"
      },
      transactions
    }
  ]);
  if (!split.toStage.length) {
    return { check, batchId: null, rawPayloadId: null, inserted: 0, duplicate: transactions.length, conflict: 0, error: 0 };
  }
  const [committed] = await stageAndCommit(prisma, vault, {
    batches: split.toStage,
    expect: "NEW_OR_DUPLICATE",
    recheck: async (tx) => (await checkSnowballAgainstLedger(tx, vault, checked)).problems
  });
  return {
    check,
    batchId: committed.batchId,
    rawPayloadId: committed.rawPayloadId,
    inserted: committed.inserted,
    duplicate: committed.duplicate,
    conflict: committed.conflict,
    error: committed.error
  };
}
