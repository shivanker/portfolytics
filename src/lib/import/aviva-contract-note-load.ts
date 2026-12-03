/**
 * What `scripts/import-aviva-contract-notes.ts` does once the confirmations (or the transcribed
 * transaction history) have passed the offline check (`checkAvivaContractNotes` or
 * `checkAvivaTransactionHistory` in `./aviva-contract-note.ts`): match each trade against the
 * rows the user's ledger already has for the plan (read-only, through the vault), and commit the
 * trades it lacks as one batch.
 *
 * Confirmations overlap the yearly statements and anything else already loaded, so a trade is
 * looked for first: the same fund and direction, the same units to three places, a date within
 * five days. Rows this importer wrote from the same kind of evidence are left out of that search,
 * so a re-run finds its own earlier rows by their import identity instead and adds nothing. A
 * trade in a period a loaded statement covers must be found, since the statement is the complete
 * record of its year.
 *
 * The raw payload is stored before any row: the transaction history's JSON exactly as read, or
 * the extracted text of every confirmation that supplies a new trade, each after a line
 * `==== <file name>`. The PDFs themselves are not stored; the metadata keeps each one's SHA-256.
 *
 * Nothing here logs; both functions return counts, statuses, and problems for the caller to
 * print. Problems name order numbers, dates, funds, and figures, so they are for the person
 * running the loader on their own host, never for a log line.
 */
import { ImportBatchStatus, RawPayloadKind, TransactionSource, TransactionType, type PrismaClient } from "@prisma/client";
import { Decimal } from "@/lib/decimal";
import {
  AVIVA_CONTRACT_NOTE_PROVIDER,
  AVIVA_HISTORY_PROVIDER,
  avivaNoteTransactions,
  matchAvivaNoteTrades,
  type CheckedAvivaTrade,
  type CheckedAvivaTrades,
  type LedgerTradeForMatching
} from "@/lib/import/aviva-contract-note";
import { AVIVA_STATEMENT_PROVIDER } from "@/lib/import/aviva-statement";
import { stageAndCommit } from "@/lib/import/loader-commit";
import { classifyTransactions } from "@/lib/ledger/ingestion";
import { findInstrumentByIdentity } from "@/lib/ledger/instruments";
import { loadTransactions } from "@/lib/ledger/loader";
import type { CanonicalTransaction, InstrumentIdentity } from "@/lib/ledger/types";
import type { VaultContext } from "@/lib/vault/context";
import { findAccountByKey } from "@/lib/vault/repos/accounts";
import { listImportBatches } from "@/lib/vault/repos/import-batches";
import { getRawPayload } from "@/lib/vault/repos/raw-payloads";
import type { Db } from "@/lib/vault/rows";

export type AvivaTradesLedgerCheck = {
  /** The last day a committed yearly statement of the plan covers, or null. */
  statementsThrough: string | null;
  /** Trades the ledger already has, with the row that answers for each and that row's source (its id's prefix). */
  matched: Array<{ orderReference: string; transactionId: string; source: string }>;
  /** For a history: how often the ledger row's date equals the history's execution date, by the row's source. */
  dateAgreement: Record<string, { same: number; all: number }>;
  /** Trades not found in the ledger whose rows an earlier run of this importer already loaded. */
  loadedEarlier: number;
  /** Trades the ledger lacks, oldest first: what a commit loads. */
  toLoad: CheckedAvivaTrade[];
  /** Every row the fresh trades would write, classified against the ledger and counted. */
  dispositions: Record<string, number>;
  funds: Array<{ isin: string; name: string; status: "existing" | "new" }>;
  /** Everything that stops a commit, the offline check's problems included; empty when it may go ahead. */
  problems: string[];
};

export type AvivaTradesCommitResult = {
  check: AvivaTradesLedgerCheck;
  /** Null when there was nothing new (then nothing is stored). */
  batchId: string | null;
  rawPayloadId: string | null;
  inserted: number;
  /** The account's cash and units per fund (by ISIN) over every row it holds, after the commit. */
  cash: Decimal;
  units: Array<{ isin: string; units: Decimal }>;
};

/** Thrown by `commitAvivaTrades` when the check finds problems; nothing has been written. */
export class AvivaTradesImportRefused extends Error {
  constructor(readonly problems: string[]) {
    super(`Refusing to import while there are problems (${problems.length})`);
    this.name = "AvivaTradesImportRefused";
  }
}

function tally(values: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

/** The id prefix of the rows this importer writes from the given kind of evidence. */
function ownPrefix(checked: CheckedAvivaTrades): string {
  return `${checked.fromHistory ? "aviva-history" : "aviva-note"}:${checked.profile.planNumber}:`;
}

/** Each shared catalogue instrument's ISIN, from its column or an ISIN alias. */
async function instrumentIsins(prisma: Db, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await prisma.instrument.findMany({
    where: { id: { in: ids } },
    select: { id: true, isin: true, aliases: { where: { aliasType: { in: ["isin", "ISIN"] } }, select: { aliasValue: true } } }
  });
  const isins = new Map<string, string>();
  for (const row of rows) {
    const isin = row.isin ?? row.aliases[0]?.aliasValue;
    if (isin) isins.set(row.id, isin.toUpperCase());
  }
  return isins;
}

/** The last day the plan's committed yearly statements cover, from their raw payloads' sealed metadata. */
async function statementsThrough(prisma: Db, vault: VaultContext, planNumber: string): Promise<string | null> {
  let through: string | null = null;
  for (const batch of await listImportBatches(prisma, vault, { status: ImportBatchStatus.COMMITTED })) {
    const raw = await getRawPayload(prisma, vault, batch.rawPayloadId);
    if (!raw || raw.provider !== AVIVA_STATEMENT_PROVIDER) continue;
    const period = (raw.metadata as { period?: { planNumber?: unknown; to?: unknown } } | null)?.period;
    if (period?.planNumber !== planNumber || typeof period.to !== "string") continue;
    if (!through || period.to > through) through = period.to;
  }
  return through;
}

function legId(checked: CheckedAvivaTrades, trade: CheckedAvivaTrade): string {
  return `${ownPrefix(checked)}${trade.orderReference}:${trade.side === "BUY" ? "buy" : "sell"}`;
}

function rows(checked: CheckedAvivaTrades, trades: CheckedAvivaTrade[]): CanonicalTransaction[] {
  return avivaNoteTransactions(trades, { account: checked.account, funds: checked.profile.funds, internalCash: checked.profile.internalCash });
}

/**
 * The trades against the user's ledger, read-only: the plan's account must exist (its
 * statements are loaded first) and match the profile; each trade is matched against the trades
 * the account holds; a trade the ledger lacks may not fall in a period a loaded statement covers,
 * and a history trade may not be new when its fund's dates cannot be placed; every fund resolves
 * to one catalogue instrument or none, and no row conflicts with a stored one.
 */
export async function checkAvivaTradesAgainstLedger(prisma: Db, vault: VaultContext, checked: CheckedAvivaTrades): Promise<AvivaTradesLedgerCheck> {
  const problems = [...checked.problems];
  const empty: AvivaTradesLedgerCheck = { statementsThrough: null, matched: [], dateAgreement: {}, loadedEarlier: 0, toLoad: [], dispositions: {}, funds: [], problems };
  const stored = await findAccountByKey(prisma, vault, checked.accountKey);
  if (!stored) {
    problems.push(`account ${checked.accountKey} does not exist; load the plan's statements first`);
    return empty;
  }
  const { account } = checked;
  if (stored.name !== account.name || stored.currency !== account.currency || stored.accountType !== account.accountType) {
    problems.push(`account ${checked.accountKey} is stored as (${stored.name}, ${stored.currency}, ${stored.accountType}); committing this profile would overwrite it`);
  }

  // What the ledger already has for the account, apart from rows this importer wrote from the
  // same kind of evidence. Rows from the other kind count as already there.
  const prefix = ownPrefix(checked);
  const held = (await loadTransactions(prisma, vault)).filter(
    (tx) => tx.accountId === stored.id && (tx.type === TransactionType.BUY || tx.type === TransactionType.SELL) && !tx.externalId?.startsWith(prefix)
  );
  const isins = await instrumentIsins(prisma, [...new Set(held.flatMap((tx) => (tx.instrumentId ? [tx.instrumentId] : [])))]);
  const sourceOf = new Map(held.map((tx) => [tx.id, (tx.externalId ?? "?").split(":")[0]]));
  const ledger: LedgerTradeForMatching[] = held.map((tx) => ({
    id: tx.id,
    isin: (tx.instrumentId && isins.get(tx.instrumentId)) || null,
    side: tx.type === TransactionType.BUY ? "BUY" : "SELL",
    units: tx.quantity ?? new Decimal(0),
    date: tx.tradeDate.toISOString().slice(0, 10)
  }));
  const { fresh, matched } = matchAvivaNoteTrades(checked.trades, ledger);

  const through = await statementsThrough(prisma, vault, checked.profile.planNumber);
  for (const trade of fresh) {
    if (through && trade.executedOn <= through) {
      problems.push(`order ${trade.orderReference} (${trade.executedOn} ${trade.side} ${trade.units.toFixed()} ${trade.name}) is not in the statement that covers its date`);
    }
    if (checked.undatedOrders.has(trade.orderReference)) {
      problems.push(`order ${trade.orderReference} (${trade.name}) is new, and the history file does not say how its fund's dates relate to execution dates`);
    }
  }

  let transactions: CanonicalTransaction[] = [];
  try {
    transactions = rows(checked, fresh);
  } catch (error) {
    problems.push(error instanceof Error ? error.message : "the trades' rows could not be built");
  }
  const dispositions = new Map<string, string>();
  const classifiedRows = await classifyTransactions(prisma, vault, transactions);
  for (const [index, tx] of transactions.entries()) {
    const classified = classifiedRows[index];
    dispositions.set(tx.externalId as string, classified.disposition);
    if (classified.disposition === "CONFLICT" || classified.disposition === "INVALID") problems.push(`${tx.externalId}: classified ${classified.disposition}`);
  }
  const toLoad = fresh.filter((trade) => dispositions.get(legId(checked, trade)) === "NEW");

  const identities = new Map<string, InstrumentIdentity>();
  for (const tx of transactions) if (tx.instrument?.isin) identities.set(tx.instrument.isin, tx.instrument);
  const funds: AvivaTradesLedgerCheck["funds"] = [];
  for (const [isin, identity] of identities) {
    const lookup = await findInstrumentByIdentity(prisma, identity);
    if (lookup.status === "RESOLVED") funds.push({ isin, name: identity.name ?? isin, status: "existing" });
    else if (lookup.status === "UNRESOLVED") funds.push({ isin, name: identity.name ?? isin, status: "new" });
    else problems.push(`fund ${isin} is ${lookup.status} in the instrument catalogue`);
  }

  const dateAgreement: AvivaTradesLedgerCheck["dateAgreement"] = {};
  if (checked.fromHistory) {
    for (const { trade, ledger: row } of matched) {
      const source = sourceOf.get(row.id) ?? "?";
      const count = (dateAgreement[source] ??= { same: 0, all: 0 });
      count.all += 1;
      if (row.date === trade.executedOn) count.same += 1;
    }
  }

  return {
    statementsThrough: through,
    matched: matched.map(({ trade, ledger: row }) => ({ orderReference: trade.orderReference, transactionId: row.id, source: sourceOf.get(row.id) ?? "?" })),
    dateAgreement,
    loadedEarlier: fresh.length - toLoad.length,
    toLoad,
    dispositions: tally([...dispositions.values()]),
    funds: funds.sort((a, b) => a.isin.localeCompare(b.isin)),
    problems
  };
}

/**
 * Checks, then commits the trades the ledger lacks as one batch, after storing their evidence as
 * its raw payload; nothing is stored when there is nothing new. The commit's transaction runs the
 * check again and requires the same trades to load and every row to be new at commit; otherwise
 * nothing is written (`LoaderCommitRefused`, from `./loader-commit.ts`). Throws
 * `AvivaTradesImportRefused`, having written nothing, when the check finds problems. The caller
 * rebuilds the valuation (`rebuildAfterLedgerChange`) after a batch is committed.
 */
export async function commitAvivaTrades(prisma: PrismaClient, vault: VaultContext, checked: CheckedAvivaTrades): Promise<AvivaTradesCommitResult> {
  const check = await checkAvivaTradesAgainstLedger(prisma, vault, checked);
  if (check.problems.length) throw new AvivaTradesImportRefused(check.problems);
  const stored = await findAccountByKey(prisma, vault, checked.accountKey);
  if (!stored) throw new Error(`Account ${checked.accountKey} is missing`);

  let batchId: string | null = null;
  let rawPayloadId: string | null = null;
  let inserted = 0;
  const { toLoad } = check;
  if (toLoad.length) {
    const used = new Set(toLoad.map((trade) => trade.file));
    const files = checked.files.filter((file) => used.has(file.filename));
    const content = checked.fromHistory ? files[0].text : files.map((file) => `==== ${file.filename}\n${file.text}`).join("\n");
    const provider = checked.fromHistory ? AVIVA_HISTORY_PROVIDER : AVIVA_CONTRACT_NOTE_PROVIDER;
    const filename = `${checked.fromHistory ? "aviva-transaction-history" : "aviva-contract-notes"}-${toLoad[0].executedOn}-to-${toLoad[toLoad.length - 1].executedOn}`;
    const loadKey = (trades: CheckedAvivaTrade[]) => trades.map((trade) => legId(checked, trade)).sort().join("\n");
    const [committed] = await stageAndCommit(prisma, vault, {
      batches: [
        {
          filename,
          provider,
          kind: RawPayloadKind.CSV_TEXT,
          source: TransactionSource.CSV,
          content,
          metadata: {
            format: checked.fromHistory ? "transcribed history JSON, not CSV" : "confirmation text, each file after a line '==== <file name>', not CSV",
            files: files.map((file) => ({ file: file.filename, ...file.extraction })),
            planNumber: checked.profile.planNumber,
            profile: checked.profile,
            alreadyInLedger: check.matched
          },
          transactions: rows(checked, toLoad)
        }
      ],
      expect: "ALL_NEW",
      recheck: async (tx) => {
        const again = await checkAvivaTradesAgainstLedger(tx, vault, checked);
        if (again.problems.length) return again.problems;
        return loadKey(again.toLoad) === loadKey(toLoad) ? [] : ["the trades the ledger lacks changed since the check"];
      }
    });
    batchId = committed.batchId;
    rawPayloadId = committed.rawPayloadId;
    inserted = committed.inserted;
  }

  const after = (await loadTransactions(prisma, vault)).filter((tx) => tx.accountId === stored.id);
  const isins = await instrumentIsins(prisma, [...new Set(after.flatMap((tx) => (tx.instrumentId ? [tx.instrumentId] : [])))]);
  let cash = new Decimal(0);
  const units = new Map<string, Decimal>();
  for (const tx of after) {
    cash = cash.plus(tx.amount);
    if (tx.type !== TransactionType.BUY && tx.type !== TransactionType.SELL) continue;
    const isin = (tx.instrumentId && isins.get(tx.instrumentId)) || "?";
    const quantity = tx.quantity ?? new Decimal(0);
    units.set(isin, (units.get(isin) ?? new Decimal(0)).plus(tx.type === TransactionType.BUY ? quantity : quantity.negated()));
  }
  return {
    check,
    batchId,
    rawPayloadId,
    inserted,
    cash,
    units: [...units.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([isin, quantity]) => ({ isin, units: quantity }))
  };
}
