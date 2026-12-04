/**
 * What `scripts/import-snowball.ts` does once a Snowball export has passed the offline check
 * (`checkSnowballExport` in `./snowball.ts`): check it against one user's ledger (read-only), and
 * commit it as one batch through the vault.
 *
 * The export is stored verbatim as the batch's raw payload before any of its rows is written
 * (docs/ARCHITECTURE.md "Ingestion Flow" step 1). Re-running the same or a newer export imports
 * only rows the ledger does not have. Undo with `scripts/rollback-import-batch.ts`.
 *
 * The check looks at the whole account, not only at the rows this run writes: Snowball rows an
 * earlier run stored that this run would not write (a moved cutoff, a changed cash rule, a
 * corrected export) stop it until that batch is rolled back; rows from another source in the
 * period the file covers stop it; and with `supersededThrough` the file's holdings at the
 * handoff must equal the ledger's, instrument by instrument.
 *
 * Nothing here logs; both functions return counts, statuses, and problems for the caller to
 * print. Problems name symbols, dates, and figures, so they are for the person running the
 * loader on their own host, never for a log line.
 */
import { RawPayloadKind, TransactionSource, TransactionType, type PrismaClient } from "@prisma/client";
import { Decimal } from "@/lib/decimal";
import { SNOWBALL_PROVIDER, type CheckedSnowballExport } from "@/lib/import/snowball";
import { planLoaderBatches, stageAndCommit } from "@/lib/import/loader-commit";
import { classifyTransactions } from "@/lib/ledger/ingestion";
import { findInstrumentByIdentity } from "@/lib/ledger/instruments";
import { ownInstruments } from "@/lib/ledger/own-instruments";
import { signedQuantityDirection } from "@/lib/ledger/transaction-semantics";
import type { InstrumentIdentity } from "@/lib/ledger/types";
import type { VaultContext } from "@/lib/vault/context";
import { findAccountByKey } from "@/lib/vault/repos/accounts";
import type { Db } from "@/lib/vault/rows";
import { listLedger, type VaultTransaction } from "@/lib/vault/repos/transactions";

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
  /** A refusal: its message is fixed and written for the operator; the problems are printed from `problems`. */
  readonly status = 409;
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

const day = (date: Date) => date.toISOString().slice(0, 10);

/** The change a ledger row makes to its instrument's quantity. */
function quantityDelta(tx: VaultTransaction): Decimal {
  const direction = signedQuantityDirection(tx.type);
  const quantity = tx.quantity ?? new Decimal(0);
  if (direction === 0) return new Decimal(0);
  return tx.type === TransactionType.SPLIT || tx.type === TransactionType.ADJUSTMENT ? quantity : quantity.abs().mul(direction);
}

/**
 * The whole account against this run: earlier Snowball rows this run would not write, rows of
 * another source in the period the file covers, and the holdings at a `supersededThrough` handoff.
 */
async function checkAccountCoverage(prisma: Db, vault: VaultContext, checked: CheckedSnowballExport, accountId: string): Promise<string[]> {
  const problems: string[] = [];
  const parsed = checked.parsed;
  if (!parsed) return problems;
  const { supersededFrom, supersededThrough } = checked.profile;
  const rows = (await listLedger(prisma, vault)).filter((tx) => tx.accountId === accountId);
  const own = `snowball:${checked.accountKey}:`;

  // A Snowball row of this account that this run would not write was written under another
  // cutoff, cash rule, or export. Left in place beside this run's rows it would count twice.
  const writes = new Set(parsed.transactions.map((tx) => tx.externalId));
  const stale = rows.filter((tx) => tx.externalId?.startsWith(own) && !writes.has(tx.externalId));
  if (stale.length) {
    const batches = [...new Set(stale.map((tx) => tx.importBatchId ?? "none"))];
    problems.push(
      `the ledger holds ${stale.length} Snowball row(s) of account ${checked.accountKey} that this file under this profile does not write ` +
        `(an earlier run under another cutoff, cash rule, or export); roll back batch(es) ${batches.join(", ")} with scripts/rollback-import-batch.ts first, then load again`
    );
  }

  // Rows of another source in the period this file covers would be the same events twice.
  if (parsed.transactions.length) {
    const inPeriod = (date: string) => (!supersededFrom || date < supersededFrom) && (!supersededThrough || date > supersededThrough);
    const others = rows.filter((tx) => !tx.externalId?.startsWith("snowball:") && inPeriod(day(tx.tradeDate)));
    if (others.length) {
      const period = [supersededThrough ? `after ${supersededThrough}` : "", supersededFrom ? `before ${supersededFrom}` : ""].filter(Boolean).join(" and ") || "at any date";
      problems.push(
        `account ${checked.accountKey} holds ${others.length} row(s) from another source dated ${period}, the period this file covers; ` +
          "load one source per period: move the cutoff, or roll the other batch back"
      );
    }
  }

  // At the handoff the file's holdings must be the ledger's: the file's later sales, dividends,
  // and splits are computed from them.
  if (parsed.handoff) {
    const through = parsed.handoff.through;
    const ledger = new Map<string, Decimal>();
    for (const tx of rows) {
      if (!tx.instrumentId || day(tx.tradeDate) > through || tx.externalId?.startsWith(own)) continue;
      ledger.set(tx.instrumentId, (ledger.get(tx.instrumentId) ?? new Decimal(0)).plus(quantityDelta(tx)));
    }
    const fileByInstrument = new Map<string, { label: string; quantity: Decimal }>();
    for (const position of parsed.handoff.positions) {
      const label = instrumentLabel(position.instrument);
      const lookup = await findInstrumentByIdentity(prisma, position.instrument, { own: ownInstruments(prisma, vault) });
      if (lookup.status !== "RESOLVED") {
        if (!position.quantity.isZero()) problems.push(`at the handoff (${through}) the file holds ${position.quantity.toFixed()} of ${label}, which the ledger has never held`);
        continue;
      }
      const seen = fileByInstrument.get(lookup.instrumentId);
      fileByInstrument.set(lookup.instrumentId, { label, quantity: (seen?.quantity ?? new Decimal(0)).plus(position.quantity) });
    }
    for (const [instrumentId, { label, quantity }] of fileByInstrument) {
      const held = ledger.get(instrumentId) ?? new Decimal(0);
      if (!held.eq(quantity)) problems.push(`at the handoff (${through}) the file holds ${quantity.toFixed()} of ${label} and the ledger ${held.toFixed()}`);
    }
    const unexplained = [...ledger.entries()].filter(([instrumentId, quantity]) => !quantity.isZero() && !fileByInstrument.has(instrumentId));
    if (unexplained.length) {
      problems.push(`at the handoff (${through}) the ledger holds ${unexplained.length} instrument(s) in account ${checked.accountKey} that the file never mentions before it`);
    }
  }
  return problems;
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
  if (existing) problems.push(...(await checkAccountCoverage(prisma, vault, checked, existing.id)));
  else if (checked.parsed?.handoff?.positions.some((position) => !position.quantity.isZero())) {
    problems.push(
      `account ${accountKey} does not exist, yet the file holds shares at the handoff (${checked.parsed.handoff.through}); load the broker's statements for the period before supersededThrough first`
    );
  }

  const identities = new Map<string, InstrumentIdentity>();
  for (const tx of transactions) if (tx.instrument) identities.set(instrumentLabel(tx.instrument), tx.instrument);
  const instruments: SnowballLedgerCheck["instruments"] = [];
  for (const [label, identity] of identities) {
    const lookup = await findInstrumentByIdentity(prisma, identity, { own: ownInstruments(prisma, vault) });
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
