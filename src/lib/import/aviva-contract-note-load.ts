/**
 * What `scripts/import-aviva-contract-notes.ts` does once the confirmations (or the transcribed
 * transaction history) have passed the offline check (`checkAvivaContractNotes` or
 * `checkAvivaTransactionHistory` in `./aviva-contract-note.ts`): match each trade against the
 * rows the user's ledger already has for the plan (read-only, through the vault), and commit the
 * trades it lacks as one batch.
 *
 * The plan's account must be bound to the plan by a committed yearly statement: a statement batch
 * of the same plan whose rows are in that account. Confirmations overlap the yearly statements
 * and anything else already loaded, so each trade is looked for first (`matchAvivaNoteTrades`):
 * a row this importer wrote records its order, and answers for that order only, which must agree
 * with it; any other row answers for a trade with the same fund, direction, units, and value
 * within the precision the sources print, dated within five days, unless an earlier run recorded
 * it answering for another order. An order already loaded must have exactly the legs this profile
 * would write for it now, or the earlier batch has to be rolled back first. A switch the profile
 * names must be complete across the trades given and the ledger before any of its legs is
 * written. A trade in a period a loaded statement covers must be found, since the statement is
 * the complete record of its year.
 *
 * The raw payload is stored before any row: the transaction history's JSON exactly as read, or
 * the extracted text of every confirmation that supplies a new trade or a new match, each after a
 * line `==== <file name>`. The PDFs themselves are not stored; the metadata keeps each one's
 * SHA-256, and the trades found already in the ledger with the row (by import identity) that
 * answers for each, so a later run does not let that row answer for another order nor that order
 * be answered by another row. A run whose every trade is already in the ledger still commits a
 * batch, with no rows, when it finds a match no earlier run recorded: the record is the batch's.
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
  avivaOrderPrefix,
  matchAvivaNoteTrades,
  ORDER_REFERENCE_PATTERN,
  type CheckedAvivaTrade,
  type CheckedAvivaTrades,
  type LedgerTradeForMatching
} from "@/lib/import/aviva-contract-note";
import { AVIVA_STATEMENT_PROVIDER } from "@/lib/import/aviva-statement";
import { LoaderCommitRefused, stageAndCommit } from "@/lib/import/loader-commit";
import { unstorableFields } from "@/lib/import/storable";
import { classifyTransactions, MATCH_RECORD_KEY } from "@/lib/ledger/ingestion";
import { findInstrumentByIdentity } from "@/lib/ledger/instruments";
import { ownInstruments } from "@/lib/ledger/own-instruments";
import { loadTransactions } from "@/lib/ledger/loader";
import type { CanonicalTransaction, InstrumentIdentity } from "@/lib/ledger/types";
import type { VaultContext } from "@/lib/vault/context";
import { findAccountByKey } from "@/lib/vault/repos/accounts";
import { listImportBatches } from "@/lib/vault/repos/import-batches";
import { getRawPayload } from "@/lib/vault/repos/raw-payloads";
import type { Db } from "@/lib/vault/rows";
import { listLedger, type VaultTransaction } from "@/lib/vault/repos/transactions";

export type AvivaTradesLedgerCheck = {
  /** The last day a committed yearly statement of the plan, in this account, covers, or null. */
  statementsThrough: string | null;
  /**
   * Trades the ledger already has, with the row that answers for each, its import identity, and
   * its source (its id's prefix). A trade answered by a row of another source also keeps what its
   * confirmation or history row printed (`printed`), which a later run of the same kind of
   * evidence must print again.
   */
  matched: Array<{ orderReference: string; transactionId: string; dedupKey: string; source: string; printed?: string }>;
  /** Matches to rows of other sources that no earlier run recorded: a commit records them, even when there is nothing to load. */
  newMatches: number;
  /** Those matches, as `<order reference>=<import identity>`, sorted. */
  newMatchKeys: string[];
  /** For a history: how often the ledger row's date equals the history's execution date, by the row's source. */
  dateAgreement: Record<string, { same: number; all: number }>;
  /** Trades whose rows an earlier run of this importer, from the same kind of evidence, already loaded. */
  loadedEarlier: number;
  /** Trades the ledger lacks, oldest first: what a commit loads. */
  toLoad: CheckedAvivaTrade[];
  /** Exactly the rows a commit stages for `toLoad`. */
  rows: CanonicalTransaction[];
  /** Every row the fresh trades would write, classified against the ledger and counted. */
  dispositions: Record<string, number>;
  funds: Array<{ isin: string; name: string; status: "existing" | "new" }>;
  /** Everything that stops a commit, the offline check's problems included; empty when it may go ahead. */
  problems: string[];
};

export type AvivaTradesCommitResult = {
  check: AvivaTradesLedgerCheck;
  /** Null when there was nothing new, neither a trade nor a match (then nothing is stored). */
  batchId: string | null;
  rawPayloadId: string | null;
  inserted: number;
  /** The account's cash and units per fund (by ISIN) over every row it holds, after the commit. */
  cash: Decimal;
  units: Array<{ isin: string; units: Decimal }>;
};

/** Thrown by `commitAvivaTrades` when the check finds problems; nothing has been written. */
export class AvivaTradesImportRefused extends Error {
  /** A refusal: its message is fixed and written for the operator; the problems are printed from `problems`. */
  readonly status = 409;
  constructor(readonly problems: string[]) {
    super(`Refusing to import while there are problems (${problems.length})`);
    this.name = "AvivaTradesImportRefused";
  }
}

/** Thrown inside a commit's recheck when another run recorded everything this run would have; caught by `commitAvivaTrades`. */
class NothingNewAtCommit extends Error {
  constructor() {
    super("another run recorded these matches first");
    this.name = "NothingNewAtCommit";
  }
}

function tally(values: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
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

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const day = (date: Date) => date.toISOString().slice(0, 10);

/**
 * The committed batches that bear on the plan: the last day its yearly statements in this
 * account cover (a statement of the plan whose rows are in another account is a problem), and the
 * orders earlier runs of this importer recorded ledger rows as answering for, by import identity.
 */
async function planEvidence(
  prisma: Db,
  vault: VaultContext,
  checked: CheckedAvivaTrades,
  accountId: string,
  rows: VaultTransaction[]
): Promise<{ through: string | null; bound: boolean; claims: Map<string, string>; printed: Map<string, Array<{ printed: string; batchId: string }>>; problems: string[] }> {
  const planNumber = checked.profile.planNumber;
  let through: string | null = null;
  let bound = false;
  const claims = new Map<string, string>();
  /** What each recorded match's evidence printed, by `<order reference>=<import identity>`, with the batch that recorded it. */
  const printed = new Map<string, Array<{ printed: string; batchId: string }>>();
  const problems: string[] = [];
  for (const batch of await listImportBatches(prisma, vault, { status: ImportBatchStatus.COMMITTED, oldestFirst: true })) {
    const raw = await getRawPayload(prisma, vault, batch.rawPayloadId);
    if (!raw) continue;
    const metadata = raw.metadata as { period?: { planNumber?: unknown; to?: unknown }; planNumber?: unknown; alreadyInLedger?: unknown } | null;
    if (raw.provider === AVIVA_STATEMENT_PROVIDER) {
      const period = metadata?.period;
      if (period?.planNumber !== planNumber || typeof period.to !== "string") continue;
      const accounts = new Set(rows.filter((tx) => tx.importBatchId === batch.id).map((tx) => tx.accountId));
      if ([...accounts].some((id) => id !== accountId)) {
        problems.push(`a committed statement of plan ${planNumber} (batch ${batch.id}) is in another account than ${checked.accountKey}; the profile's account and plan do not belong together`);
        continue;
      }
      if (!accounts.has(accountId)) continue;
      bound = true;
      if (!through || period.to > through) through = period.to;
    } else if ((raw.provider === AVIVA_CONTRACT_NOTE_PROVIDER || raw.provider === AVIVA_HISTORY_PROVIDER) && metadata?.planNumber === planNumber && Array.isArray(metadata[MATCH_RECORD_KEY])) {
      for (const entry of metadata[MATCH_RECORD_KEY] as Array<{ orderReference?: unknown; dedupKey?: unknown; printed?: unknown }>) {
        if (typeof entry?.dedupKey !== "string" || typeof entry.orderReference !== "string") continue;
        const earlier = claims.get(entry.dedupKey);
        if (earlier && earlier !== entry.orderReference) problems.push(`earlier runs recorded one ledger row as answering for orders ${earlier} and ${entry.orderReference}`);
        else claims.set(entry.dedupKey, entry.orderReference);
        if (typeof entry.printed === "string") {
          const key = `${entry.orderReference}=${entry.dedupKey}`;
          printed.set(key, [...(printed.get(key) ?? []), { printed: entry.printed, batchId: batch.id }]);
        }
      }
    }
  }
  return { through, bound, claims, printed, problems };
}

/**
 * What a confirmation or a history row printed about its order beyond the leg's figures, as the
 * row's metadata records it: compared when the same kind of evidence presents the order again.
 * The file and line are where it was read, not what it says, so they are left out.
 */
function printedOf(metadata: unknown): string {
  const record = (metadata ?? {}) as { avivaNote?: Record<string, unknown>; avivaHistory?: Record<string, unknown> };
  const pick = (from: Record<string, unknown>, keys: string[]) => keys.map((key) => from[key] ?? null);
  if (record.avivaNote) return JSON.stringify(["note", ...pick(record.avivaNote, ["orderReference", "executedAt", "settlesOn", "orderType", "name"])]);
  if (record.avivaHistory) return JSON.stringify(["history", ...pick(record.avivaHistory, ["orderReference", "shownOn", "executedOn", "code", "name"])]);
  return "";
}

/** What a trade's evidence printed, exactly as `printedOf` reads it from a row this trade writes. */
function printedOfTrade(trade: CheckedAvivaTrade): string {
  return trade.history
    ? JSON.stringify(["history", trade.orderReference, trade.history.shownOn, trade.executedOn, trade.history.code, trade.name])
    : JSON.stringify(["note", trade.orderReference, trade.executedAt, trade.settlesOn, trade.orderType, trade.name]);
}
const printedKind = (printed: string) => (printed.startsWith('["history"') ? "history" : printed.startsWith('["note"') ? "note" : "");

/** A leg as compared between the ledger and this run: name, type, and amount (and, for the same kind of evidence, units, price, and day). */
function legKey(tx: { externalId?: string | null; type: TransactionType; amount: Decimal.Value | null; quantity?: Decimal.Value | null; price?: Decimal.Value | null; tradeDate: Date }, full: boolean): string {
  const leg = (tx.externalId ?? "").split(":").pop();
  const parts = [leg, tx.type, new Decimal(tx.amount ?? 0).toFixed(2)];
  if (full) parts.push(tx.quantity == null ? "" : new Decimal(tx.quantity).toFixed(), tx.price == null ? "" : new Decimal(tx.price).toFixed(), day(tx.tradeDate));
  return parts.join("|");
}

/**
 * The trades against the user's ledger, read-only: the plan's account must exist, match the
 * profile, and be bound to the plan by a committed statement; each trade is matched against the
 * trades the account holds; an order already loaded must have the legs this profile writes; a
 * named switch must be complete; a trade the ledger lacks may not fall in a period a loaded
 * statement covers, and a history trade may not be new when its date cannot be placed; every
 * fund resolves to one catalogue instrument or none, and no row conflicts with a stored one.
 */
export async function checkAvivaTradesAgainstLedger(prisma: Db, vault: VaultContext, checked: CheckedAvivaTrades): Promise<AvivaTradesLedgerCheck> {
  const problems = [...checked.problems];
  const empty: AvivaTradesLedgerCheck = { statementsThrough: null, matched: [], newMatches: 0, newMatchKeys: [], dateAgreement: {}, loadedEarlier: 0, toLoad: [], rows: [], dispositions: {}, funds: [], problems };
  const stored = await findAccountByKey(prisma, vault, checked.accountKey);
  if (!stored) {
    problems.push(`account ${checked.accountKey} does not exist; load the plan's statements first`);
    return empty;
  }
  const { account } = checked;
  if (stored.name !== account.name || stored.currency !== account.currency || stored.accountType !== account.accountType) {
    problems.push(`account ${checked.accountKey} is stored as (${stored.name}, ${stored.currency}, ${stored.accountType}); committing this profile would overwrite it`);
  }
  const planNumber = checked.profile.planNumber;
  const allRows = await listLedger(prisma, vault);
  const accountRows = allRows.filter((tx) => tx.accountId === stored.id);
  const evidence = await planEvidence(prisma, vault, checked, stored.id, allRows);
  problems.push(...evidence.problems);
  if (!evidence.bound) {
    problems.push(`no committed yearly statement ties plan ${planNumber} to account ${checked.accountKey}; load the plan's statements into that account first`);
    return { ...empty, problems };
  }

  // Every trade the account holds. A row this importer wrote records its order in its identity.
  const orderOf = new RegExp(`^aviva-(?:note|history):${escape(planNumber)}:(${ORDER_REFERENCE_PATTERN}):(?:buy|sell)$`);
  const held = accountRows.filter((tx) => tx.type === TransactionType.BUY || tx.type === TransactionType.SELL);
  const isins = await instrumentIsins(prisma, [...new Set(held.flatMap((tx) => (tx.instrumentId ? [tx.instrumentId] : [])))]);
  const sourceOf = new Map(held.map((tx) => [tx.id, (tx.externalId ?? "?").split(":")[0]]));
  const dedupOf = new Map(held.map((tx) => [tx.id, tx.dedupKey]));
  const ledger: LedgerTradeForMatching[] = held.map((tx) => ({
    id: tx.id,
    isin: (tx.instrumentId && isins.get(tx.instrumentId)) || null,
    side: tx.type === TransactionType.BUY ? "BUY" : "SELL",
    units: tx.quantity ?? new Decimal(0),
    date: day(tx.tradeDate),
    value: tx.amount.abs(),
    currency: tx.currency,
    // A Snowball export gives units and a rounded price; the row's cash was made from them.
    valueSource: sourceOf.get(tx.id) === "snowball" ? "fromPrice" : "stated",
    price: tx.price,
    orderReference: orderOf.exec(tx.externalId ?? "")?.[1] ?? null,
    claimedBy: evidence.claims.get(tx.dedupKey) ?? null
  }));
  const match = matchAvivaNoteTrades(checked.trades, ledger);
  problems.push(...match.problems);
  const { fresh, matched } = match;
  const recorded = matched.filter(({ ledger: row }) => row.orderReference);

  // The rows of the new trades and of the orders already loaded, built together so the
  // profile's switches are consumed as they will stand once this batch is in.
  let built: ReturnType<typeof avivaNoteTransactions> = { transactions: [], incompleteSwitches: [] };
  try {
    built = avivaNoteTransactions([...fresh, ...recorded.map(({ trade }) => trade)], { account: checked.account, funds: checked.profile.funds, internalCash: checked.profile.internalCash });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : "the trades' rows could not be built");
  }

  // An order already loaded must have exactly the legs this profile writes for it now: a changed
  // cash rule would otherwise leave the earlier legs standing beside the new ones.
  const ownKind = checked.fromHistory ? "aviva-history" : "aviva-note";
  for (const { trade } of recorded) {
    for (const kind of ["aviva-note", "aviva-history"]) {
      const prefix = `${kind}:${planNumber}:${trade.orderReference}:`;
      const storedLegs = accountRows.filter((tx) => tx.externalId?.startsWith(prefix));
      if (!storedLegs.length) continue;
      const full = kind === ownKind;
      const wanted = built.transactions.filter((tx) => tx.externalId?.startsWith(`${avivaOrderPrefix(trade)}:`)).map((tx) => legKey(tx, full)).sort();
      const have = storedLegs.map((tx) => legKey(tx, full)).sort();
      const batches = [...new Set(storedLegs.map((tx) => tx.importBatchId ?? "none"))].join(", ");
      if (wanted.join(",") !== have.join(",")) {
        problems.push(
          `order ${trade.orderReference} is in the ledger as ${have.map((key) => key.split("|").slice(0, 3).join(" ")).join("; ")}, ` +
            `but under this profile it would be ${wanted.map((key) => key.split("|").slice(0, 3).join(" ")).join("; ") || "nothing"}; roll back batch(es) ${batches} first`
        );
        continue;
      }
      // The same kind of evidence presenting the order again must print what was loaded: a
      // corrected execution time or settlement date is not "already loaded".
      if (!full) continue;
      const printedNow = new Set(built.transactions.filter((tx) => tx.externalId?.startsWith(`${avivaOrderPrefix(trade)}:`)).map((tx) => printedOf(tx.metadata)));
      if (storedLegs.some((tx) => !printedNow.has(printedOf(tx.metadata))) || printedNow.size !== 1) {
        problems.push(
          `order ${trade.orderReference} was loaded from a ${checked.fromHistory ? "history row" : "confirmation"} that prints it differently ` +
            `(execution date or time, settlement date, order type, fund code, or name); roll back batch(es) ${batches} first, then load again`
        );
      }
    }
  }

  // A trade answered by another source's row was recorded with what its evidence printed: the
  // same kind of evidence presenting the order again must print the same, as for a loaded order.
  for (const { trade, ledger: row } of matched) {
    if (row.orderReference) continue;
    const now = printedOfTrade(trade);
    const differing = (evidence.printed.get(`${trade.orderReference}=${dedupOf.get(row.id)}`) ?? []).filter(
      (entry) => printedKind(entry.printed) === printedKind(now) && entry.printed !== now
    );
    if (differing.length) {
      problems.push(
        `order ${trade.orderReference} was matched to a ledger row from a ${checked.fromHistory ? "history row" : "confirmation"} that prints it differently ` +
          `(execution date or time, settlement date, order type, fund code, or name); roll back batch(es) ${[...new Set(differing.map((entry) => entry.batchId))].join(", ")} first, then load again`
      );
    }
  }

  // A switch some of whose legs are written now must have every other leg in the ledger, as a
  // trade in pounds with no cash leg of its own: no deposit, withdrawal, or fee spent or supplied
  // its money. Each ledger trade stands for one missing leg at most.
  const ownCashLeg = new Set(
    accountRows.flatMap((tx) => {
      const leg = /^(.*):(?:deposit|withdrawal|fee)$/.exec(tx.externalId ?? "");
      return leg && (tx.type === TransactionType.DEPOSIT || tx.type === TransactionType.WITHDRAWAL || tx.type === TransactionType.FEE) ? [leg[1]] : [];
    })
  );
  const standsForLeg = new Set<string>();
  for (const { note, missing } of built.incompleteSwitches) {
    for (const named of missing) {
      const found = accountRows.find((tx) => {
        if (standsForLeg.has(tx.id) || tx.currency !== "GBP") return false;
        if (tx.type !== (named.side === "BUY" ? TransactionType.BUY : TransactionType.SELL) || day(tx.tradeDate) !== named.date) return false;
        if ((tx.instrumentId && isins.get(tx.instrumentId)) !== named.fund || !tx.amount.abs().eq(named.value)) return false;
        const base = /^(.*):(?:buy|sell)$/.exec(tx.externalId ?? "")?.[1];
        return !base || !ownCashLeg.has(base);
      });
      if (found) standsForLeg.add(found.id);
      else {
        problems.push(
          `switch "${note}" is incomplete: its ${named.side} of ${named.fund} on ${named.date} for ${named.value} is neither among the trades given ` +
            "nor in the ledger without a cash leg of its own; give that trade's confirmation, or correct the switch in the profile"
        );
      }
    }
  }

  const through = evidence.through;
  for (const trade of fresh) {
    if (through && trade.executedOn <= through) {
      problems.push(`order ${trade.orderReference} (${trade.executedOn} ${trade.side} ${trade.units.toFixed()} ${trade.name}) is not in the statement that covers its date`);
    }
    if (checked.undatedOrders.has(trade.orderReference)) {
      problems.push(`order ${trade.orderReference} (${trade.name}) is new, and the history file does not say how its fund's dates relate to execution dates`);
    }
    const uncertain = checked.uncertainDates.get(trade.orderReference);
    if (uncertain) problems.push(`order ${trade.orderReference} (${trade.name}) is new, and its execution date is uncertain: ${uncertain}; give the row's executedOn in the history file`);
  }

  const freshPrefixes = new Set(fresh.map((trade) => `${avivaOrderPrefix(trade)}:`));
  const transactions = built.transactions.filter((tx) => freshPrefixes.has((tx.externalId ?? "").replace(/[^:]+$/, "")));
  problems.push(...unstorableFields(transactions));
  const dispositions = new Map<string, string>();
  const classifiedRows = await classifyTransactions(prisma, vault, transactions);
  for (const [index, tx] of transactions.entries()) {
    const classified = classifiedRows[index];
    dispositions.set(tx.externalId as string, classified.disposition);
    if (classified.disposition !== "NEW") problems.push(`${tx.externalId}: classified ${classified.disposition}`);
  }

  const identities = new Map<string, InstrumentIdentity>();
  for (const tx of transactions) if (tx.instrument?.isin) identities.set(tx.instrument.isin, tx.instrument);
  const funds: AvivaTradesLedgerCheck["funds"] = [];
  for (const [isin, identity] of identities) {
    const lookup = await findInstrumentByIdentity(prisma, identity, { own: ownInstruments(prisma, vault) });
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

  const newMatches = matched.filter(({ trade, ledger: row }) => !row.orderReference && row.claimedBy !== trade.orderReference);
  return {
    statementsThrough: through,
    matched: matched.map(({ trade, ledger: row }) => ({
      orderReference: trade.orderReference,
      transactionId: row.id,
      dedupKey: dedupOf.get(row.id) ?? "",
      source: sourceOf.get(row.id) ?? "?",
      ...(row.orderReference ? {} : { printed: printedOfTrade(trade) })
    })),
    newMatches: newMatches.length,
    newMatchKeys: newMatches.map(({ trade, ledger: row }) => `${trade.orderReference}=${dedupOf.get(row.id) ?? ""}`).sort(),
    dateAgreement,
    loadedEarlier: recorded.filter(({ ledger: row }) => sourceOf.get(row.id) === ownKind).length,
    toLoad: fresh,
    rows: transactions,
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
  let check = await checkAvivaTradesAgainstLedger(prisma, vault, checked);
  if (check.problems.length) throw new AvivaTradesImportRefused(check.problems);
  const stored = await findAccountByKey(prisma, vault, checked.accountKey);
  if (!stored) throw new Error(`Account ${checked.accountKey} is missing`);

  let batchId: string | null = null;
  let rawPayloadId: string | null = null;
  let inserted = 0;
  const { toLoad } = check;
  if (toLoad.length || check.newMatches) {
    // The evidence: the files that supply a new trade or a match no earlier run recorded.
    const recordedNow = new Set(check.matched.map((pair) => pair.orderReference));
    const supplying = [...toLoad, ...checked.trades.filter((trade) => recordedNow.has(trade.orderReference))];
    const used = new Set(supplying.map((trade) => trade.file));
    const files = checked.files.filter((file) => used.has(file.filename));
    const content = checked.fromHistory ? files[0].text : files.map((file) => `==== ${file.filename}\n${file.text}`).join("\n");
    const provider = checked.fromHistory ? AVIVA_HISTORY_PROVIDER : AVIVA_CONTRACT_NOTE_PROVIDER;
    const span = toLoad.length ? toLoad : [...supplying].sort((a, b) => a.executedOn.localeCompare(b.executedOn));
    const filename = `${checked.fromHistory ? "aviva-transaction-history" : "aviva-contract-notes"}${toLoad.length ? "" : "-matches"}-${span[0].executedOn}-to-${span[span.length - 1].executedOn}`;
    // The commit stages exactly the rows the check built and records exactly the matches it found;
    // the recheck must build the same rows and pair the same orders with the same ledger rows. A
    // row's id is compared too: the record names the row by id, and the rollback guard finds it by
    // id, so a row rolled back and loaded again (same import identity, new id) refuses the run
    // rather than leave a record that names a row no longer there (review finding 5).
    const loadKey = (rows: CanonicalTransaction[]) => rows.map((tx) => tx.externalId).sort().join("\n");
    const pairsKey = (pairs: AvivaTradesLedgerCheck["matched"]) =>
      pairs.map((pair) => `${pair.orderReference}=${pair.dedupKey}=${pair.transactionId}`).sort().join("\n");
    const firstCheck = check;
    let nothingNew: AvivaTradesLedgerCheck | null = null;
    const committing = stageAndCommit(prisma, vault, {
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
            [MATCH_RECORD_KEY]: check.matched
          },
          transactions: check.rows
        }
      ],
      expect: "ALL_NEW",
      recheck: async (tx) => {
        const again = await checkAvivaTradesAgainstLedger(tx, vault, checked);
        if (again.problems.length) return again.problems;
        if (loadKey(again.rows) !== loadKey(firstCheck.rows)) return ["the trades the ledger lacks changed since the check"];
        if (pairsKey(again.matched) !== pairsKey(firstCheck.matched)) return ["the ledger rows that answer for the trades changed since the check"];
        if (again.newMatchKeys.join("\n") === firstCheck.newMatchKeys.join("\n")) return [];
        // Another run recorded this run's new matches meanwhile: with no trade to load either,
        // there is nothing new, and this run writes nothing.
        if (!again.rows.length && !again.newMatchKeys.length) {
          nothingNew = again;
          throw new NothingNewAtCommit();
        }
        return ["the matches no earlier run recorded changed since the check"];
      }
    });
    try {
      const [committed] = await committing;
      batchId = committed.batchId;
      rawPayloadId = committed.rawPayloadId;
      inserted = committed.inserted;
    } catch (error) {
      if (!(error instanceof LoaderCommitRefused && error.cause instanceof NothingNewAtCommit && nothingNew && !error.leftover.length)) throw error;
      check = nothingNew;
    }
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
