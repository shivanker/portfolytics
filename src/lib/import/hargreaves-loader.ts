/**
 * The database half of the Hargreaves Lansdown importer (`scripts/import-hargreaves.ts`): a
 * plan made offline by `planHargreavesImport` (src/lib/import/hargreaves.ts) checked against
 * one user's ledger, and committed through the import engine.
 *
 * - `checkHargreavesAgainstLedger` is read-only: the account as stored, rows of another source
 *   in the account up to the closing, rows of this client in a file's period (or of the opening)
 *   that the plan no longer writes, each fund's catalogue instrument, and each row's
 *   disposition (NEW, DUPLICATE, CONFLICT, INVALID).
 * - `commitHargreavesImport` refuses while the plan or that check has a problem. Otherwise,
 *   for the opening (from the profile) and for each file, oldest first, that has a row the
 *   ledger lacks, it stores the exact text as a raw payload and stages a batch; it commits them
 *   all in one transaction (all or none); then it compares the ledger's units and cash for the
 *   account up to the closing date with the closing.
 *
 * Private rows are read through the ledger loader and the vault repositories only. Nothing
 * here logs; the script prints what these return.
 */
import { RawPayloadKind, TransactionSource, TransactionType, type PrismaClient } from "@prisma/client";
import { D, Decimal } from "@/lib/decimal";
import { HARGREAVES_PROVIDER, hargreavesCovers, hargreavesIdPrefix, type HargreavesPlan } from "@/lib/import/hargreaves";
import { planLoaderBatches, rowsNoLongerWritten, stageAndCommit } from "@/lib/import/loader-commit";
import { classifyTransactions } from "@/lib/ledger/ingestion";
import { findInstrumentByIdentity } from "@/lib/ledger/instruments";
import { ownInstruments } from "@/lib/ledger/own-instruments";
import { loadTransactions } from "@/lib/ledger/loader";
import type { CanonicalTransaction, InstrumentIdentity } from "@/lib/ledger/types";
import type { VaultContext } from "@/lib/vault/context";
import { findAccountByKey } from "@/lib/vault/repos/accounts";
import type { Db } from "@/lib/vault/rows";
import { listLedger } from "@/lib/vault/repos/transactions";

export type HargreavesBatchPlan = {
  /** The batch's filename: a history file's name, or the profile's name with the opening date. */
  filename: string;
  content: string;
  metadata: Record<string, unknown>;
  transactions: CanonicalTransaction[];
};

export type HargreavesLedgerCheck = {
  accountExists: boolean;
  /** Disposition counts over every planned row. */
  dispositions: Record<string, number>;
  /** Per batch, the rows the ledger lacks. */
  fresh: Array<{ filename: string; rows: number; fresh: number }>;
  instruments: Array<{ isin: string; name: string | undefined; status: "existing" | "new" }>;
  problems: string[];
};

export type HargreavesClosingCheck = {
  date: string;
  cash: Decimal;
  units: Array<{ isin: string; ledger: Decimal; closing: Decimal }>;
  differences: string[];
};

export type HargreavesCommitResult = {
  check: HargreavesLedgerCheck;
  batches: Array<
    | { filename: string; status: "nothing new" }
    | { filename: string; status: "committed"; batchId: string; rawPayloadId: string; inserted: number; duplicate: number }
  >;
  closing: HargreavesClosingCheck;
};

/** The batches a plan commits, in order: the opening (when it has rows), then each file, oldest first. */
export function hargreavesBatches(plan: HargreavesPlan): HargreavesBatchPlan[] {
  const batches: HargreavesBatchPlan[] = [];
  if (plan.ledger.opening.length && plan.profile.opening) {
    batches.push({
      filename: `${plan.profileName} (opening ${plan.profile.opening.date})`,
      content: plan.profileText,
      metadata: { format: "import profile (JSON), not CSV: the opening holdings are stated in it", opening: plan.profile.opening },
      transactions: plan.ledger.opening
    });
  }
  for (const file of plan.files) {
    batches.push({
      filename: file.name,
      content: file.text,
      metadata: { encoding: "latin1", generated: file.parsed.generated, period: { from: file.parsed.from, to: file.parsed.to }, profile: plan.profile },
      transactions: file.transactions
    });
  }
  return batches;
}

function endOfDay(date: string): Date {
  return new Date(Date.parse(`${date}T23:59:59.999Z`));
}

function tally(values: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

/** Checks a plan against the user's ledger. Reads only. */
export async function checkHargreavesAgainstLedger(prisma: Db, vault: VaultContext, plan: HargreavesPlan): Promise<HargreavesLedgerCheck> {
  const problems: string[] = [];
  const { account } = plan;
  const existing = await findAccountByKey(prisma, vault, plan.accountKey);
  if (existing && (existing.name !== account.name || existing.currency !== account.currency || existing.accountType !== account.accountType)) {
    problems.push(
      `account ${plan.accountKey} is stored as (${existing.name}, ${existing.currency}, ${existing.accountType}); committing this profile would overwrite it`
    );
  }

  if (existing) {
    const rows = (await listLedger(prisma, vault)).filter((tx) => tx.accountId === existing.id);
    // Rows of another source in the period would be counted on top of the history's rows.
    const end = endOfDay(plan.profile.closing.date);
    const own = hargreavesIdPrefix(plan.profile.clientNumber);
    const foreign = rows.filter((tx) => tx.tradeDate <= end && !(tx.externalId ?? "").startsWith(own)).length;
    if (foreign) {
      problems.push(`the account already has ${foreign} rows from another source dated on or before ${plan.profile.closing.date}; roll their batch back first`);
    }
    // A file is the whole record of its period: a row of this client in that period the plan no
    // longer writes (a file or an opening since corrected) would stand beside its corrected row.
    problems.push(
      ...rowsNoLongerWritten(rows, {
        source: "Hargreaves Lansdown",
        accountKey: plan.accountKey,
        covers: hargreavesCovers(plan.profile.clientNumber, plan.files.map((file) => file.parsed)),
        writes: plan.transactions.map((tx) => tx.externalId)
      })
    );
  }

  const identities = new Map<string, InstrumentIdentity>();
  for (const tx of plan.transactions) if (tx.instrument?.isin) identities.set(tx.instrument.isin, tx.instrument);
  const instruments: HargreavesLedgerCheck["instruments"] = [];
  for (const [isin, identity] of [...identities].sort(([a], [b]) => a.localeCompare(b))) {
    const lookup = await findInstrumentByIdentity(prisma, identity, { own: ownInstruments(prisma, vault) });
    if (lookup.status === "RESOLVED") instruments.push({ isin, name: identity.name, status: "existing" });
    else if (lookup.status === "UNRESOLVED") instruments.push({ isin, name: identity.name, status: "new" });
    else problems.push(`fund ${isin} is ${lookup.status} in the instrument catalogue`);
  }

  const dispositions: string[] = [];
  const fresh: HargreavesLedgerCheck["fresh"] = [];
  const batches = hargreavesBatches(plan);
  const classifiedRows = await classifyTransactions(prisma, vault, batches.flatMap((batch) => batch.transactions));
  let offset = 0;
  for (const batch of batches) {
    let count = 0;
    for (const tx of batch.transactions) {
      const classified = classifiedRows[offset++];
      dispositions.push(classified.disposition);
      if (classified.disposition === "NEW") count += 1;
      if (classified.disposition === "CONFLICT") problems.push(`${tx.externalId}: conflicts with the ledger (${classified.conflicts.join(", ")})`);
      if (classified.disposition === "INVALID") problems.push(`${tx.externalId}: invalid (${classified.errors.join("; ")})`);
    }
    fresh.push({ filename: batch.filename, rows: batch.transactions.length, fresh: count });
  }

  return { accountExists: Boolean(existing), dispositions: tally(dispositions), fresh, instruments, problems };
}

/** The ledger's units and cash for the plan's account up to the closing date, against the closing. */
export async function compareHargreavesClosing(prisma: PrismaClient, vault: VaultContext, plan: HargreavesPlan): Promise<HargreavesClosingCheck> {
  const { closing } = plan.profile;
  const differences: string[] = [];
  const account = await findAccountByKey(prisma, vault, plan.accountKey);
  const end = endOfDay(closing.date);
  const rows = account ? (await loadTransactions(prisma, vault)).filter((tx) => tx.accountId === account.id && tx.tradeDate <= end) : [];
  const instrumentIds = [...new Set(rows.flatMap((row) => (row.instrumentId ? [row.instrumentId] : [])))];
  const isins = new Map(
    (await prisma.instrument.findMany({ where: { id: { in: instrumentIds } }, select: { id: true, isin: true } })).map((row) => [row.id, row.isin])
  );

  const units = new Map<string, Decimal>();
  let cash = new Decimal(0);
  for (const row of rows) {
    if (row.currency !== "GBP") differences.push(`a ${row.type} row is in ${row.currency}`);
    cash = cash.plus(row.amount);
    if (row.type !== TransactionType.BUY && row.type !== TransactionType.SELL) continue;
    const isin = (row.instrumentId && isins.get(row.instrumentId)) || "?";
    const quantity = row.quantity ?? new Decimal(0);
    units.set(isin, (units.get(isin) ?? new Decimal(0)).plus(row.type === TransactionType.BUY ? quantity : quantity.negated()));
  }
  if (!cash.eq(D(closing.cash))) differences.push(`cash: ledger ${cash.toFixed(2)}, closing ${D(closing.cash).toFixed(2)}`);
  const held = new Map(closing.holdings.map((holding) => [holding.isin, D(holding.units)]));
  const compared: HargreavesClosingCheck["units"] = [];
  for (const isin of [...new Set([...units.keys(), ...held.keys()])].sort()) {
    const ours = units.get(isin) ?? new Decimal(0);
    const theirs = held.get(isin) ?? new Decimal(0);
    compared.push({ isin, ledger: ours, closing: theirs });
    if (!ours.eq(theirs)) differences.push(`${isin}: ledger ${ours.toFixed()} units, closing ${theirs.toFixed()}`);
  }
  return { date: closing.date, cash, units: compared, differences };
}

/**
 * Commits a plan: refuses while it or the ledger check has a problem; then one batch for the
 * opening and one per file that has a row the ledger lacks, each backed by its exact text stored
 * first. A batch every row of which is an exact duplicate of a stored row is "nothing new" and
 * stores nothing. All the batches commit in one transaction, after the ledger check runs again
 * inside it and with every row new or an exact duplicate at commit: either all of them are
 * committed or nothing is (`LoaderCommitRefused`, from `./loader-commit.ts`).
 */
export async function commitHargreavesImport(prisma: PrismaClient, vault: VaultContext, plan: HargreavesPlan): Promise<HargreavesCommitResult> {
  if (plan.problems.length) throw Object.assign(new Error(`Refusing to commit: the files have ${plan.problems.length} problems`), { status: 409 });
  const check = await checkHargreavesAgainstLedger(prisma, vault, plan);
  if (check.problems.length) throw Object.assign(new Error(`Refusing to commit: the ledger check has ${check.problems.length} problems`), { status: 409 });

  const planned = hargreavesBatches(plan).map((batch) => ({
    filename: batch.filename,
    provider: HARGREAVES_PROVIDER,
    kind: RawPayloadKind.CSV_TEXT,
    source: TransactionSource.CSV,
    content: batch.content,
    metadata: batch.metadata,
    transactions: batch.transactions
  }));
  const split = await planLoaderBatches(prisma, vault, planned);
  const committed = await stageAndCommit(prisma, vault, {
    batches: split.toStage,
    expect: "NEW_OR_DUPLICATE",
    alreadyStored: split.alreadyStored,
    recheck: async (tx) => (await checkHargreavesAgainstLedger(tx, vault, plan)).problems
  });
  const outcomeOf = new Map(split.toStage.map((batch, index) => [batch, committed[index]]));
  const batches: HargreavesCommitResult["batches"] = planned.map((batch) => {
    const done = outcomeOf.get(batch);
    return done
      ? { filename: batch.filename, status: "committed", batchId: done.batchId, rawPayloadId: done.rawPayloadId, inserted: done.inserted, duplicate: done.duplicate }
      : { filename: batch.filename, status: "nothing new" };
  });

  return { check, batches, closing: await compareHargreavesClosing(prisma, vault, plan) };
}
