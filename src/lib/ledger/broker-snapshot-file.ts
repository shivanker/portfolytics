/**
 * A broker's positions and cash read off its site into a JSON file
 * (docs/importers/broker-snapshot-file.md), for an account with no statement that states them.
 * `scripts/record-broker-snapshot.ts` drives these:
 *
 * - `readBrokerSnapshotFile` checks the file offline (no database): the manual snapshot
 *   document's own size limit and schema (`parseManualSnapshot`), so the file is exactly what
 *   the app's manual evidence path accepts.
 * - `compareBrokerSnapshotFile` resolves each position to the user's instrument and sets the
 *   broker's figures beside the ledger's for the account as of the file's `asOf`: holdings and
 *   cash from the account's rows up to the end of that day, in the zone of the offset `asOf` is
 *   written with (`evidenceCutoff`: a manual set is dated evidence), so a trade on a later day is
 *   not a difference. The day, not the instant: a row from a source that gives only a date sits
 *   at the start of its date, and the broker's page already shows it. A date after today's (a
 *   file stamped within the parser's five minutes past a midnight still to come) is compared with
 *   the present ledger, as reconciliation compares the stored set. Reads only.
 * - `recordBrokerSnapshotFile` refuses while that comparison has a problem, then hands the
 *   file's exact text to `ingestManualSnapshot`, the path the app's form and route use: the
 *   text is stored as a raw payload first, then one complete set per domain the file gives is
 *   stored as broker evidence. Evidence never changes the ledger.
 */
import { TransactionSource, type PrismaClient } from "@prisma/client";
import { D, Decimal } from "@/lib/decimal";
import { evidenceCutoff } from "@/lib/ledger/evidence-cutoff";
import { computeLedgerHoldings, loadLedgerInputs } from "@/lib/ledger/holdings";
import { ingestManualSnapshot, parseManualSnapshot, resolveSnapshotInstruments, type ManualSnapshotDocument } from "@/lib/ledger/manual-snapshots";
import type { VaultContext } from "@/lib/vault/context";
import { findAccountByKey } from "@/lib/vault/repos/accounts";

export type BrokerSnapshotSummary = {
  asOf: Date;
  /** Positions by how they name their instrument; null when the file has no position list. */
  positions: Record<string, number> | null;
  /** Cash balances; null when the file has no cash list. */
  cashBalances: number | null;
  notes: number;
};

export type BrokerSnapshotComparison = {
  account: { id: string; name: string };
  asOf: Date;
  rows: Array<{ kind: "position" | "cash"; label: string; ledger: Decimal; broker: Decimal; differs: boolean }>;
  problems: string[];
};

/** Reads and checks a snapshot file without a database; throws (status 400) on the first problem. */
export function readBrokerSnapshotFile(content: string, now = new Date()): { document: ManualSnapshotDocument; summary: BrokerSnapshotSummary } {
  const document = parseManualSnapshot(content, now);
  const positions = document.positions
    ? document.positions.reduce<Record<string, number>>((counts, position) => {
        counts[position.ref.kind] = (counts[position.ref.kind] ?? 0) + 1;
        return counts;
      }, {})
    : null;
  const notes = (document.note === undefined ? 0 : 1) + (document.positions ?? []).filter((position) => position.note !== undefined).length;
  return { document, summary: { asOf: document.asOf, positions, cashBalances: document.cashBalances?.length ?? null, notes } };
}

/** The broker's figures beside the ledger's as of the file's `asOf`, for one account (`<institution slug>:<durable key>`). */
export async function compareBrokerSnapshotFile(
  prisma: PrismaClient,
  vault: VaultContext,
  input: { accountKey: string; content: string; now?: Date }
): Promise<BrokerSnapshotComparison> {
  const now = input.now ?? new Date();
  const { document } = readBrokerSnapshotFile(input.content, now);
  const account = await findAccountByKey(prisma, vault, input.accountKey);
  if (!account) throw new Error(`No account ${input.accountKey} for this user`);

  const problems: string[] = [];
  const positions = document.positions ?? [];
  const resolved = await resolveSnapshotInstruments(
    prisma,
    vault,
    positions.map((position) => position.ref)
  );
  const reported = new Map<string, Decimal>();
  resolved.forEach((result, index) => {
    const { ref } = positions[index];
    const label = `${ref.kind} ${ref.value}`;
    if (!result.ok) {
      problems.push(
        result.reason === "ambiguous"
          ? `${label}: names more than one of your instruments; name it by its ISIN or FIGI`
          : `${label}: not an instrument you have traded or recorded evidence for (the evidence path takes only those)`
      );
      return;
    }
    if (reported.has(result.instrumentId)) problems.push(`${label}: the same instrument as an earlier position`);
    reported.set(result.instrumentId, D(positions[index].quantity));
  });

  // The ledger as the broker saw it: the rows up to the end of the file's day, in the zone of the
  // offset its time is written with, judged at the actual time, exactly as reconciliation judges
  // the stored set. The parser allows a time five minutes ahead; a file stamped just past
  // midnight before midnight has come names a date that is not yet today, so it has no usable
  // date and is compared with the present ledger, as the stored reconciliation does.
  const cutoff = evidenceCutoff(
    { source: TransactionSource.MANUAL, asOf: document.asOf, statedOffset: document.asOfOffsetMinutes === null ? null : { offsetMinutes: document.asOfOffsetMinutes } },
    now
  );
  const end = cutoff?.end ?? Number.POSITIVE_INFINITY;
  const { transactions, inputs } = await loadLedgerInputs(prisma, vault);
  const ledger = computeLedgerHoldings(inputs.filter((_, index) => transactions[index].tradeDate.getTime() <= end));
  const rows: BrokerSnapshotComparison["rows"] = [];
  const zero = new Decimal(0);
  if (document.positions) {
    const held = new Map(ledger.holdings.filter((holding) => holding.accountId === account.id).map((holding) => [holding.instrumentId, holding.quantity]));
    const ids = [...new Set([...held.keys(), ...reported.keys()])];
    const names = new Map((await prisma.instrument.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map((row) => [row.id, row.name]));
    for (const id of ids) {
      const ours = held.get(id) ?? zero;
      const theirs = reported.get(id) ?? zero;
      if (ours.isZero() && theirs.isZero()) continue;
      rows.push({ kind: "position", label: names.get(id) ?? id, ledger: ours, broker: theirs, differs: !ours.eq(theirs) });
    }
  }
  if (document.cashBalances) {
    const cash = new Map(ledger.cash.filter((line) => line.accountId === account.id).map((line) => [line.currency, line.balance]));
    const brokerCash = new Map(document.cashBalances.map((line) => [line.currency, D(line.balance)]));
    for (const currency of [...new Set([...cash.keys(), ...brokerCash.keys()])].sort()) {
      const ours = cash.get(currency) ?? zero;
      const theirs = brokerCash.get(currency) ?? zero;
      if (ours.isZero() && theirs.isZero()) continue;
      rows.push({ kind: "cash", label: `Cash ${currency}`, ledger: ours, broker: theirs, differs: !ours.eq(theirs) });
    }
  }
  return { account: { id: account.id, name: account.name }, asOf: document.asOf, rows, problems };
}

/** Records the file as broker evidence for the account through the manual evidence path. */
export async function recordBrokerSnapshotFile(prisma: PrismaClient, vault: VaultContext, input: { accountKey: string; content: string }) {
  const comparison = await compareBrokerSnapshotFile(prisma, vault, input);
  if (comparison.problems.length) throw new Error(`Refusing to record a snapshot with ${comparison.problems.length} problems`);
  const recorded = await ingestManualSnapshot({ prisma, vault, accountId: comparison.account.id, content: input.content });
  return { comparison, recorded };
}
