/**
 * What `scripts/import-corrections.ts` does with a parsed correction file
 * (`parseCorrectionFile` in `./corrections.ts`): check it against one user's ledger (read-only),
 * and commit it as one batch through the import engine (`stageAndCommit`).
 *
 * The check is the commit's admission rule, and the commit's transaction runs the whole of it
 * again: the account must exist with the file's name and currency (a correction repairs an
 * existing account, and resolving it with another name would overwrite the stored one), every
 * row must be new, and every instrument must be one the catalogue already has without new
 * aliases, or (with `newInstruments`) one the row may add. A ledger changed between the check
 * and the commit is judged as it is at commit.
 *
 * Nothing here logs; problems name correction ids, symbols, and the account, for the person
 * running the script on their own host.
 */
import { RawPayloadKind, TransactionSource, type PrismaClient } from "@prisma/client";
import { CORRECTION_PROVIDER, mayAddInstrument, type parseCorrectionFile } from "@/lib/import/corrections";
import { stageAndCommit, type LoaderCommitted } from "@/lib/import/loader-commit";
import { classifyTransactions, lookupOptions } from "@/lib/ledger/ingestion";
import { findInstrumentByIdentity } from "@/lib/ledger/instruments";
import { ownInstruments } from "@/lib/ledger/own-instruments";
import type { VaultContext } from "@/lib/vault/context";
import { findAccountByKey } from "@/lib/vault/repos/accounts";
import type { Db } from "@/lib/vault/rows";

export type ParsedCorrection = ReturnType<typeof parseCorrectionFile>;

export type CorrectionCheck = {
  /** `<institution slug>:<durable key>` of the account the file repairs. */
  accountKey: string;
  /** Each row's classification against the ledger, in file order. */
  dispositions: string[];
  /** ISINs or FIGIs of instruments the catalogue lacks that the commit would add. */
  added: string[];
  /** Everything that stops the commit; empty when it may go ahead. */
  problems: string[];
};

/** Thrown by `commitCorrection` when the check finds problems; nothing has been written. */
export class CorrectionRefused extends Error {
  /** A refusal: its message is fixed and written for the operator; the problems are printed from `problems`. */
  readonly status = 409;
  constructor(readonly problems: string[]) {
    super(`Refusing to commit while rows are not cleanly new (${problems.length} problems)`);
    this.name = "CorrectionRefused";
  }
}

/** The file against the user's ledger, read-only (see the module comment). */
export async function checkCorrectionAgainstLedger(db: Db, vault: VaultContext, parsed: ParsedCorrection, options: { newInstruments: boolean }): Promise<CorrectionCheck> {
  const { file, transactions } = parsed;
  const accountKey = `${file.account.institutionSlug}:${file.account.durableKey}`;
  const problems: string[] = [];
  const account = await findAccountByKey(db, vault, accountKey);
  if (!account) problems.push(`account ${accountKey} does not exist for this user`);
  else if (account.name !== file.account.name || account.currency !== file.account.currency) {
    problems.push(
      `the account's name and currency in the file (${file.account.name}, ${file.account.currency}) must equal the stored account's ` +
        `(${account.name}, ${account.currency}); committing would overwrite them`
    );
  }

  const classified = await classifyTransactions(db, vault, transactions);
  const dispositions = classified.map((row) => row.disposition);
  const added = new Set<string>();
  for (const [index, tx] of transactions.entries()) {
    if (dispositions[index] !== "NEW") problems.push(`${tx.externalId}: classified ${dispositions[index]}`);
    if (!tx.instrument) continue;
    // Corrections attach to instruments the ledger already knows; never mint a twin.
    // Looked up as the commit will: by the user's own ledger for ties, and by what a row of this type can say about its line.
    const lookup = await findInstrumentByIdentity(db, tx.instrument, lookupOptions(ownInstruments(db, vault), tx));
    if (lookup.status === "UNRESOLVED" && options.newInstruments && mayAddInstrument(tx.instrument)) {
      added.add(tx.instrument.isin ?? tx.instrument.figi ?? "");
    } else if (lookup.status !== "RESOLVED") {
      problems.push(
        `${tx.externalId}: instrument ${tx.instrument.symbol} is ${lookup.status}` +
          (lookup.status === "UNRESOLVED" ? " (--new-instruments adds one named by a valid ISIN or FIGI with a name)" : "")
      );
    } else if (lookup.aliasesToAttach.length) {
      problems.push(`${tx.externalId}: instrument ${tx.instrument.symbol} would gain aliases ${JSON.stringify(lookup.aliasesToAttach)}`);
    }
  }
  return { accountKey, dispositions, added: [...added], problems };
}

/**
 * Checks, then stores the exact file as a `MANUAL_JSON` raw payload and commits one batch with
 * every row new (`ALL_NEW`), after `checkCorrectionAgainstLedger` runs again inside the commit's
 * transaction. Throws `CorrectionRefused`, having written nothing, when the first check finds
 * problems, and `LoaderCommitRefused` when the commit is refused. The caller rebuilds the
 * valuation.
 */
export async function commitCorrection(
  prisma: PrismaClient,
  vault: VaultContext,
  params: { filename: string; content: string; parsed: ParsedCorrection; newInstruments: boolean }
): Promise<{ check: CorrectionCheck; committed: LoaderCommitted }> {
  const { filename, content, parsed, newInstruments } = params;
  const check = await checkCorrectionAgainstLedger(prisma, vault, parsed, { newInstruments });
  if (check.problems.length) throw new CorrectionRefused(check.problems);
  const [committed] = await stageAndCommit(prisma, vault, {
    batches: [
      {
        filename,
        provider: CORRECTION_PROVIDER,
        kind: RawPayloadKind.MANUAL_JSON,
        source: TransactionSource.MANUAL,
        content,
        metadata: { title: parsed.file.title, reason: parsed.file.reason },
        transactions: parsed.transactions
      }
    ],
    expect: "ALL_NEW",
    // The check passes each row on its own; only the commit sees what two rows do together (one
    // claiming a line, the next then needing a new one), so the commit holds the same line.
    noNewInstruments: !newInstruments,
    recheck: async (tx) => (await checkCorrectionAgainstLedger(tx, vault, parsed, { newInstruments })).problems
  });
  return { check, committed };
}
