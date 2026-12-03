/**
 * The blind indexes (docs/PRIVACY_MODEL.md "Blind indexes"), each derived in exactly one
 * place. A blind index is HMAC-SHA256 under the user's index key, so it is stable for one user
 * and unrelated across users: two users importing the same file get different import
 * identities, and nobody can look up who holds an instrument.
 *
 * | Index           | Value hashed                                                            |
 * |-----------------|-------------------------------------------------------------------------|
 * | instrument      | the catalogue instrument id                                             |
 * | import-identity | today's dedupe key (`computeDedupKey` in `src/lib/ledger/dedup.ts`)     |
 * | account-identity| the ledger account key `<institution slug>:<durable key>`               |
 * | content-identity| the SHA-256 hex digest of the uploaded content                          |
 * | valuation-fingerprint | the SHA-256 hex of a valuation's inputs (`src/lib/valuation/fingerprint.ts`) |
 * | debug-window    | `<user id>|<end of the window, ISO 8601>`                               |
 * | transfer-end    | a ledger row's name `[account id, dedupe key]` (JSON), a link's end      |
 * | transfer-pair   | a pair's two names `[[out account, out key], [in account, in key]]` (JSON) |
 *
 * The debug-window tag is not used for lookups either: it is a keyed tag stored with the
 * user's debug window, so the window opens logging only when the user's own key made it (a
 * database writer cannot set one; docs/PRIVACY_MODEL.md "Debug mode").
 *
 * The valuation fingerprint is not used for lookups: it is stored keyed so that the stored
 * fingerprint is not a stable, unkeyed digest of the user's metadata.
 *
 * The transfer indexes make the database enforce the user's transfer decisions
 * (`src/lib/vault/repos/transfer-decisions.ts`): a row is an end of at most one link (unique
 * per user), and a pair is dismissed at most once. They are in their own domains, so a link's
 * end cannot be matched with the transaction's import identity, nor a dismissal with a link.
 *
 * The import identity hashes the dedupe key itself, so it is derived from exactly the facts
 * the dedupe key is: the same file imported twice by one user still collides on the unique
 * index, and nothing about the facts is stored in plaintext.
 */
import { blindIndex, type IndexKey } from "@/lib/vault/crypto";
import type { VaultContext } from "@/lib/vault/context";

export function instrumentIndex(vault: VaultContext, instrumentId: string): string {
  return blindIndex(vault.preparedKeys.indexKey, "instrument", instrumentId);
}

export function instrumentIndexOrNull(vault: VaultContext, instrumentId: string | null | undefined): string | null {
  return instrumentId ? instrumentIndex(vault, instrumentId) : null;
}

export function importIdentityIndex(vault: VaultContext, dedupKey: string): string {
  return blindIndex(vault.preparedKeys.indexKey, "import-identity", dedupKey);
}

export function accountIdentityIndex(vault: VaultContext, ledgerAccountKey: string): string {
  return blindIndex(vault.preparedKeys.indexKey, "account-identity", ledgerAccountKey);
}

export function contentIdentityIndex(vault: VaultContext, sha256Hex: string): string {
  return blindIndex(vault.preparedKeys.indexKey, "content-identity", sha256Hex);
}

export function fingerprintIndex(vault: VaultContext, sha256Hex: string): string {
  return blindIndex(vault.preparedKeys.indexKey, "valuation-fingerprint", sha256Hex);
}

/** A transaction's name as a transfer decision holds it: its account and its dedupe key. */
export type TransferRowName = { readonly accountId: string; readonly dedupKey: string };

export function transferEndIndex(vault: VaultContext, row: TransferRowName): string {
  return blindIndex(vault.preparedKeys.indexKey, "transfer-end", JSON.stringify([row.accountId, row.dedupKey]));
}

export function transferPairIndex(vault: VaultContext, out: TransferRowName, arrived: TransferRowName): string {
  return blindIndex(vault.preparedKeys.indexKey, "transfer-pair", JSON.stringify([[out.accountId, out.dedupKey], [arrived.accountId, arrived.dedupKey]]));
}

/**
 * The keyed tag of a debug window ending at `until`. Takes the raw index key because sign-in
 * checks it before the context exists.
 */
export function debugWindowTag(indexKey: IndexKey, userId: string, until: Date): string {
  return blindIndex(indexKey, "debug-window", `${userId}|${until.toISOString()}`);
}
