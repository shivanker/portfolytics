/**
 * The key ceremony (docs/PRIVACY_MODEL.md "Keys"): every operation that creates, unwraps, or
 * re-wraps a user's data key. Pure functions over the key columns of `User`; the database
 * writes, throttling, and cookies live in `accounts.ts` and the auth routes.
 *
 * All cryptography comes from `src/lib/vault/crypto.ts`. Nothing here logs, and no return
 * value that leaves this module as a column holds anything but salts, public parameters, a
 * verifier hash, a public key, or wrapped keys. The data key itself is returned only to the
 * caller that is about to place it in the session cookie (or, for scripts, in a context).
 *
 * New password keys always use `SCRYPT_DEFAULTS` (imported, so tests can lower it).
 */
import {
  SCRYPT_DEFAULTS,
  VaultCryptoError,
  authVerifierMatches,
  deriveVaultKeys,
  derivePasswordKeys,
  generateDataKey,
  generateRecoveryCode,
  generateSalt,
  generateUserKeyPair,
  kdfParamsBelowDefaults,
  parseKdfParams,
  parseRecoveryCode,
  publicKeyOf,
  recoveryKey,
  unwrapKey,
  wrapKey,
  type DataKey,
  type KdfParams,
  type RecoveryCode,
  type VaultKeys
} from "@/lib/vault/crypto";

/** Lengths in UTF-16 code units, as the browser's `maxLength` counts them. */
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 1024;

/** Why a new password is refused, or null when it is acceptable. */
export function newPasswordProblem(password: string): string | null {
  if (typeof password !== "string" || password.length < PASSWORD_MIN_LENGTH) {
    return `Use at least ${PASSWORD_MIN_LENGTH} characters.`;
  }
  if (password.length > PASSWORD_MAX_LENGTH) return `Use at most ${PASSWORD_MAX_LENGTH} characters.`;
  if (password.trim().length === 0) return "The password cannot be only spaces.";
  return null;
}

/** The password columns of `User`, written together. */
export interface PasswordColumns {
  kdfSalt: Uint8Array<ArrayBuffer>;
  kdfParams: { kdf: "scrypt"; N: number; r: number; p: number };
  authVerifierHash: Uint8Array<ArrayBuffer>;
  passwordWrappedDataKey: Uint8Array<ArrayBuffer>;
}

/** The recovery columns of `User`, written together. */
export interface RecoveryColumns {
  recoverySalt: Uint8Array<ArrayBuffer>;
  recoveryWrappedDataKey: Uint8Array<ArrayBuffer>;
}

/** Every key column a new `User` row needs. */
export interface AccountKeyColumns extends PasswordColumns, RecoveryColumns {
  publicKey: Uint8Array<ArrayBuffer>;
  wrappedPrivateKey: Uint8Array<ArrayBuffer>;
}

/** The stored columns the unlock functions read. */
export interface StoredPasswordKeys {
  id: string;
  kdfSalt: Uint8Array;
  kdfParams: unknown;
  authVerifierHash: Uint8Array;
  passwordWrappedDataKey: Uint8Array;
}

export interface StoredRecoveryKeys {
  id: string;
  recoverySalt: Uint8Array;
  recoveryWrappedDataKey: Uint8Array;
}

export interface StoredKeyCheck {
  id: string;
  wrappedPrivateKey: Uint8Array;
}

export interface StoredPublicKeyCheck extends StoredKeyCheck {
  publicKey: Uint8Array;
}

/** Prisma 6 `Bytes` columns are `Uint8Array<ArrayBuffer>`; copy so no shared buffer leaks in. */
function bytes(value: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(value.byteLength));
  out.set(value);
  return out;
}

function storedParams(params: KdfParams): PasswordColumns["kdfParams"] {
  return { kdf: "scrypt", N: params.N, r: params.r, p: params.p };
}

/**
 * New password columns for an existing data key: a fresh salt, scrypt at the current
 * default cost, the verifier hash, and the data key wrapped under the new wrapping key.
 * Used at sign-up, password change, recovery, and the sign-in re-wrap.
 */
export async function passwordColumns(userId: string, password: string, dataKey: DataKey): Promise<PasswordColumns> {
  const salt = generateSalt();
  const derived = await derivePasswordKeys(password, salt, SCRYPT_DEFAULTS);
  try {
    return {
      kdfSalt: bytes(salt),
      kdfParams: storedParams(derived.params),
      authVerifierHash: bytes(derived.authVerifierHash),
      passwordWrappedDataKey: bytes(wrapKey(derived.wrappingKey, dataKey, { purpose: "data-key:password", userId }))
    };
  } finally {
    derived.wrappingKey.fill(0);
  }
}

/** A new recovery code and the data key wrapped under it. The code is shown once. */
export function recoveryColumns(userId: string, dataKey: DataKey): { columns: RecoveryColumns; recoveryCode: RecoveryCode } {
  const recoveryCode = generateRecoveryCode();
  const salt = generateSalt();
  const key = recoveryKey(recoveryCode, salt);
  try {
    return {
      columns: {
        recoverySalt: bytes(salt),
        recoveryWrappedDataKey: bytes(wrapKey(key, dataKey, { purpose: "data-key:recovery", userId }))
      },
      recoveryCode
    };
  } finally {
    key.fill(0);
  }
}

/**
 * Sign-up: a new data key, password columns, a recovery code, and the user's X25519 key pair
 * (private half wrapped under a data-key subkey). `userId` must be the id the row will be
 * inserted with, because every wrapped key is bound to it.
 */
export async function createAccountKeys(
  userId: string,
  password: string
): Promise<{ columns: AccountKeyColumns; recoveryCode: RecoveryCode; dataKey: DataKey }> {
  const dataKey = generateDataKey();
  const password_ = await passwordColumns(userId, password, dataKey);
  const recovery = recoveryColumns(userId, dataKey);
  const pair = generateUserKeyPair();
  const { privateKeyWrappingKey } = deriveVaultKeys(dataKey);
  const wrappedPrivateKey = wrapKey(privateKeyWrappingKey, pair.privateKey, { purpose: "user-private-key", userId });
  pair.privateKey.fill(0);
  return {
    columns: { ...password_, ...recovery.columns, publicKey: bytes(pair.publicKey), wrappedPrivateKey: bytes(wrappedPrivateKey) },
    recoveryCode: recovery.recoveryCode,
    dataKey
  };
}

export type PasswordUnlock =
  | { ok: true; dataKey: DataKey; params: KdfParams; needsRewrap: boolean }
  | { ok: false };

/**
 * Sign-in: derives the password keys with the user's stored salt and parameters, compares the
 * verifier hash in constant time, and unwraps the data key. A wrong password returns
 * `{ ok: false }`. A verifier that matches but a data key that does not unwrap means the row
 * is damaged, and throws.
 */
export async function unlockWithPassword(user: StoredPasswordKeys, password: string): Promise<PasswordUnlock> {
  const params = parseKdfParams(user.kdfParams);
  const derived = await derivePasswordKeys(password, user.kdfSalt, params);
  try {
    if (!authVerifierMatches(user.authVerifierHash, derived.authVerifierHash)) return { ok: false };
    const dataKey = unwrapKey(derived.wrappingKey, user.passwordWrappedDataKey, { purpose: "data-key:password", userId: user.id });
    return { ok: true, dataKey, params, needsRewrap: kdfParamsBelowDefaults(params) };
  } finally {
    derived.wrappingKey.fill(0);
  }
}

/** A fixed, valid salt for the unknown-email path; its value does not matter. */
const DUMMY_SALT = Buffer.alloc(16, 0x5a);
const DUMMY_VERIFIER = Buffer.alloc(32);

/**
 * The unknown-email path of sign-in: the same scrypt derivation at the default cost and the
 * same constant-time comparison as a wrong password, so the response time does not say
 * whether the account exists. Always returns `{ ok: false }`.
 */
export async function unlockUnknownAccount(password: string): Promise<{ ok: false }> {
  const derived = await derivePasswordKeys(password, DUMMY_SALT, SCRYPT_DEFAULTS);
  authVerifierMatches(DUMMY_VERIFIER, derived.authVerifierHash);
  derived.wrappingKey.fill(0);
  return { ok: false };
}

/**
 * Recovery: unwraps the data key with the recovery code. Returns null for a malformed or wrong
 * code. Cheap (HKDF and one AES-GCM open), so it needs no throttling: the code has 160 bits.
 */
export function unlockWithRecoveryCode(user: StoredRecoveryKeys, code: string): DataKey | null {
  try {
    parseRecoveryCode(code);
  } catch {
    return null;
  }
  const key = recoveryKey(code, user.recoverySalt);
  try {
    return unwrapKey(key, user.recoveryWrappedDataKey, { purpose: "data-key:recovery", userId: user.id });
  } catch (error) {
    if (error instanceof VaultCryptoError && error.code === "DECRYPT_FAILED") return null;
    throw error;
  } finally {
    key.fill(0);
  }
}

const DUMMY_RECOVERY_SALT = Buffer.alloc(16, 0xa5);
const DUMMY_WRAPPED = Buffer.concat([Buffer.from([0x02]), Buffer.alloc(60)]);

/** The unknown-email path of recovery: the same HKDF and AES-GCM work as a wrong code. */
export function unlockUnknownAccountRecovery(code: string): null {
  unlockWithRecoveryCode({ id: "unknown", recoverySalt: DUMMY_RECOVERY_SALT, recoveryWrappedDataKey: DUMMY_WRAPPED }, code);
  return null;
}

/**
 * Whether the stored public key is the one the user's own private key gives (review finding 10:
 * a database writer who swapped the public key would read anything later sealed to it). Checked
 * at sign-in and recovery, where the data key has just been proved; false also when the private
 * key does not unwrap.
 */
export function publicKeyMatches(user: StoredPublicKeyCheck, dataKey: DataKey): boolean {
  const keys = deriveVaultKeys(dataKey);
  let privateKey;
  try {
    privateKey = unwrapKey(keys.privateKeyWrappingKey, user.wrappedPrivateKey, { purpose: "user-private-key", userId: user.id });
  } catch (error) {
    if (error instanceof VaultCryptoError) return false;
    throw error;
  }
  try {
    const derived = publicKeyOf(privateKey);
    return derived.byteLength === user.publicKey.byteLength && derived.equals(Buffer.from(user.publicKey));
  } finally {
    privateKey.fill(0);
  }
}

/**
 * Proves that `dataKey` belongs to this user by unwrapping their private key with a subkey of
 * it (AES-GCM, bound to the user id). Returns the subkeys on success, null otherwise.
 *
 * Every request runs this on the data key from the session cookie, so a cookie forged with
 * AUTH_SECRET alone (without the user's real data key) does not authenticate.
 */
export function verifyDataKey(user: StoredKeyCheck, dataKey: DataKey): VaultKeys | null {
  const keys = deriveVaultKeys(dataKey);
  try {
    const privateKey = unwrapKey(keys.privateKeyWrappingKey, user.wrappedPrivateKey, { purpose: "user-private-key", userId: user.id });
    privateKey.fill(0);
    return keys;
  } catch (error) {
    if (error instanceof VaultCryptoError) return null;
    throw error;
  }
}
