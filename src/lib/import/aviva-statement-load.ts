/**
 * What `scripts/import-aviva-statements.ts` does once the statements have passed the offline
 * check (`checkAvivaStatements` in `./aviva-statement.ts`): check them against one user's ledger
 * (read-only), and commit them, one batch per statement, oldest first, all in one transaction,
 * through the vault.
 *
 * Each statement's extracted text is stored verbatim as the batch's raw payload before any of
 * its rows is written (docs/ARCHITECTURE.md "Ingestion Flow" step 1). The PDF itself is not
 * stored: the text is exactly what the rows are derived from, so replaying it reproduces them.
 *
 * Nothing here logs; both functions return counts, statuses, and problems for the caller to
 * print. Problems name statement dates, fund ISINs, and figures, so they are for the person
 * running the loader on their own host, never for a log line.
 */
import { RawPayloadKind, TransactionSource, TransactionType, type PrismaClient } from "@prisma/client";
import { Decimal } from "@/lib/decimal";
import { AVIVA_STATEMENT_PROVIDER, avivaIdPrefix, avivaStatementsCover, endOfStatements, type CheckedAvivaStatements } from "@/lib/import/aviva-statement";
import { planLoaderBatches, rowsNoLongerWritten, stageAndCommit } from "@/lib/import/loader-commit";
import { classifyTransactions } from "@/lib/ledger/ingestion";
import { findInstrumentByIdentity } from "@/lib/ledger/instruments";
import { ownInstruments } from "@/lib/ledger/own-instruments";
import { loadTransactions } from "@/lib/ledger/loader";
import type { VaultContext } from "@/lib/vault/context";
import { findAccountByKey } from "@/lib/vault/repos/accounts";
import type { Db } from "@/lib/vault/rows";
import { listLedger } from "@/lib/vault/repos/transactions";

export type AvivaLedgerCheck = {
  account: "exists" | "will be created";
  /** Every row's classification against the ledger, counted (NEW, DUPLICATE, CONFLICT, INVALID). */
  dispositions: Record<string, number>;
  funds: Array<{ isin: string; name: string; status: "existing" | "new" }>;
  /** Everything that stops a commit, the offline check's problems included; empty when it may go ahead. */
  problems: string[];
};

export type AvivaCommitResult = {
  check: AvivaLedgerCheck;
  /** One entry per statement, oldest first; `batchId` is null for a statement with nothing new. */
  batches: Array<{ filename: string; batchId: string | null; rawPayloadId: string | null; inserted: number; duplicate: number; conflict: number; error: number }>;
  /** The ledger's cash for the account at the last statement's end. */
  cash: Decimal;
  /** Where the ledger's units or cash for the account differ from the last statement; empty when they agree. */
  differences: string[];
};

/** Thrown by `commitAvivaStatements` when the check finds problems; nothing has been written. */
export class AvivaImportRefused extends Error {
  /** A refusal: its message is fixed and written for the operator; the problems are printed from `problems`. */
  readonly status = 409;
  constructor(readonly problems: string[]) {
    super(`Refusing to import while there are problems (${problems.length})`);
    this.name = "AvivaImportRefused";
  }
}

function tally(values: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

/**
 * The statements against the user's ledger, read-only: the stored account must match the
 * profile, the account must hold no rows from another source up to the last statement's end
 * (they would be counted on top of the statements' rows) and no row of the plan in a
 * statement's year that the statements no longer write (`rowsNoLongerWritten`), every fund must
 * resolve to one catalogue instrument or none, and no row may conflict with the ledger or be
 * invalid.
 */
export async function checkAvivaStatementsAgainstLedger(prisma: Db, vault: VaultContext, checked: CheckedAvivaStatements): Promise<AvivaLedgerCheck> {
  const problems = [...checked.problems];
  const { account, accountKey, profile } = checked;
  const existing = await findAccountByKey(prisma, vault, accountKey);
  if (existing && (existing.name !== account.name || existing.currency !== account.currency || existing.accountType !== account.accountType)) {
    problems.push(`account ${accountKey} is stored as (${existing.name}, ${existing.currency}, ${existing.accountType}); committing this profile would overwrite it`);
  }

  if (existing && checked.statements.length) {
    const rows = (await listLedger(prisma, vault)).filter((tx) => tx.accountId === existing.id);
    const end = endOfStatements(checked);
    const ownPrefix = avivaIdPrefix(profile.planNumber);
    const foreign = rows.filter((tx) => tx.tradeDate <= end && !tx.externalId?.startsWith(ownPrefix)).length;
    if (foreign) {
      const to = checked.statements[checked.statements.length - 1].parsed.statement.to;
      problems.push(`the account already has ${foreign} rows from another source dated on or before ${to}; roll their batch back first`);
    }
    // A statement is the whole record of its year: a row of the plan in that year the statements
    // no longer write (a statement since corrected) would stand beside its corrected row.
    problems.push(
      ...rowsNoLongerWritten(rows, {
        source: "Aviva statement",
        accountKey,
        covers: avivaStatementsCover(profile.planNumber, checked.statements.map((statement) => statement.parsed.statement)),
        writes: checked.transactions.map((tx) => tx.externalId)
      })
    );
  }

  const funds: AvivaLedgerCheck["funds"] = [];
  for (const [isin, identity] of checked.funds) {
    const lookup = await findInstrumentByIdentity(prisma, identity, { own: ownInstruments(prisma, vault) });
    if (lookup.status === "RESOLVED") funds.push({ isin, name: identity.name ?? isin, status: "existing" });
    else if (lookup.status === "UNRESOLVED") funds.push({ isin, name: identity.name ?? isin, status: "new" });
    else problems.push(`fund ${isin} is ${lookup.status} in the instrument catalogue`);
  }

  const dispositions: string[] = [];
  const classifiedRows = await classifyTransactions(prisma, vault, checked.transactions);
  for (const [index, tx] of checked.transactions.entries()) {
    const classified = classifiedRows[index];
    dispositions.push(classified.disposition);
    if (classified.disposition === "CONFLICT" || classified.disposition === "INVALID") problems.push(`${tx.externalId}: classified ${classified.disposition}`);
  }

  return { account: existing ? "exists" : "will be created", dispositions: tally(dispositions), funds: funds.sort((a, b) => a.isin.localeCompare(b.isin)), problems };
}

/**
 * Checks, then commits: per statement, oldest first, the statement's text is stored as a raw
 * payload and one batch is staged with the statement's rows, unless every one of them is an exact
 * duplicate of a stored row (then nothing is stored for it). All the batches commit in one
 * transaction, after the check runs again inside it and with every row new or an exact duplicate
 * at commit: either every statement is committed or none is (`LoaderCommitRefused`, from
 * `./loader-commit.ts`). Afterwards the ledger's units and cash for the account up to the last
 * statement's end are compared with that statement. Throws `AvivaImportRefused`, having written
 * nothing, when the check finds problems.
 */
export async function commitAvivaStatements(prisma: PrismaClient, vault: VaultContext, checked: CheckedAvivaStatements): Promise<AvivaCommitResult> {
  const check = await checkAvivaStatementsAgainstLedger(prisma, vault, checked);
  if (check.problems.length) throw new AvivaImportRefused(check.problems);

  const planned = checked.statements.map(({ filename, text, extraction, parsed }) => ({
    filename,
    provider: AVIVA_STATEMENT_PROVIDER,
    kind: RawPayloadKind.CSV_TEXT,
    source: TransactionSource.CSV,
    content: text,
    metadata: { format: "statement text, not CSV", extraction, period: parsed.statement, profile: checked.profile, ignored: parsed.ignored },
    transactions: parsed.transactions
  }));
  const split = await planLoaderBatches(prisma, vault, planned);
  const committed = await stageAndCommit(prisma, vault, {
    batches: split.toStage,
    expect: "NEW_OR_DUPLICATE",
    alreadyStored: split.alreadyStored,
    recheck: async (tx) => (await checkAvivaStatementsAgainstLedger(tx, vault, checked)).problems
  });
  const outcomeOf = new Map(split.toStage.map((batch, index) => [batch, committed[index]]));
  const batches: AvivaCommitResult["batches"] = planned.map((batch) => {
    const done = outcomeOf.get(batch);
    return done
      ? { filename: batch.filename, batchId: done.batchId, rawPayloadId: done.rawPayloadId, inserted: done.inserted, duplicate: done.duplicate, conflict: done.conflict, error: done.error }
      : { filename: batch.filename, batchId: null, rawPayloadId: null, inserted: 0, duplicate: batch.transactions.length, conflict: 0, error: 0 };
  });

  // The ledger must now say what the last statement says, as of that statement's end.
  const last = checked.statements[checked.statements.length - 1].parsed;
  const end = endOfStatements(checked);
  const stored = await findAccountByKey(prisma, vault, checked.accountKey);
  if (!stored) throw new Error(`Account ${checked.accountKey} is missing after the commit`);
  const isinOf = new Map<string, string>();
  for (const [isin, identity] of checked.funds) {
    const lookup = await findInstrumentByIdentity(prisma, identity, { own: ownInstruments(prisma, vault) });
    if (lookup.status === "RESOLVED") isinOf.set(lookup.instrumentId, isin);
  }
  const differences: string[] = [];
  const units = new Map<string, Decimal>();
  let cash = new Decimal(0);
  for (const row of await loadTransactions(prisma, vault)) {
    if (row.accountId !== stored.id || row.tradeDate > end) continue;
    if (row.currency !== "GBP") differences.push(`a ${row.type} row is in ${row.currency}`);
    cash = cash.plus(row.amount);
    if (row.type !== TransactionType.BUY && row.type !== TransactionType.SELL) continue;
    const isin = (row.instrumentId && isinOf.get(row.instrumentId)) ?? `instrument ${row.instrumentId ?? "none"}`;
    const quantity = row.quantity ?? new Decimal(0);
    units.set(isin, (units.get(isin) ?? new Decimal(0)).plus(row.type === TransactionType.BUY ? quantity : quantity.negated()));
  }
  if (!cash.eq(last.cash.reported)) {
    differences.push(
      last.cash.stated
        ? `cash: ledger ${cash.toFixed(2)}, statement ${last.cash.reported.toFixed(2)}`
        : `cash: ledger ${cash.toFixed(2)}; the statement states no cash and its holdings make up its closing value`
    );
  }
  const held = new Map(last.holdings.map((holding) => [holding.isin, holding.units]));
  for (const isin of [...new Set([...units.keys(), ...held.keys()])].sort()) {
    const ledger = units.get(isin) ?? new Decimal(0);
    const statement = held.get(isin) ?? new Decimal(0);
    if (!ledger.eq(statement)) differences.push(`${isin}: ledger ${ledger.toFixed()} units, statement ${statement.toFixed()}`);
  }
  return { check, batches, cash, differences };
}
