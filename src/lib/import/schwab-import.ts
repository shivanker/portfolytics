/**
 * What `scripts/import-schwab.ts` does once the exports are read: check them against the user's
 * ledger, then store each exact file, stage it, commit it, and compare the ledger with the
 * profile's expected closing state. Everything private goes through the vault: the raw files
 * are stored sealed before any ledger row is written (`storeRawPayload`), and rows reach the
 * ledger only through the import engine (`stageAndCommit` in `./loader-commit.ts`).
 *
 * No logging and no console output here: the outcome is returned for the script to print.
 */
import { RawPayloadKind, TransactionSource, type PrismaClient } from "@prisma/client";
import { Decimal } from "@/lib/decimal";
import {
  checkSchwabExports,
  differencesFromExpected,
  endOfDay,
  schwabAccount,
  schwabCovers,
  SCHWAB_PROVIDER,
  type SchwabCheck,
  type SchwabFile,
  type SchwabFileResult,
  type SchwabProfile
} from "@/lib/import/schwab";
import { ledgerAccountKey } from "@/lib/ledger/accounts";
import { computeLedgerHoldings, loadLedgerInputs } from "@/lib/ledger/holdings";
import { classifyTransactions } from "@/lib/ledger/ingestion";
import { findInstrumentByIdentity } from "@/lib/ledger/instruments";
import { ownInstruments } from "@/lib/ledger/own-instruments";
import type { CanonicalTransaction, InstrumentIdentity } from "@/lib/ledger/types";
import { planLoaderBatches, rowsNoLongerWritten, stageAndCommit, type LoaderBatch } from "@/lib/import/loader-commit";
import { rebuildAfterLedgerChange } from "@/lib/valuation/jobs";
import type { VaultContext } from "@/lib/vault/context";
import { findAccountByKey } from "@/lib/vault/repos/accounts";
import type { Db } from "@/lib/vault/rows";
import { listLedger } from "@/lib/vault/repos/transactions";

export type SchwabExportFile = { filename: string; content: string };
export type SchwabExportFiles = Partial<Record<SchwabFile, SchwabExportFile>>;

/** The order the files are committed in: the award account's vests before the brokerage sales of them. */
const FILE_ORDER: readonly SchwabFile[] = ["awards", "brokerage"];

export type SchwabLedgerCheck = SchwabCheck & {
  /** `<institution slug>:<durable key>` of the one ledger account both exports load into. */
  accountKey: string;
  accountExists: boolean;
  instruments: Array<{ symbol: string; exchange?: string; figi?: string; status: "existing" | "new" }>;
  /** How many of each file's rows the ledger lacks, has, or contradicts. */
  dispositions: Partial<Record<SchwabFile, Record<string, number>>>;
};

export type SchwabBatchOutcome =
  | { file: SchwabFile; filename: string; status: "NOTHING_NEW" }
  | {
      file: SchwabFile;
      filename: string;
      status: "COMMITTED";
      batchId: string;
      rawPayloadId: string;
      inserted: number;
      duplicate: number;
      conflict: number;
      error: number;
    };

export type SchwabImportOutcome =
  /** Problems stopped the import; nothing was written. */
  | { status: "REFUSED"; check: SchwabLedgerCheck }
  /** Checked against the ledger and committed (or nothing was new); `ledgerDifferences` is empty or there is no `expected`. */
  | { status: "COMMITTED"; check: SchwabLedgerCheck; batches: SchwabBatchOutcome[]; ledgerDifferences: string[]; valuation: string | null }
  /** Committed, but the ledger's holdings or cash for the account differ from `expected`. */
  | { status: "LEDGER_DIFFERS"; check: SchwabLedgerCheck; batches: SchwabBatchOutcome[]; ledgerDifferences: string[]; valuation: string | null };

function contents(files: SchwabExportFiles): { brokerage?: string; awards?: string } {
  return { brokerage: files.brokerage?.content, awards: files.awards?.content };
}

function tallyOf(values: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}


/** Each instrument identity the rows name, by symbol. */
function identitiesOf(transactions: CanonicalTransaction[]): Map<string, InstrumentIdentity> {
  const identities = new Map<string, InstrumentIdentity>();
  for (const tx of transactions) if (tx.instrument?.symbol) identities.set(tx.instrument.symbol, tx.instrument);
  return identities;
}

/**
 * The offline check, then the ledger: the stored account must agree with the profile, every
 * Schwab row the account holds in a period these exports cover must be one they write
 * (`rowsNoLongerWritten`), every instrument must resolve to one catalogue instrument or none,
 * and no row may conflict with a ledger row of its identity. Read-only.
 */
export async function checkSchwabAgainstLedger(
  prisma: Db,
  vault: VaultContext,
  files: SchwabExportFiles,
  profile: SchwabProfile
): Promise<SchwabLedgerCheck> {
  const offline = checkSchwabExports(contents(files), profile);
  const problems = [...offline.problems];
  const account = schwabAccount(profile);
  const accountKey = ledgerAccountKey(account);

  const stored = await findAccountByKey(prisma, vault, accountKey);
  if (stored && (stored.name !== account.name || stored.currency !== account.currency || stored.accountType !== account.accountType)) {
    problems.push(
      `account ${accountKey} is stored as (${stored.name}, ${stored.currency}, ${stored.accountType}); committing this profile would overwrite it`
    );
  }
  if (stored) {
    // Each export is the whole record of its period: a Schwab row of that period the exports no
    // longer write (an export since corrected) would stand beside its corrected row.
    problems.push(
      ...rowsNoLongerWritten(
        (await listLedger(prisma, vault)).filter((tx) => tx.accountId === stored.id),
        { source: "Schwab", accountKey, covers: schwabCovers(offline.parsed, account), writes: offline.parsed.transactions.map((tx) => tx.externalId) }
      )
    );
  }

  const instruments: SchwabLedgerCheck["instruments"] = [];
  for (const [symbol, identity] of identitiesOf(offline.parsed.transactions)) {
    const lookup = await findInstrumentByIdentity(prisma, identity, { own: ownInstruments(prisma, vault) });
    if (lookup.status === "RESOLVED" || lookup.status === "UNRESOLVED") {
      instruments.push({ symbol, exchange: identity.exchange, figi: identity.figi, status: lookup.status === "RESOLVED" ? "existing" : "new" });
    } else {
      problems.push(`instrument ${symbol} is ${lookup.status} in the catalogue`);
    }
  }

  const byFile: Partial<Record<SchwabFile, string[]>> = {};
  const fileOf = new Map<CanonicalTransaction, SchwabFile>();
  for (const file of FILE_ORDER) for (const tx of offline.parsed[file]?.transactions ?? []) fileOf.set(tx, file);
  const classifiedRows = await classifyTransactions(prisma, vault, offline.parsed.transactions);
  for (const [index, tx] of offline.parsed.transactions.entries()) {
    const classified = classifiedRows[index];
    const file = fileOf.get(tx);
    if (file) (byFile[file] ??= []).push(classified.disposition);
    if (classified.disposition === "CONFLICT") {
      problems.push(`${tx.externalId}: differs from the ledger row with its identity in ${classified.conflicts.join(", ")}`);
    } else if (classified.disposition === "INVALID") {
      problems.push(`${tx.externalId}: invalid (${classified.errors.join("; ")})`);
    }
  }
  const dispositions: SchwabLedgerCheck["dispositions"] = {};
  for (const file of FILE_ORDER) if (byFile[file]) dispositions[file] = tallyOf(byFile[file]);

  return { parsed: offline.parsed, problems, rowsAfterExpected: offline.rowsAfterExpected, accountKey, accountExists: stored !== null, instruments, dispositions };
}

/**
 * Checks, and when nothing stops it commits one batch per file with rows the ledger lacks, then
 * compares the ledger's holdings and cash for the account with `expected`. A file is "nothing
 * new", and stores and stages nothing, only when every one of its rows is an exact duplicate of a
 * stored row, so re-running on the same exports adds nothing; a newer export adds only its new
 * rows. Every file's batch commits in one transaction, after the check runs again inside it and
 * with every row new or an exact duplicate at commit (`stageAndCommit`): either all of them are
 * committed or nothing is, and a refusal throws `LoaderCommitRefused`. Undo a batch with
 * `scripts/rollback-import-batch.ts`.
 *
 * `rebuild: false` skips the valuation rebuild (tests that do not need it).
 */
export async function importSchwabExports(
  prisma: PrismaClient,
  vault: VaultContext,
  files: SchwabExportFiles,
  profile: SchwabProfile,
  options: { rebuild?: boolean } = {}
): Promise<SchwabImportOutcome> {
  const check = await checkSchwabAgainstLedger(prisma, vault, files, profile);
  if (check.problems.length) return { status: "REFUSED", check };

  const planned: Array<LoaderBatch & { file: SchwabFile }> = [];
  for (const file of FILE_ORDER) {
    const exportFile = files[file];
    const result = check.parsed[file];
    if (!exportFile || !result) continue;
    planned.push({
      file,
      filename: exportFile.filename,
      provider: SCHWAB_PROVIDER,
      kind: RawPayloadKind.CSV_TEXT,
      source: TransactionSource.CSV,
      content: exportFile.content,
      metadata: { export: file, period: { from: result.from, to: result.to }, profile, heldOut: result.heldOut },
      transactions: result.transactions,
      heldOutCount: result.heldOut.length
    });
  }
  const plan = await planLoaderBatches(prisma, vault, planned);
  const committed = await stageAndCommit(prisma, vault, {
    batches: plan.toStage,
    expect: "NEW_OR_DUPLICATE",
    alreadyStored: plan.alreadyStored,
    recheck: async (tx) => (await checkSchwabAgainstLedger(tx, vault, files, profile)).problems
  });
  const outcomeOf = new Map(plan.toStage.map((batch, index) => [batch, committed[index]]));
  const batches: SchwabBatchOutcome[] = planned.map((batch) => {
    const done = outcomeOf.get(batch);
    return done ? { file: batch.file, status: "COMMITTED", ...done } : { file: batch.file, filename: batch.filename, status: "NOTHING_NEW" };
  });

  const ledgerDifferences = profile.expected ? await ledgerDifferencesFromExpected(prisma, vault, check, profile) : [];
  let valuation: string | null = null;
  if (options.rebuild !== false && batches.some((batch) => batch.status === "COMMITTED" && batch.inserted > 0)) {
    valuation = (await rebuildAfterLedgerChange(prisma, vault, { backfill: false })).valuation.status;
  }
  return { status: ledgerDifferences.length ? "LEDGER_DIFFERS" : "COMMITTED", check, batches, ledgerDifferences, valuation };
}

/** The ledger's holdings and cash for the account as of `expected.asOf` against it, instruments named by the profile's symbols. */
async function ledgerDifferencesFromExpected(
  prisma: PrismaClient,
  vault: VaultContext,
  check: SchwabLedgerCheck,
  profile: SchwabProfile
): Promise<string[]> {
  const expected = profile.expected;
  if (!expected) return [];
  const account = await findAccountByKey(prisma, vault, check.accountKey);
  if (!account) return differencesFromExpected(expected, new Decimal(0), []);

  // The catalogue may know an instrument by another symbol; name it as the profile does.
  const symbols = new Map<string, string>();
  for (const [symbol, identity] of identitiesOf(check.parsed.transactions)) {
    const lookup = await findInstrumentByIdentity(prisma, identity, { own: ownInstruments(prisma, vault) });
    if (lookup.status === "RESOLVED") symbols.set(lookup.instrumentId, symbol);
  }

  // Only rows up to the end of `expected.asOf`: a later row is not part of the state it describes.
  const end = endOfDay(expected.asOf);
  const { transactions, inputs } = await loadLedgerInputs(prisma, vault);
  const ledger = computeLedgerHoldings(inputs.filter((_, index) => transactions[index].tradeDate <= end));
  const differences: string[] = [];
  let cash = new Decimal(0);
  for (const line of ledger.cash.filter((line) => line.accountId === account.id)) {
    if (line.currency === profile.account.currency) cash = cash.plus(line.balance);
    else if (!line.balance.isZero()) differences.push(`cash holds ${line.balance.toFixed(2)} ${line.currency}, expected none`);
  }
  const positions = ledger.holdings
    .filter((holding) => holding.accountId === account.id)
    .map((holding) => ({ symbol: symbols.get(holding.instrumentId) ?? holding.symbol ?? holding.instrumentId, quantity: holding.quantity }));
  return [...differences, ...differencesFromExpected(expected, cash, positions)];
}
