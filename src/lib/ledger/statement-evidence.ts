/**
 * Evidence from uploaded statements: the ending positions and cash a statement states, staged in
 * its import batch at preview and stored at commit (docs/ARCHITECTURE.md "Evidence From A
 * Statement"). Like ledger rows, evidence is idempotent and never overwritten:
 *
 * - NEW: the account has no set at that as-of time; commit stores one.
 * - DUPLICATE: a set at that time holds exactly the same positions and cash (as stored); nothing
 *   is added, and the outcome names the set it matched.
 * - CONFLICT: a set at that time differs; nothing is added, and the outcome says so. The stored
 *   evidence is never replaced.
 *
 * Rollback removes the sets the batch stored and the stored reconciliation runs that used them,
 * and is refused while another committed upload's evidence matched one of them as a duplicate.
 */
import { ImportBatchStatus, TransactionSource, type Prisma } from "@prisma/client";
import { D, Decimal } from "@/lib/decimal";
import type { StagedEvidence, StatementSummary, EvidenceOutcome } from "@/lib/import/statement-summary";
import { readStatementSummary } from "@/lib/import/statement-summary";
import { getFormat } from "@/lib/import/formats";
import { isTimeZone, zoneOffsetMs } from "@/lib/import/ibkr-statement";
import { ledgerAccountKey, resolveAccount } from "@/lib/ledger/accounts";
import { findInstrumentByIdentity, resolveInstrument, type InstrumentLookupOptions, type OwnInstruments } from "@/lib/ledger/instruments";
import { ownInstruments } from "@/lib/ledger/own-instruments";
import { storeStatementEvidence } from "@/lib/ledger/snapshots";
import type { CanonicalAccount, InstrumentIdentity } from "@/lib/ledger/types";
import type { VaultContext } from "@/lib/vault/context";
import { findAccountByKey } from "@/lib/vault/repos/accounts";
import { deleteSnapshotSetsOfPayload, listSnapshotSets, type VaultSnapshotSet } from "@/lib/vault/repos/broker-evidence";
import { listImportBatches, type VaultImportBatch } from "@/lib/vault/repos/import-batches";
import { deleteRunsUsingSets } from "@/lib/vault/repos/reconciliation-runs";
import { storedNumeric, type Db } from "@/lib/vault/rows";

type Position = { instrumentId: string; quantity: Decimal; marketValue: Decimal | null; currency: string | null };
type Candidate = { positionsComplete: boolean; cashComplete: boolean; positions: Position[]; cash: Array<{ currency: string; balance: Decimal }> };

const stored = (value: Decimal.Value, field: string) => storedNumeric(value, field);

/** Positions of one instrument are added together (two listings of one instrument in a report are one holding). */
function mergePositions(positions: Position[]): Position[] {
  const merged = new Map<string, Position>();
  for (const position of positions) {
    const current = merged.get(position.instrumentId);
    if (!current) {
      merged.set(position.instrumentId, { ...position });
      continue;
    }
    current.quantity = current.quantity.plus(position.quantity);
    current.marketValue =
      current.marketValue !== null && position.marketValue !== null && current.currency === position.currency ? current.marketValue.plus(position.marketValue) : null;
    if (current.currency !== position.currency) current.currency = null;
  }
  return [...merged.values()];
}

function sameContent(candidate: Candidate, set: VaultSnapshotSet): boolean {
  if (candidate.positionsComplete !== set.positionsComplete || candidate.cashComplete !== set.cashComplete) return false;
  const key = (p: { instrumentId: string; quantity: Decimal; marketValue: Decimal | null; currency: string | null }) =>
    `${p.instrumentId}|${stored(p.quantity, "quantity").toString()}|${p.marketValue === null ? "" : stored(p.marketValue, "market value").toString()}|${p.currency ?? ""}`;
  const cashKey = (c: { currency: string; balance: Decimal }) => `${c.currency}|${stored(c.balance, "balance").toString()}`;
  const a = candidate.positions.map(key).sort();
  const b = set.positions.map(key).sort();
  const c = candidate.cash.map(cashKey).sort();
  const d = set.cashBalances.map(cashKey).sort();
  return a.length === b.length && a.every((v, i) => v === b[i]) && c.length === d.length && c.every((v, i) => v === d[i]);
}

/**
 * Instrument ids for the staged positions: looked up only (preview) or created in the catalogue
 * when new (commit). Null when an instrument is not in the catalogue yet (preview only).
 */
async function positionsOf(db: Db, ev: StagedEvidence, mode: "lookup" | "resolve", own: OwnInstruments, commit?: EvidenceCommit): Promise<Position[] | null> {
  const out: Position[] = [];
  for (const position of ev.positions ?? []) {
    const identity = position.instrument as InstrumentIdentity;
    let instrumentId: string | null = null;
    if (mode === "resolve") {
      const options: InstrumentLookupOptions = { own, tentativeTickers: commit?.tentativeTickers };
      instrumentId = (await resolveInstrument(db as Prisma.TransactionClient, identity, options))?.id ?? null;
      if (instrumentId && commit) {
        // The same position named again later in the commit must be the same instrument: a row
        // or position in between may have added a line that fits it better.
        const key = `position:${JSON.stringify(identity)}`;
        const earlier = commit.resolved.get(key);
        if (earlier && earlier.instrumentId !== instrumentId) {
          throw Object.assign(new Error(`The statement's positions name ${identity.symbol ?? identity.isin ?? "an instrument"} twice, and the two fit different lines of the same security.`), { status: 409 });
        }
        commit.resolved.set(key, { identity, options, instrumentId, row: false });
      }
    } else {
      const lookup = await findInstrumentByIdentity(db, identity, { own });
      instrumentId = lookup.status === "RESOLVED" ? lookup.instrumentId : null;
    }
    if (!instrumentId) return null;
    out.push({
      instrumentId,
      quantity: D(position.quantity),
      marketValue: position.marketValue === null ? null : D(position.marketValue),
      currency: position.currency ? position.currency.toUpperCase() : null
    });
  }
  return mergePositions(out);
}

/** What a commit shares with its batches' evidence (`CommitGroup` in ingestion.ts): the holdings before it, and where resolutions are remembered for its last check. */
export type EvidenceCommit = {
  own: OwnInstruments;
  tentativeTickers: Map<string, string>;
  resolved: Map<string, { identity: InstrumentIdentity; options: InstrumentLookupOptions; instrumentId: string; row: boolean }>;
};

function candidateOf(ev: StagedEvidence, positions: Position[]): Candidate {
  return {
    positionsComplete: ev.positions !== null,
    cashComplete: ev.cash !== null,
    positions,
    cash: (ev.cash ?? []).map((line) => ({ currency: line.currency.toUpperCase(), balance: D(line.balance) }))
  };
}

async function setsAt(db: Db, vault: VaultContext, accountId: string, asOf: Date): Promise<VaultSnapshotSet[]> {
  return (await listSnapshotSets(db, vault, { accountIds: [accountId] })).filter((set) => set.source === TransactionSource.CSV && set.asOf.getTime() === asOf.getTime());
}

/**
 * The UTC offset, in minutes, of the zone a statement's times were read in, at its evidence's
 * as-of time: the zone the upload chose, else the format's default. Null for a format without a
 * zone. Kept beside the set so the date its ledger is shown through is the statement's own day.
 */
function statementOffsetMinutes(summary: StatementSummary, asOf: Date): number | null {
  const zone = summary.options.timeZone ?? getFormat(summary.format)?.defaultTimeZone ?? null;
  if (!zone || !isTimeZone(zone)) return null;
  return Math.round(zoneOffsetMs(asOf.getTime(), zone) / 60_000);
}

const CONFLICT_REASON = "Evidence for this account at this time is already stored and differs; it is not replaced.";

/** Preview: what committing this evidence would do now. */
export async function classifyStagedEvidence(db: Db, vault: VaultContext, ev: StagedEvidence): Promise<EvidenceOutcome> {
  const account = await findAccountByKey(db, vault, ev.accountKey);
  if (!account) return { disposition: "NEW" };
  const existing = await setsAt(db, vault, account.id, new Date(ev.asOf));
  if (existing.length === 0) return { disposition: "NEW" };
  const positions = await positionsOf(db, ev, "lookup", ownInstruments(db, vault));
  if (positions) {
    const match = existing.find((set) => sameContent(candidateOf(ev, positions), set));
    if (match) return { disposition: "DUPLICATE", setId: match.id };
  }
  return { disposition: "CONFLICT", reason: CONFLICT_REASON };
}

/**
 * Commit: reclassifies each staged set against the evidence stored now, stores the new ones
 * with the batch's raw payload, and returns the summary with each outcome recorded. Runs inside
 * the commit's serializable transaction, after the batch's rows.
 */
export async function commitStagedEvidence(tx: Prisma.TransactionClient, vault: VaultContext, batch: VaultImportBatch, summary: StatementSummary, commit: EvidenceCommit): Promise<StatementSummary> {
  const evidence: StagedEvidence[] = [];
  // As the batch's rows were resolved: by what the ledger held before this commit.
  const own = commit.own;
  for (const ev of summary.evidence) {
    const account = await resolveAccount(tx, vault, ev.account as CanonicalAccount);
    if (ledgerAccountKey(ev.account) !== ev.accountKey) throw new Error("Staged evidence names a different account than its key");
    const positions = (await positionsOf(tx, ev, "resolve", own, commit))!;
    const candidate = candidateOf(ev, positions);
    const asOf = new Date(ev.asOf);
    const existing = await setsAt(tx, vault, account.id, asOf);
    const match = existing.find((set) => sameContent(candidate, set));
    let result: EvidenceOutcome;
    if (match) result = { disposition: "DUPLICATE", setId: match.id };
    else if (existing.length) result = { disposition: "CONFLICT", reason: CONFLICT_REASON };
    else {
      const set = await storeStatementEvidence(tx, vault, {
        importBatchId: batch.id,
        rawPayloadId: batch.rawPayloadId,
        source: batch.source,
        accountId: account.id,
        asOf,
        statedOffsetMinutes: statementOffsetMinutes(summary, asOf),
        positionsComplete: candidate.positionsComplete,
        cashComplete: candidate.cashComplete,
        positions: candidate.positions.map((p) => ({ instrumentId: p.instrumentId, quantity: p.quantity.toFixed(), marketValue: p.marketValue?.toFixed() ?? null, currency: p.currency })),
        cashBalances: candidate.cash.map((c) => ({ currency: c.currency, balance: c.balance.toFixed() }))
      });
      result = { disposition: "STORED", setId: set.id };
    }
    evidence.push({ ...ev, result });
  }
  return { ...summary, evidence };
}

/**
 * Rollback: removes the evidence the batch stored and the stored reconciliation runs that used
 * it. Refused (409) while another committed upload's evidence matched one of these sets as a
 * duplicate, as a ledger rollback is refused while another batch confirms its rows. Runs inside
 * the rollback's transaction.
 */
export async function rollbackStatementEvidence(tx: Prisma.TransactionClient, vault: VaultContext, batch: VaultImportBatch): Promise<{ sets: number; runs: number }> {
  const ours = new Set((await listSnapshotSets(tx, vault, { rawPayloadId: batch.rawPayloadId })).map((set) => set.id));
  if (ours.size === 0) return { sets: 0, runs: 0 };
  for (const other of await listImportBatches(tx, vault)) {
    if (other.id === batch.id || other.status !== ImportBatchStatus.COMMITTED) continue;
    const summary = readStatementSummary(other.statement);
    if (summary?.evidence.some((ev) => ev.result?.disposition === "DUPLICATE" && ev.result.setId && ours.has(ev.result.setId))) {
      throw Object.assign(new Error("This batch cannot be rolled back while another committed upload confirms its evidence"), { status: 409 });
    }
  }
  const removed = await deleteSnapshotSetsOfPayload(tx, vault, batch.rawPayloadId);
  const runs = await deleteRunsUsingSets(tx, vault, removed);
  return { sets: removed.length, runs };
}
