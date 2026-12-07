/**
 * Listing choices: the only module that reads or writes `UserListingChoice`. A choice is one
 * user's decision of how one instrument is priced for them: a listing (by provider and symbol),
 * or no market price at all (valued from the user's own trade prices). It overrides the shared
 * `InstrumentMarketLink` for that user alone and never writes it (docs/PLAN.md "WP28").
 *
 * Stored layout. Plaintext: `id`, `userId`, `instrumentIndex` (the instrument blind index,
 * unique per user: one choice per instrument), `revision` (the version an editor sends back, so a
 * stale save is refused; see `firstRevision`), and the times. Sealed in `payload`: the instrument id, the choice, its
 * origin, the user's own price check when it was made, and when. On every read the instrument
 * index is recomputed from the decrypted id and compared with the stored one, so a choice moved
 * to another instrument is detected.
 *
 * A choice names its instrument by catalogue id and its listing by provider and symbol, never by
 * a ledger row or listing row id, so it survives a rollback and re-import of the rows it prices.
 * There is no foreign key to the catalogue: a choice whose instrument the user no longer holds
 * stays stored, is ignored by the valuation, and is exported.
 */
import { createHash, randomInt } from "node:crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { isTickerSymbol } from "@/lib/ledger/identifiers";
import { definePayloadCodec } from "@/lib/vault/codec";
import type { VaultContext } from "@/lib/vault/context";
import { instrumentIndex } from "@/lib/vault/indexes";
import { checkIndex, newRowId, openColumn, sealColumn, type Db } from "@/lib/vault/rows";
import { withUserWriteLock } from "@/lib/security/move-lock";
import { zIsoDateTime } from "@/lib/zod-compat";

export type ListingChoiceValue = { kind: "LISTING"; provider: "yahoo"; symbol: string } | { kind: "NO_MARKET_DATA" };
export type ListingChoiceOrigin = "CONFIRMED" | "CANDIDATE" | "LOOKUP" | "SUGGESTION";
export type ListingCheckOutcome = "PASSED" | "FAILED" | "NOT_CHECKED";
export type VaultListingChoice = {
  id: string;
  instrumentId: string;
  choice: ListingChoiceValue;
  origin: ListingChoiceOrigin | null; // null for NO_MARKET_DATA
  checkAtChoice: ListingCheckOutcome | null; // the user's own cross-check when chosen; null for NO_MARKET_DATA
  chosenAt: Date;
  revision: number;
  updatedAt: Date;
};

/** The revision is not the expected one: the choice was created, changed, or cleared meanwhile. */
export class ListingChoiceConflict extends Error {
  constructor() {
    super("The listing choice changed since it was read");
    this.name = "ListingChoiceConflict";
  }
}

export const LISTING_CHOICE_ORIGINS = ["CONFIRMED", "CANDIDATE", "LOOKUP", "SUGGESTION"] as const satisfies readonly ListingChoiceOrigin[];
export const LISTING_CHECK_OUTCOMES = ["PASSED", "FAILED", "NOT_CHECKED"] as const satisfies readonly ListingCheckOutcome[];

const choiceValue = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("LISTING"), provider: z.literal("yahoo"), symbol: z.string().refine(isTickerSymbol, { error: "Not a ticker" }) }).strict(),
  z.object({ kind: z.literal("NO_MARKET_DATA") }).strict()
]);

type ListingChoicePayload = {
  instrumentId: string;
  choice: ListingChoiceValue;
  origin: ListingChoiceOrigin | null;
  checkAtChoice: ListingCheckOutcome | null;
  chosenAt: string;
};

// A listing has an origin and the check made when it was chosen; no market price has neither.
const listingChoicePayload = z
  .object({
    instrumentId: z.string().min(1),
    choice: choiceValue,
    origin: z.enum(LISTING_CHOICE_ORIGINS).nullable(),
    checkAtChoice: z.enum(LISTING_CHECK_OUTCOMES).nullable(),
    chosenAt: zIsoDateTime()
  })
  .strict()
  .refine((value) => (value.choice.kind === "LISTING" ? value.origin !== null && value.checkAtChoice !== null : value.origin === null && value.checkAtChoice === null), {
    error: "origin and checkAtChoice are set exactly for a listing"
  }) satisfies z.ZodType<ListingChoicePayload, ListingChoicePayload>;

export const LISTING_CHOICE_PAYLOAD = definePayloadCodec<ListingChoicePayload>("vault.listingChoice", listingChoicePayload);

const SELECT = { id: true, userId: true, instrumentIndex: true, revision: true, payload: true, updatedAt: true } as const;
type StoredListingChoice = Prisma.UserListingChoiceGetPayload<{ select: typeof SELECT }>;

const column = (rowId: string) => ({ table: "UserListingChoice", column: "payload", rowId }) as const;

function decode(vault: VaultContext, row: StoredListingChoice): VaultListingChoice {
  const payload = openColumn(vault, LISTING_CHOICE_PAYLOAD, column(row.id), row.payload);
  checkIndex("UserListingChoice", row.id, "instrumentIndex", row.instrumentIndex, instrumentIndex(vault, payload.instrumentId));
  return {
    id: row.id,
    instrumentId: payload.instrumentId,
    choice: payload.choice,
    origin: payload.origin,
    checkAtChoice: payload.checkAtChoice,
    chosenAt: new Date(payload.chosenAt),
    revision: row.revision,
    updatedAt: row.updatedAt
  };
}

/** The user's choices: all of them, or those for the given instruments (looked up by blind index). Ordered by row id. */
export async function listListingChoices(db: Db, vault: VaultContext, instrumentIds?: readonly string[]): Promise<VaultListingChoice[]> {
  if (instrumentIds && instrumentIds.length === 0) return [];
  const rows = await db.userListingChoice.findMany({
    where: { userId: vault.userId, ...(instrumentIds ? { instrumentIndex: { in: [...new Set(instrumentIds)].map((id) => instrumentIndex(vault, id)) } } : {}) },
    select: SELECT,
    orderBy: [{ id: "asc" }]
  });
  return rows.map((row) => decode(vault, row));
}

/** The user's choice for one instrument, or null. */
export async function getListingChoice(db: Db, vault: VaultContext, instrumentId: string): Promise<VaultListingChoice | null> {
  const row = await db.userListingChoice.findUnique({ where: { userId_instrumentIndex: { userId: vault.userId, instrumentIndex: instrumentIndex(vault, instrumentId) } }, select: SELECT });
  return row ? decode(vault, row) : null;
}

/** The largest revision a new choice starts at: 2^30, so a choice can be saved 2^30 times more before the `Int` column (2^31 - 1) overflows. */
export const FIRST_REVISION_MAX = 2 ** 30;

/**
 * The revision a new choice starts at: a random integer from 1 to `FIRST_REVISION_MAX`, never a
 * fixed one. Clearing a choice deletes its row, so with a fixed start a choice cleared and created
 * again in another window would carry the revision the first one had, and a stale save or clear
 * read from the first would land on its replacement. A random start makes a revision read from one
 * generation of a choice match a later generation's only by a one in 2^30 (about one in a billion)
 * collision. That is acceptable because the revision is a guard between one user's own windows
 * against a lost update, not a security boundary: whoever sends it can already save or clear the
 * choice outright.
 */
export function firstRevision(): number {
  return randomInt(1, FIRST_REVISION_MAX + 1);
}

/**
 * Creates or replaces the user's choice for one instrument. `expectedRevision` null: no choice
 * may exist (one that does, or one created meanwhile, is a conflict), and the new one starts at
 * `firstRevision()`; otherwise the stored choice must have exactly that revision, and the update
 * is conditional on it (revision + 1). A conflict
 * throws `ListingChoiceConflict` and writes nothing; it never aborts the caller's transaction (no
 * statement here fails on a unique violation).
 */
export async function saveListingChoice(
  db: Db,
  vault: VaultContext,
  input: Omit<VaultListingChoice, "id" | "revision" | "updatedAt"> & { expectedRevision: number | null }
): Promise<VaultListingChoice> {
  return withUserWriteLock(db, vault.userId, async (tx) => {
    const index = instrumentIndex(vault, input.instrumentId);
    const payload: ListingChoicePayload = {
      instrumentId: input.instrumentId,
      choice: input.choice.kind === "LISTING" ? { kind: "LISTING", provider: input.choice.provider, symbol: input.choice.symbol } : { kind: "NO_MARKET_DATA" },
      origin: input.origin,
      checkAtChoice: input.checkAtChoice,
      chosenAt: input.chosenAt.toISOString()
    };
    const key = { userId_instrumentIndex: { userId: vault.userId, instrumentIndex: index } };

    if (input.expectedRevision === null) {
      const id = newRowId();
      const sealed = sealColumn(vault, LISTING_CHOICE_PAYLOAD, column(id), payload);
      const created = await tx.userListingChoice.createMany({ data: [{ id, userId: vault.userId, instrumentIndex: index, revision: firstRevision(), payload: sealed }], skipDuplicates: true });
      if (created.count !== 1) throw new ListingChoiceConflict();
      const row = await tx.userListingChoice.findUnique({ where: { id }, select: SELECT });
      if (!row) throw new ListingChoiceConflict();
      return decode(vault, row);
    }

    const existing = await tx.userListingChoice.findUnique({ where: key, select: SELECT });
    if (!existing || existing.revision !== input.expectedRevision) throw new ListingChoiceConflict();
    // Opening the stored row first refuses to replace a row that is not what its index says.
    decode(vault, existing);
    const sealed = sealColumn(vault, LISTING_CHOICE_PAYLOAD, column(existing.id), payload);
    const updated = await tx.userListingChoice.updateMany({
      where: { id: existing.id, userId: vault.userId, instrumentIndex: index, revision: input.expectedRevision },
      data: { payload: sealed, revision: { increment: 1 } }
    });
    if (updated.count !== 1) throw new ListingChoiceConflict();
    const row = await tx.userListingChoice.findUnique({ where: { id: existing.id }, select: SELECT });
    if (!row) throw new ListingChoiceConflict();
    return decode(vault, row);
  });
}

/**
 * Deletes the user's choice for one instrument when its revision is `expectedRevision`; a conflict
 * when it is missing or changed. A choice created again afterwards starts at a new random revision
 * (`firstRevision`), so a revision read before the delete does not match it.
 */
export async function deleteListingChoice(db: Db, vault: VaultContext, instrumentId: string, expectedRevision: number): Promise<void> {
  return withUserWriteLock(db, vault.userId, async (tx) => {
    const deleted = await tx.userListingChoice.deleteMany({ where: { userId: vault.userId, instrumentIndex: instrumentIndex(vault, instrumentId), revision: expectedRevision } });
    if (deleted.count !== 1) throw new ListingChoiceConflict();
  });
}

/** The fingerprint digest of a set of choices: `${count}:${md5 of "id:revision" sorted by id}`. */
export function listingChoiceDigest(rows: ReadonlyArray<{ id: string; revision: number }>): string {
  const sorted = [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return `${sorted.length}:${createHash("md5").update(sorted.map((row) => `${row.id}:${row.revision}`).join(",")).digest("hex")}`;
}

/** For the valuation fingerprint: `listingChoiceDigest` of the user's choices (ids and revisions only, metadata). */
export async function listingChoiceAggregates(db: Db, owner: { userId: string }): Promise<string> {
  const rows = await db.userListingChoice.findMany({ where: { userId: owner.userId }, select: { id: true, revision: true } });
  return listingChoiceDigest(rows);
}

