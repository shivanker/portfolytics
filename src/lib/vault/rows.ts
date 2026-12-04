/**
 * Conventions every vault repository (`src/lib/vault/repos/`) follows, in one place:
 *
 * - **Row ids** are generated in code before the insert (`newRowId`), because the additional
 *   authenticated data of every ciphertext names the row. A row id is never reused.
 * - **Sealing and opening** a column goes through `sealColumn` / `openColumn`, which build the
 *   additional authenticated data with `payloadAad({ table, column, rowId, userId })` from the
 *   vault context. Nothing else in the codebase builds it.
 * - **Authenticated copies.** A payload carries its own copy of every plaintext column with
 *   economic meaning. `checkCopies` compares them on every read and throws
 *   `VaultIntegrityError` on a mismatch, so a changed plaintext column cannot silently change
 *   the ledger (docs/PRIVACY_MODEL.md "Integrity"). A blind index is checked the same way:
 *   recomputed from the decrypted value and compared with the stored column.
 * - **Exact round trip.** Payloads are encoded with `definePayloadCodec`, which round-trips
 *   Decimal, Date, null versus absent, and nested data exactly. `storedNumeric` reproduces
 *   what the plaintext `numeric(36,12)` columns did to a value on insert (round half away from
 *   zero to 12 places, refuse more than 24 integer digits), so moving a value into a payload
 *   changes nothing a reader sees.
 *
 * Errors carry table, column, and field names (constants from code) and row ids, never values.
 */
import { randomBytes } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { Decimal } from "@/lib/decimal";
import type { PayloadCodec } from "@/lib/vault/codec";
import { open, payloadAad, seal, type SealOptions } from "@/lib/vault/crypto";
import type { VaultContext } from "@/lib/vault/context";

/** A Prisma client or an interactive transaction: every repository accepts either. */
export type Db = PrismaClient | Prisma.TransactionClient;

// ---------------------------------------------------------------------------------------
// Row ids
// ---------------------------------------------------------------------------------------

let lastMs = 0;
let sequence = 0;

/**
 * A new row id: a UUID version 7 (RFC 9562) whose 12-bit `rand_a` field is a counter, so ids
 * made by one process sort in the order they were made, also within one millisecond. Ledger
 * order breaks ties on id (rows written by one commit can share a creation time), as the
 * database-generated ids did before. The remaining 62 bits are random.
 */
export function newRowId(): string {
  let ms = Date.now();
  if (ms <= lastMs) {
    ms = lastMs;
    sequence += 1;
    if (sequence > 0xfff) {
      ms += 1;
      sequence = 0;
    }
  } else {
    sequence = 0;
  }
  lastMs = ms;
  const bytes = randomBytes(16);
  bytes.writeUIntBE(ms, 0, 6);
  bytes[6] = 0x70 | ((sequence >> 8) & 0x0f);
  bytes[7] = sequence & 0xff;
  bytes[8] = 0x80 | (bytes[8] & 0x3f);
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ---------------------------------------------------------------------------------------
// Sealing
// ---------------------------------------------------------------------------------------

/** The tables whose columns the vault seals. */
export type VaultTable =
  | "Account"
  | "RawPayload"
  | "ImportBatch"
  | "ImportRow"
  | "Transaction"
  | "BrokerSnapshotSet"
  | "ReconciliationRun"
  | "UserInstrumentClassification"
  | "UserListingChoice"
  | "TransferDecision"
  | "ValuationSnapshot";

export interface ColumnBinding {
  readonly table: VaultTable;
  readonly column: string;
  readonly rowId: string;
}

/** Bytes in the form Prisma's `Bytes` fields take. */
export function storedBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(bytes);
}

/** Encodes `value` with its codec and seals it to one column of one row of this user. */
export function sealColumn<T>(vault: VaultContext, codec: PayloadCodec<T>, binding: ColumnBinding, value: T, options?: SealOptions): Uint8Array<ArrayBuffer> {
  const aad = payloadAad({ table: binding.table, column: binding.column, rowId: binding.rowId, userId: vault.userId });
  return storedBytes(seal(vault.preparedKeys.payloadKey, codec.encode(value), aad, options));
}

/** Opens one column of one row of this user and decodes it. A wrong key, row, column, or user fails. */
export function openColumn<T>(vault: VaultContext, codec: PayloadCodec<T>, binding: ColumnBinding, sealed: Uint8Array): T {
  const aad = payloadAad({ table: binding.table, column: binding.column, rowId: binding.rowId, userId: vault.userId });
  return codec.decode(open(vault.preparedKeys.payloadKey, sealed, aad));
}

/**
 * Seals bytes that are already encoded (the valuation snapshot's blobs, whose own format is
 * pinned by `src/lib/valuation/snapshot.ts`) to one column of one row of this user.
 */
export function sealBytes(vault: VaultContext, binding: ColumnBinding, bytes: Uint8Array, options?: SealOptions): Uint8Array<ArrayBuffer> {
  const aad = payloadAad({ table: binding.table, column: binding.column, rowId: binding.rowId, userId: vault.userId });
  return storedBytes(seal(vault.preparedKeys.payloadKey, bytes, aad, options));
}

/** Opens bytes sealed by `sealBytes`. A wrong key, row, column, or user fails. */
export function openBytes(vault: VaultContext, binding: ColumnBinding, sealed: Uint8Array): Buffer {
  const aad = payloadAad({ table: binding.table, column: binding.column, rowId: binding.rowId, userId: vault.userId });
  return open(vault.preparedKeys.payloadKey, sealed, aad);
}

// ---------------------------------------------------------------------------------------
// Integrity
// ---------------------------------------------------------------------------------------

export type VaultIntegrityCode = "COPY_MISMATCH" | "INDEX_MISMATCH" | "OWNER_MISMATCH";

/**
 * A stored row's plaintext disagrees with its authenticated payload. The message names the
 * table and field (constants) and the row id; never a value.
 */
export class VaultIntegrityError extends Error {
  readonly code: VaultIntegrityCode;
  readonly table: VaultTable;
  readonly field: string;
  readonly rowId: string;

  constructor(code: VaultIntegrityCode, table: VaultTable, field: string, rowId: string) {
    const what = code === "INDEX_MISMATCH" ? "blind index" : code === "OWNER_MISMATCH" ? "owner" : "plaintext column";
    super(`${table}.${field} (${what}) of row ${rowId} does not match its authenticated payload`);
    this.name = "VaultIntegrityError";
    this.code = code;
    this.table = table;
    this.field = field;
    this.rowId = rowId;
  }
}

type CopyValue = string | number | boolean | Date | null;

function sameCopy(stored: CopyValue, copy: CopyValue): boolean {
  if (stored instanceof Date || copy instanceof Date) {
    return stored instanceof Date && copy instanceof Date && stored.getTime() === copy.getTime();
  }
  return stored === copy;
}

/**
 * Compares each plaintext column with the payload's copy of it and throws on the first
 * difference. `pairs` maps a field name to `[stored plaintext, authenticated copy]`.
 */
export function checkCopies(table: VaultTable, rowId: string, pairs: Record<string, readonly [CopyValue, CopyValue]>): void {
  for (const [field, [stored, copy]] of Object.entries(pairs)) {
    if (!sameCopy(stored, copy)) throw new VaultIntegrityError("COPY_MISMATCH", table, field, rowId);
  }
}

/** Throws when a stored blind index is not the one recomputed from the decrypted value. */
export function checkIndex(table: VaultTable, rowId: string, field: string, stored: string | null, recomputed: string | null): void {
  if (stored !== recomputed) throw new VaultIntegrityError("INDEX_MISMATCH", table, field, rowId);
}

// ---------------------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------------------

const NUMERIC_SCALE = 12;
const NUMERIC_INTEGER_DIGITS = 24;
const NUMERIC_LIMIT = new Decimal(10).pow(NUMERIC_INTEGER_DIGITS);

export class StoredNumericError extends Error {
  readonly status = 400;
  constructor(field: string) {
    super(`${field} exceeds the stored precision (24 integer digits)`);
    this.name = "StoredNumericError";
  }
}

/**
 * The value a `numeric(36,12)` column would have stored: rounded half away from zero to 12
 * decimal places (as Postgres rounds), never negative zero. More than 24 integer digits is
 * refused, as Postgres refused it. Use for every money, quantity, price, and rate field that
 * was such a column, so encrypting it changes nothing a reader sees.
 */
export function storedNumeric(value: Decimal.Value, field: string): Decimal {
  const rounded = new Decimal(value).toDecimalPlaces(NUMERIC_SCALE, Decimal.ROUND_HALF_UP);
  if (!rounded.isFinite() || rounded.abs().gte(NUMERIC_LIMIT)) throw new StoredNumericError(field);
  return rounded.isZero() ? new Decimal(0) : rounded;
}

export function storedNumericOrNull(value: Decimal.Value | null | undefined, field: string): Decimal | null {
  return value === null || value === undefined ? null : storedNumeric(value, field);
}
