/**
 * What `scripts/import-aviva-statements.ts` does once the statements have passed the offline
 * check (`checkAvivaStatements` in `./aviva-statement.ts`): check them against one user's ledger
 * (read-only), and commit them, one batch per statement, oldest first, through the vault.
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
import { AVIVA_STATEMENT_PROVIDER, endOfStatements, type CheckedAvivaStatements } from "@/lib/import/aviva-statement";
import { classifyCanonicalTransaction, commitImportBatch, createImportPreview } from "@/lib/ledger/ingestion";
import { findInstrumentByIdentity } from "@/lib/ledger/instruments";
import { loadTransactions } from "@/lib/ledger/loader";
import { storeRawPayload } from "@/lib/raw-payloads";
import type { VaultContext } from "@/lib/vault/context";
import { findAccountByKey } from "@/lib/vault/repos/accounts";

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
 * (they would be counted on top of the statements' rows), every fund must resolve to one
 * catalogue instrument or none, and no row may conflict with the ledger or be invalid.
 */
export async function checkAvivaStatementsAgainstLedger(prisma: PrismaClient, vault: VaultContext, checked: CheckedAvivaStatements): Promise<AvivaLedgerCheck> {
  const problems = [...checked.problems];
  const { account, accountKey, profile } = checked;
  const existing = await findAccountByKey(prisma, vault, accountKey);
  if (existing && (existing.name !== account.name || existing.currency !== account.currency || existing.accountType !== account.accountType)) {
    problems.push(`account ${accountKey} is stored as (${existing.name}, ${existing.currency}, ${existing.accountType}); committing this profile would overwrite it`);
  }

  if (existing && checked.statements.length) {
    const end = endOfStatements(checked);
    const ownPrefix = `aviva:${profile.planNumber}:`;
    const foreign = (await loadTransactions(prisma, vault)).filter(
      (tx) => tx.accountId === existing.id && tx.tradeDate <= end && !tx.externalId?.startsWith(ownPrefix)
    ).length;
    if (foreign) {
      const to = checked.statements[checked.statements.length - 1].parsed.statement.to;
      problems.push(`the account already has ${foreign} rows from another source dated on or before ${to}; roll their batch back first`);
    }
  }

  const funds: AvivaLedgerCheck["funds"] = [];
  for (const [isin, identity] of checked.funds) {
    const lookup = await findInstrumentByIdentity(prisma, identity);
    if (lookup.status === "RESOLVED") funds.push({ isin, name: identity.name ?? isin, status: "existing" });
    else if (lookup.status === "UNRESOLVED") funds.push({ isin, name: identity.name ?? isin, status: "new" });
    else problems.push(`fund ${isin} is ${lookup.status} in the instrument catalogue`);
  }

  const dispositions: string[] = [];
  for (const tx of checked.transactions) {
    const classified = await classifyCanonicalTransaction(prisma, vault, tx);
    dispositions.push(classified.disposition);
    if (classified.disposition === "CONFLICT" || classified.disposition === "INVALID") problems.push(`${tx.externalId}: classified ${classified.disposition}`);
  }

  return { account: existing ? "exists" : "will be created", dispositions: tally(dispositions), funds: funds.sort((a, b) => a.isin.localeCompare(b.isin)), problems };
}

/**
 * Checks, then commits: per statement, oldest first, the statement's text is stored as a raw
 * payload and one batch is staged and committed with the statement's rows, unless the ledger
 * already has every one of them (then nothing is stored for it). Afterwards the ledger's units
 * and cash for the account up to the last statement's end are compared with that statement.
 * Throws `AvivaImportRefused`, having written nothing, when the check finds problems.
 */
export async function commitAvivaStatements(prisma: PrismaClient, vault: VaultContext, checked: CheckedAvivaStatements): Promise<AvivaCommitResult> {
  const check = await checkAvivaStatementsAgainstLedger(prisma, vault, checked);
  if (check.problems.length) throw new AvivaImportRefused(check.problems);

  const batches: AvivaCommitResult["batches"] = [];
  for (const { filename, text, extraction, parsed } of checked.statements) {
    let fresh = 0;
    for (const tx of parsed.transactions) {
      if ((await classifyCanonicalTransaction(prisma, vault, tx)).disposition === "NEW") fresh += 1;
    }
    if (!fresh) {
      batches.push({ filename, batchId: null, rawPayloadId: null, inserted: 0, duplicate: parsed.transactions.length, conflict: 0, error: 0 });
      continue;
    }
    const raw = await storeRawPayload({
      prisma,
      vault,
      kind: RawPayloadKind.CSV_TEXT,
      provider: AVIVA_STATEMENT_PROVIDER,
      sourceRef: filename,
      content: text,
      metadata: { filename, format: "statement text, not CSV", extraction, period: parsed.statement, profile: checked.profile, ignored: parsed.ignored }
    });
    const preview = await createImportPreview({
      prisma,
      vault,
      filename,
      rawPayloadId: raw.id,
      provider: AVIVA_STATEMENT_PROVIDER,
      source: TransactionSource.CSV,
      transactions: parsed.transactions
    });
    if (preview.rows.some((row) => row.disposition === "CONFLICT" || row.disposition === "INVALID")) {
      throw new Error(`Batch ${preview.id} staged but not committed: some rows conflict or are invalid`);
    }
    const committed = await commitImportBatch(prisma, vault, preview.id);
    batches.push({
      filename,
      batchId: committed.id,
      rawPayloadId: raw.id,
      inserted: committed.insertedCount,
      duplicate: committed.duplicateCount,
      conflict: committed.conflictCount,
      error: committed.errorCount
    });
    if (committed.insertedCount !== fresh) throw new Error(`Batch ${committed.id}: committed row count differs from the check; inspect the batch`);
  }

  // The ledger must now say what the last statement says, as of that statement's end.
  const last = checked.statements[checked.statements.length - 1].parsed;
  const end = endOfStatements(checked);
  const stored = await findAccountByKey(prisma, vault, checked.accountKey);
  if (!stored) throw new Error(`Account ${checked.accountKey} is missing after the commit`);
  const isinOf = new Map<string, string>();
  for (const [isin, identity] of checked.funds) {
    const lookup = await findInstrumentByIdentity(prisma, identity);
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
  if (!cash.eq(last.cash.reported)) differences.push(`cash: ledger ${cash.toFixed(2)}, statement ${last.cash.reported.toFixed(2)}`);
  const held = new Map(last.holdings.map((holding) => [holding.isin, holding.units]));
  for (const isin of [...new Set([...units.keys(), ...held.keys()])].sort()) {
    const ledger = units.get(isin) ?? new Decimal(0);
    const statement = held.get(isin) ?? new Decimal(0);
    if (!ledger.eq(statement)) differences.push(`${isin}: ledger ${ledger.toFixed()} units, statement ${statement.toFixed()}`);
  }
  return { check, batches, cash, differences };
}
