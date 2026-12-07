/**
 * Broker evidence: the only module that reads or writes `BrokerSnapshotSet`. A snapshot set is
 * one broker report for one account at one time: its positions and its cash balances. It is
 * reconciliation evidence only, never ledger truth (docs/ARCHITECTURE.md "Core Principle").
 *
 * Stored layout. Plaintext: `id`, `userId`, `accountId`, `rawPayloadId` (the raw payload the
 * report was parsed from; nulled if that payload is deleted), `source`, `asOf`,
 * `positionsComplete`, `cashComplete`, and `createdAt`. Sealed in `payload`: every position
 * (instrument id, quantity, market value, currency) and every cash balance (currency, balance),
 * in the order given, plus authenticated copies of `accountId`, `source`, `asOf`, and both
 * completeness flags. The positions and cash balances used to be two child tables; folding
 * them into the payload hides which instruments and how many a report held.
 *
 * The UTC offset the evidence stated its as-of time in (a manual set's typed offset, a
 * statement's zone at its as-of time) is sealed on its own, in `statedOffset` (`{ offsetMinutes }`),
 * not in `payload`: the payload's decoder is strict, so a release that predates the offset reads
 * and exports every set unchanged, and it never selects the column. Null for sets stored before
 * the offset was kept; reconciliation then reads the set in UTC (`src/lib/ledger/evidence-cutoff.ts`).
 *
 * Completeness is recorded per domain: a complete domain with no rows is an explicit empty
 * report ("the broker says there are no positions"), distinct from an incomplete domain
 * ("this report says nothing about positions"). The copies are checked on every read, so a
 * changed flag, date, or account cannot silently change what reconciliation compares.
 *
 * Quantities, market values, and balances are stored as the former `numeric(36,12)` columns
 * stored them (`storedNumeric`) and come back as the project's `Decimal`.
 */
import { Prisma, TransactionSource } from "@prisma/client";
import { z } from "zod";
import type { Decimal } from "@/lib/decimal";
import { definePayloadCodec, zFiniteDecimal } from "@/lib/vault/codec";
import { zInteger } from "@/lib/zod-compat";
import { withUserWriteLock } from "@/lib/security/move-lock";
import type { VaultContext } from "@/lib/vault/context";
import { checkCopies, newRowId, openColumn, sealColumn, storedNumeric, storedNumericOrNull, type Db } from "@/lib/vault/rows";

const positionPayload = z
  .object({
    instrumentId: z.string(),
    quantity: zFiniteDecimal,
    marketValue: zFiniteDecimal.nullable(),
    currency: z.string().nullable()
  })
  .strict();

const cashPayload = z.object({ currency: z.string(), balance: zFiniteDecimal }).strict();

const snapshotSetPayload = z
  .object({
    accountId: z.string(),
    source: z.nativeEnum(TransactionSource),
    asOf: z.date(),
    positionsComplete: z.boolean(),
    cashComplete: z.boolean(),
    positions: z.array(positionPayload),
    cashBalances: z.array(cashPayload)
  })
  .strict();
type SnapshotSetPayload = z.infer<typeof snapshotSetPayload>;

export const SNAPSHOT_SET_PAYLOAD = definePayloadCodec<SnapshotSetPayload>("vault.brokerSnapshotSet", snapshotSetPayload);

/** The offset a set stated its as-of time in, in whole minutes east of UTC (at most a day either way). */
const statedOffsetPayload = z.object({ offsetMinutes: zInteger().min(-1_440).max(1_440) }).strict();
export type StatedOffset = z.infer<typeof statedOffsetPayload>;

export const STATED_OFFSET_PAYLOAD = definePayloadCodec<StatedOffset>("vault.brokerSnapshotSet.statedOffset", statedOffsetPayload);

export type VaultPosition = { instrumentId: string; quantity: Decimal; marketValue: Decimal | null; currency: string | null };
export type VaultCashBalance = { currency: string; balance: Decimal };

export type VaultSnapshotSet = {
  id: string;
  userId: string;
  accountId: string;
  rawPayloadId: string | null;
  source: TransactionSource;
  asOf: Date;
  positionsComplete: boolean;
  cashComplete: boolean;
  createdAt: Date;
  positions: VaultPosition[];
  cashBalances: VaultCashBalance[];
  /** Present only when the set was stored with the offset its as-of time was stated in. */
  statedOffset?: StatedOffset;
};

/** A snapshot set to store. Values are stored as `numeric(36,12)` stored them. */
export type NewSnapshotSet = {
  accountId: string;
  rawPayloadId: string | null;
  source: TransactionSource;
  asOf: Date;
  positionsComplete: boolean;
  cashComplete: boolean;
  positions: Array<{ instrumentId: string; quantity: Decimal.Value; marketValue?: Decimal.Value | null; currency?: string | null }>;
  cashBalances: Array<{ currency: string; balance: Decimal.Value }>;
  /** The UTC offset, in minutes, the as-of time was stated in, when known. */
  statedOffsetMinutes?: number | null;
};

const SELECT = {
  id: true,
  userId: true,
  accountId: true,
  rawPayloadId: true,
  source: true,
  asOf: true,
  positionsComplete: true,
  cashComplete: true,
  payload: true,
  statedOffset: true,
  createdAt: true
} as const;
type StoredSnapshotSet = Prisma.BrokerSnapshotSetGetPayload<{ select: typeof SELECT }>;

const column = (rowId: string) => ({ table: "BrokerSnapshotSet", column: "payload", rowId }) as const;
const offsetColumn = (rowId: string) => ({ table: "BrokerSnapshotSet", column: "statedOffset", rowId }) as const;

function decode(vault: VaultContext, row: StoredSnapshotSet): VaultSnapshotSet {
  const payload = openColumn(vault, SNAPSHOT_SET_PAYLOAD, column(row.id), row.payload);
  checkCopies("BrokerSnapshotSet", row.id, {
    accountId: [row.accountId, payload.accountId],
    source: [row.source, payload.source],
    asOf: [row.asOf, payload.asOf],
    positionsComplete: [row.positionsComplete, payload.positionsComplete],
    cashComplete: [row.cashComplete, payload.cashComplete]
  });
  return {
    id: row.id,
    userId: row.userId,
    accountId: row.accountId,
    rawPayloadId: row.rawPayloadId,
    source: row.source,
    asOf: row.asOf,
    positionsComplete: row.positionsComplete,
    cashComplete: row.cashComplete,
    createdAt: row.createdAt,
    positions: payload.positions,
    cashBalances: payload.cashBalances,
    ...(row.statedOffset ? { statedOffset: openColumn(vault, STATED_OFFSET_PAYLOAD, offsetColumn(row.id), row.statedOffset) } : {})
  };
}

/**
 * Stores one snapshot set, sealed, in one insert (so it is stored completely or not at all).
 * Validation of what a report may contain (a complete domain, no rows in an incomplete one,
 * the raw payload it consumes) is the caller's (`src/lib/ledger/snapshots.ts`). `options.id`
 * and `options.createdAt` exist for tests that need fixed ties; production callers omit them.
 */
export async function insertSnapshotSet(db: Db, vault: VaultContext, input: NewSnapshotSet, options: { id?: string; createdAt?: Date } = {}): Promise<VaultSnapshotSet> {
  const id = options.id ?? newRowId();
  const payload: SnapshotSetPayload = {
    accountId: input.accountId,
    source: input.source,
    asOf: input.asOf,
    positionsComplete: input.positionsComplete,
    cashComplete: input.cashComplete,
    positions: input.positions.map((position) => ({
      instrumentId: position.instrumentId,
      quantity: storedNumeric(position.quantity, "Position quantity"),
      marketValue: storedNumericOrNull(position.marketValue, "Position market value"),
      currency: position.currency ?? null
    })),
    cashBalances: input.cashBalances.map((cash) => ({ currency: cash.currency, balance: storedNumeric(cash.balance, "Cash balance") }))
  };
  const row = await withUserWriteLock(db, vault.userId, (tx) => tx.brokerSnapshotSet.create({
    data: {
      id,
      userId: vault.userId,
      accountId: input.accountId,
      rawPayloadId: input.rawPayloadId,
      source: input.source,
      asOf: input.asOf,
      positionsComplete: input.positionsComplete,
      cashComplete: input.cashComplete,
      payload: sealColumn(vault, SNAPSHOT_SET_PAYLOAD, column(id), payload),
      ...(input.statedOffsetMinutes === undefined || input.statedOffsetMinutes === null
        ? {}
        : { statedOffset: sealColumn(vault, STATED_OFFSET_PAYLOAD, offsetColumn(id), { offsetMinutes: input.statedOffsetMinutes }) }),
      ...(options.createdAt ? { createdAt: options.createdAt } : {})
    },
    select: SELECT
  }));
  return decode(vault, row);
}

export type SnapshotSetFilter = {
  /** Only these accounts (unknown and foreign ids match nothing). */
  accountIds?: readonly string[];
  /** Only sets parsed from this raw payload. */
  rawPayloadId?: string;
  /** Only sets whose given domain is complete; "any" means positions or cash. */
  complete?: "positions" | "cash" | "any";
};

/**
 * The user's snapshot sets, decrypted, oldest first (creation time, then id). Every row read is
 * opened and its copies checked, so selection never rests on an unchecked plaintext column.
 */
export async function listSnapshotSets(db: Db, vault: VaultContext, filter: SnapshotSetFilter = {}): Promise<VaultSnapshotSet[]> {
  if (filter.accountIds && filter.accountIds.length === 0) return [];
  const complete =
    filter.complete === "positions"
      ? { positionsComplete: true }
      : filter.complete === "cash"
        ? { cashComplete: true }
        : filter.complete === "any"
          ? { OR: [{ positionsComplete: true }, { cashComplete: true }] }
          : {};
  const rows = await db.brokerSnapshotSet.findMany({
    where: {
      userId: vault.userId,
      ...(filter.accountIds ? { accountId: { in: [...new Set(filter.accountIds)] } } : {}),
      ...(filter.rawPayloadId ? { rawPayloadId: filter.rawPayloadId } : {}),
      ...complete
    },
    select: SELECT,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }]
  });
  return rows.map((row) => decode(vault, row));
}

/**
 * One page of the user's snapshot sets in `listSnapshotSets` order (creation time, then id),
 * after the set `cursor` names, for a reader that must not hold every set at once (the streamed
 * export).
 */
export async function pageSnapshotSets(db: Db, vault: VaultContext, cursor: { createdAt: Date; id: string } | null, take: number): Promise<VaultSnapshotSet[]> {
  if (!Number.isInteger(take) || take < 1) throw new RangeError("A snapshot-set page needs a positive whole size");
  const rows = await db.brokerSnapshotSet.findMany({
    where: {
      userId: vault.userId,
      ...(cursor ? { OR: [{ createdAt: { gt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { gt: cursor.id } }] } : {})
    },
    select: SELECT,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take
  });
  return rows.map((row) => decode(vault, row));
}

/**
 * Deletes the user's snapshot sets parsed from one raw payload (an uploaded statement whose
 * import batch is being rolled back) and returns their ids. Run inside the rollback's
 * transaction.
 */
export async function deleteSnapshotSetsOfPayload(db: Db, vault: VaultContext, rawPayloadId: string): Promise<string[]> {
  return withUserWriteLock(db, vault.userId, async (tx) => {
    const rows = await tx.brokerSnapshotSet.findMany({ where: { userId: vault.userId, rawPayloadId }, select: { id: true } });
    if (rows.length === 0) return [];
    await tx.brokerSnapshotSet.deleteMany({ where: { userId: vault.userId, id: { in: rows.map((row) => row.id) } } });
    return rows.map((row) => row.id);
  });
}

/** One of the user's snapshot sets, or null when the id is unknown or another user's. */
export async function getSnapshotSet(db: Db, vault: VaultContext, id: string): Promise<VaultSnapshotSet | null> {
  const row = await db.brokerSnapshotSet.findFirst({ where: { id, userId: vault.userId }, select: SELECT });
  return row ? decode(vault, row) : null;
}

/** Newest first: as-of time, then creation time, then id (the last tie-break). */
function newer(a: VaultSnapshotSet, b: VaultSnapshotSet): boolean {
  if (a.asOf.getTime() !== b.asOf.getTime()) return a.asOf.getTime() > b.asOf.getTime();
  if (a.createdAt.getTime() !== b.createdAt.getTime()) return a.createdAt.getTime() > b.createdAt.getTime();
  return a.id > b.id;
}

/**
 * Per account, the newest set whose `domain` is complete (as-of time, then creation time, then
 * id), chosen on the authenticated as-of time. Positions and cash are chosen independently:
 * the newest complete position report and the newest complete cash report may be different
 * sets.
 */
export async function latestCompleteSets(db: Db, vault: VaultContext, domain: "positions" | "cash", accountIds?: readonly string[]): Promise<Map<string, VaultSnapshotSet>> {
  const latest = new Map<string, VaultSnapshotSet>();
  for (const set of await listSnapshotSets(db, vault, { complete: domain, accountIds })) {
    const current = latest.get(set.accountId);
    if (!current || newer(set, current)) latest.set(set.accountId, set);
  }
  return latest;
}

/** The catalogue ids of instruments in any of the user's broker positions (of the given ids, when given). */
export async function evidenceInstrumentIds(db: Db, vault: VaultContext, among?: readonly string[]): Promise<Set<string>> {
  if (among && among.length === 0) return new Set();
  const wanted = among ? new Set(among) : null;
  const found = new Set<string>();
  for (const set of await listSnapshotSets(db, vault)) {
    for (const position of set.positions) if (!wanted || wanted.has(position.instrumentId)) found.add(position.instrumentId);
  }
  return found;
}

/** Count and newest `createdAt` of the user's snapshot sets, for the valuation fingerprint (metadata only). */
export async function snapshotSetAggregates(db: Db, owner: { userId: string }): Promise<string> {
  const rows = await db.$queryRaw<Array<{ value: string }>>(Prisma.sql`
    SELECT count(*)::text || ':' || coalesce(extract(epoch FROM max("createdAt"))::text, '') AS value
    FROM "BrokerSnapshotSet" WHERE "userId" = ${owner.userId}`);
  return rows[0].value;
}
