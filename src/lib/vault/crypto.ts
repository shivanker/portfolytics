/**
 * Vault cryptography: every key and ciphertext format behind the promise in
 * `docs/PRIVACY_MODEL.md`. Pure functions over `Buffer`, built only from Node's `crypto`
 * (scrypt, HKDF-SHA256, AES-256-GCM, HMAC-SHA256, X25519) and `zlib` (raw deflate).
 *
 * Nothing in this file talks to the database, the session, or the logger; sign-in and the
 * vault repositories wire it in.
 *
 * ## Misuse resistance
 *
 * - Keys are `Buffer`s carrying a compile-time brand (`DataKey`, `PayloadKey`, `IndexKey`,
 *   ...). Each function accepts only the brand it needs, so passing an index key to `seal`, or
 *   the recovery key where the password wrapping key belongs, does not type-check. Brands are
 *   produced only by the functions here, plus `asDataKey` for a data key read back from the
 *   session cookie.
 * - `seal`/`open` take a `PayloadAad`, an opaque object that only `payloadAad()` can build,
 *   from `{ table, column, rowId, userId }`. There is no way to call them without binding
 *   the ciphertext to its row and user.
 * - Every failure throws `VaultCryptoError` with a fixed message and a code from a closed
 *   set. No error message, and no function's return value, contains key bytes, plaintext, or
 *   any other input bytes rendered as text. Keys are never returned as strings.
 *
 * ## Formats (choices the plan left open; changing any of them breaks stored data)
 *
 * Envelope (payloads, wrapped keys, sealed boxes), all AES-256-GCM:
 *
 *     header (1 byte) || [sealed box only: ephemeral X25519 public key, 32 bytes]
 *       || nonce (12 random bytes) || ciphertext || tag (16 bytes)
 *
 *   The header's low 7 bits name the format: 0x01 payload v1, 0x02 wrapped key v1,
 *   0x03 sealed box v1. Bit 0x80 marks a deflated payload (payload format only). The header
 *   is part of the GCM additional data, so flipping the compression bit or the format fails
 *   authentication instead of changing how the plaintext is read.
 *
 * GCM additional data = header || [ephemeral public key] || context, where context is a
 * list of length-prefixed fields (4-byte big-endian byte length, then UTF-8 bytes), so no
 * two different field lists encode to the same bytes:
 *
 *   payload:     "portfolytics/payload/v1", table, column, rowId, userId
 *   wrapped key: "portfolytics/key-wrap/v1", purpose, userId  (purposes: data-key:password,
 *                data-key:recovery, user-private-key, data-key:session)
 *   sealed box:  "portfolytics/sealed-box/v1", purpose, userId
 *
 * HKDF-SHA256 labels (the `info` input), each producing 32 bytes:
 *
 *   payload key:              salt empty, "portfolytics/v1/payload-key"
 *   index key:                salt empty, "portfolytics/v1/blind-index-key"
 *   private-key wrapping key: salt empty, "portfolytics/v1/private-key-wrapping-key"
 *   recovery key:             salt = per-user recovery salt, "portfolytics/v1/recovery-key"
 *   sealed-box key:           salt = ephemeral public key || recipient public key,
 *                             "portfolytics/v1/sealed-box-key"
 *   session-cookie key:       ikm = UTF-8 AUTH_SECRET, salt empty,
 *                             "portfolytics/v1/server-secret/session-cookie"
 *   known-device cookie key:  ikm = UTF-8 AUTH_SECRET, salt empty,
 *                             "portfolytics/v1/server-secret/known-device-cookie"
 *
 *   The data key is 32 uniformly random bytes, so HKDF needs no salt for it (RFC 5869
 *   section 3.1). The server-secret keys encrypt cookies only (`src/lib/security/`); no
 *   stored data depends on them, so rotating AUTH_SECRET signs everyone out and loses
 *   nothing.
 *
 * Password keys: scrypt(NFC-normalised UTF-8 password, salt, 64 bytes). Bytes 0..31 are the
 * auth verifier, of which only SHA-256 is ever exposed or stored; bytes 32..63 are the
 * wrapping key. Default N=2^17, r=8, p=1 (128 MiB). Salts are 16 random bytes.
 *
 * Blind index: HMAC-SHA256(index key, length-prefixed ["portfolytics/blind-index/v1",
 * domain, type tag, value]), truncated to the first 16 bytes, base64url without padding
 * (22 characters). The type tag ("s" for a UTF-8 string, "b" for raw bytes) keeps a string
 * and the same bytes given as a buffer from colliding.
 *
 * Recovery code: 160 random bits written in Crockford base32 (alphabet
 * 0123456789ABCDEFGHJKMNPQRSTVWXYZ, no I, L, O, or U), 32 symbols in 8 groups of 4 joined by
 * "-". Parsing ignores case, spaces, hyphens, and underscores, and reads O as 0 and I or L as
 * 1, as Crockford specifies. There is no check symbol: a mistyped code fails the same way a
 * wrong code does.
 *
 * Sealed box (X25519): a fresh ephemeral key pair per message; the shared secret goes
 * through HKDF (labels above) to a single-use AES-256-GCM key. An all-zero shared secret
 * (low-order public key) is rejected. Public and private keys are the raw 32-byte X25519
 * encodings (RFC 7748).
 *
 * Compression: raw deflate (RFC 1951, `zlib.deflateRawSync`) before encryption; `open`
 * inflates with a hard output limit (default 64 MiB) so a payload cannot expand without
 * bound. Compression before encryption leaks only the compressed length, and nobody but the
 * owner contributes plaintext to a user's payload, so length side channels of the CRIME kind
 * do not apply.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  createSecretKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual,
  type KeyObject
} from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";

// ---------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------

export type VaultCryptoErrorCode =
  | "INVALID_KEY"
  | "INVALID_INPUT"
  | "INVALID_KDF_PARAMS"
  | "INVALID_RECOVERY_CODE"
  | "MALFORMED_ENVELOPE"
  | "UNSUPPORTED_FORMAT"
  | "DECRYPT_FAILED"
  | "INFLATE_LIMIT_EXCEEDED"
  | "KEY_AGREEMENT_FAILED";

const ERROR_MESSAGES: Record<VaultCryptoErrorCode, string> = {
  INVALID_KEY: "Key has the wrong type or length",
  INVALID_INPUT: "Invalid input to a vault crypto function",
  INVALID_KDF_PARAMS: "Key-derivation parameters are invalid or out of range",
  INVALID_RECOVERY_CODE: "Recovery code is not well formed",
  MALFORMED_ENVELOPE: "Ciphertext is too short or malformed",
  UNSUPPORTED_FORMAT: "Ciphertext has an unexpected or unsupported format byte",
  DECRYPT_FAILED: "Decryption failed: wrong key, wrong binding, or tampered ciphertext",
  INFLATE_LIMIT_EXCEEDED: "Decrypted payload inflates beyond the allowed size",
  KEY_AGREEMENT_FAILED: "X25519 key agreement failed"
};

/**
 * The only error this module throws. The message is fixed per code and never contains input
 * bytes; `cause` is deliberately not set, because underlying errors may describe inputs.
 */
export class VaultCryptoError extends Error {
  readonly code: VaultCryptoErrorCode;

  constructor(code: VaultCryptoErrorCode) {
    super(ERROR_MESSAGES[code]);
    this.name = "VaultCryptoError";
    this.code = code;
  }
}

function fail(code: VaultCryptoErrorCode): never {
  throw new VaultCryptoError(code);
}

// ---------------------------------------------------------------------------------------
// Branded key types
// ---------------------------------------------------------------------------------------

declare const keyBrand: unique symbol;

/** A key as a `Buffer`, tagged at compile time with what it is for. */
export type Key<Kind extends string> = Buffer & { readonly [keyBrand]: Kind };

/** Root of every per-user key: 32 random bytes made at sign-up. */
export type DataKey = Key<"DataKey">;
/** Second half of the scrypt output; wraps the data key. Never stored. */
export type PasswordWrappingKey = Key<"PasswordWrappingKey">;
/** HKDF of the recovery code; wraps the data key. Never stored. */
export type RecoveryKey = Key<"RecoveryKey">;
/** AES-256-GCM key for row payloads. */
export type PayloadKey = Key<"PayloadKey">;
/** HMAC-SHA256 key for blind indexes. */
export type IndexKey = Key<"IndexKey">;
/** Wraps the user's X25519 private key. */
export type PrivateKeyWrappingKey = Key<"PrivateKeyWrappingKey">;
/** Raw 32-byte X25519 private key. */
export type UserPrivateKey = Key<"UserPrivateKey">;
/** A key derived from a server secret (AUTH_SECRET) for one cookie purpose. */
export type ServerSecretKey = Key<"ServerSecretKey">;
/** 32 random bytes made per session, held only in the session cookie; wraps the data key in the session row. */
export type SessionKey = Key<"SessionKey">;

const KEY_BYTES = 32;
const SALT_BYTES = 16;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const X25519_KEY_BYTES = 32;

function isBytes(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array;
}

function toBuffer(value: Uint8Array): Buffer {
  return Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

function requireKey(value: unknown, length = KEY_BYTES): Buffer {
  if (!isBytes(value) || value.byteLength !== length) fail("INVALID_KEY");
  return toBuffer(value);
}

function requireBytes(value: unknown): Buffer {
  if (!isBytes(value)) fail("INVALID_INPUT");
  return toBuffer(value);
}

function brand<K extends string>(bytes: Buffer): Key<K> {
  return bytes as Key<K>;
}

/**
 * Accepts a data key that left this module (for example, inside the session cookie) and
 * comes back as plain bytes. Copies the bytes so the caller's buffer can be reused.
 */
export function asDataKey(bytes: Uint8Array): DataKey {
  return brand<"DataKey">(Buffer.from(requireKey(bytes)));
}

/** Accepts a session key read back from the session cookie (copied, like `asDataKey`). */
export function asSessionKey(bytes: Uint8Array): SessionKey {
  return brand<"SessionKey">(Buffer.from(requireKey(bytes)));
}

/** A new session key: 32 random bytes, placed in the session cookie only. */
export function generateSessionKey(): SessionKey {
  return brand<"SessionKey">(randomBytes(KEY_BYTES));
}

// ---------------------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------------------

/** Length-prefixed concatenation: each field is a 4-byte big-endian length, then bytes. */
function encodeFields(fields: ReadonlyArray<string | Uint8Array>): Buffer {
  const parts: Buffer[] = [];
  for (const field of fields) {
    const bytes = typeof field === "string" ? Buffer.from(field, "utf8") : toBuffer(field);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.byteLength, 0);
    parts.push(length, bytes);
  }
  return Buffer.concat(parts);
}

function hkdf32(ikm: Buffer, salt: Buffer, info: string): Buffer {
  return Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from(info, "utf8"), KEY_BYTES));
}

const FORMAT_PAYLOAD = 0x01;
const FORMAT_WRAPPED_KEY = 0x02;
const FORMAT_SEALED_BOX = 0x03;
const FLAG_COMPRESSED = 0x80;

function gcmEncrypt(key: Buffer | KeyObject, associatedData: Buffer, plaintext: Buffer): { nonce: Buffer; body: Buffer } {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(associatedData);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { nonce, body: Buffer.concat([ciphertext, cipher.getAuthTag()]) };
}

/** `body` is ciphertext || tag. Any failure (wrong key, AAD, tampering) is DECRYPT_FAILED. */
function gcmDecrypt(key: Buffer | KeyObject, associatedData: Buffer, nonce: Buffer, body: Buffer): Buffer {
  if (body.byteLength < TAG_BYTES) fail("MALFORMED_ENVELOPE");
  const ciphertext = body.subarray(0, body.byteLength - TAG_BYTES);
  const tag = body.subarray(body.byteLength - TAG_BYTES);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(associatedData);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    return fail("DECRYPT_FAILED");
  }
}

// ---------------------------------------------------------------------------------------
// Password keys (scrypt)
// ---------------------------------------------------------------------------------------

/** scrypt cost parameters, stored per user so they can be raised later. */
export interface KdfParams {
  readonly kdf: "scrypt";
  readonly N: number;
  readonly r: number;
  readonly p: number;
}

/** Production default: N=2^17, r=8, p=1 (128 MiB of memory per derivation). */
export const SCRYPT_DEFAULTS: KdfParams = Object.freeze({ kdf: "scrypt", N: 2 ** 17, r: 8, p: 1 });

/** Upper bounds on stored parameters, so a bad row cannot make sign-in exhaust memory or CPU. */
const SCRYPT_MAX_N = 2 ** 20;
const SCRYPT_MAX_R = 32;
const SCRYPT_MAX_P = 16;
const SCRYPT_MAX_MEMORY_BYTES = 256 * 1024 * 1024;
const PASSWORD_MAX_BYTES = 4096;
const MASTER_KEY_BYTES = 64;

/**
 * Validates key-derivation parameters (for example, read back from the user row) and returns
 * a frozen copy. Throws INVALID_KDF_PARAMS when they are malformed or above the safety caps.
 */
export function parseKdfParams(params: unknown): KdfParams {
  if (typeof params !== "object" || params === null) fail("INVALID_KDF_PARAMS");
  const { kdf, N, r, p } = params as Record<string, unknown>;
  const isPositiveInteger = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
  if (kdf !== "scrypt" || !isPositiveInteger(N) || !isPositiveInteger(r) || !isPositiveInteger(p)) {
    fail("INVALID_KDF_PARAMS");
  }
  const isPowerOfTwo = N > 1 && (N & (N - 1)) === 0;
  if (!isPowerOfTwo || N > SCRYPT_MAX_N || r > SCRYPT_MAX_R || p > SCRYPT_MAX_P) fail("INVALID_KDF_PARAMS");
  if (128 * N * r > SCRYPT_MAX_MEMORY_BYTES) fail("INVALID_KDF_PARAMS");
  return Object.freeze({ kdf: "scrypt", N, r, p });
}

/** True when stored parameters are weaker than the current default; re-wrap at next sign-in. */
export function kdfParamsBelowDefaults(params: KdfParams): boolean {
  return params.N < SCRYPT_DEFAULTS.N || params.r < SCRYPT_DEFAULTS.r || params.p < SCRYPT_DEFAULTS.p;
}

/** Memory scrypt needs (OpenSSL: 128*r*(N+2) for V plus 128*r*p for B), with headroom. */
function scryptMaxmem(params: KdfParams): number {
  return 128 * params.r * (params.N + params.p + 2) + 1024 * 1024;
}

function scryptMasterKey(password: Buffer, salt: Buffer, params: KdfParams): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(
      password,
      salt,
      MASTER_KEY_BYTES,
      { N: params.N, r: params.r, p: params.p, maxmem: scryptMaxmem(params) },
      (error, derived) => {
        if (error) reject(new VaultCryptoError("INVALID_KDF_PARAMS"));
        else resolve(derived);
      }
    );
  });
}

/** 16 random bytes, for the per-user KDF salt and the recovery salt. */
export function generateSalt(): Buffer {
  return randomBytes(SALT_BYTES);
}

export interface PasswordKeys {
  /** The parameters actually used; store them with the user. */
  readonly params: KdfParams;
  /** SHA-256 of the auth verifier (scrypt bytes 0..31). This is what `User` stores. */
  readonly authVerifierHash: Buffer;
  /** scrypt bytes 32..63. Unwraps the data key. Never stored. */
  readonly wrappingKey: PasswordWrappingKey;
}

/**
 * Derives the auth verifier hash and the wrapping key from a password. The raw verifier never
 * leaves this function. Asynchronous because scrypt at the default cost takes a few hundred
 * milliseconds and must not block the event loop.
 *
 * `params` defaults to `SCRYPT_DEFAULTS`; pass the user's stored parameters at sign-in.
 */
export async function derivePasswordKeys(
  password: string,
  salt: Uint8Array,
  params: KdfParams = SCRYPT_DEFAULTS
): Promise<PasswordKeys> {
  if (typeof password !== "string" || password.length === 0) fail("INVALID_INPUT");
  const passwordBytes = Buffer.from(password.normalize("NFC"), "utf8");
  if (passwordBytes.byteLength > PASSWORD_MAX_BYTES) fail("INVALID_INPUT");
  const saltBytes = requireBytes(salt);
  if (saltBytes.byteLength < SALT_BYTES) fail("INVALID_INPUT");
  const validParams = parseKdfParams(params);

  const master = await scryptMasterKey(passwordBytes, saltBytes, validParams);
  const authVerifierHash = createHash("sha256").update(master.subarray(0, KEY_BYTES)).digest();
  const wrappingKey = brand<"PasswordWrappingKey">(Buffer.from(master.subarray(KEY_BYTES, MASTER_KEY_BYTES)));
  master.fill(0);
  return { params: validParams, authVerifierHash, wrappingKey };
}

/**
 * Constant-time comparison of a stored auth verifier hash with a freshly derived one.
 * Returns false when either is not a 32-byte hash.
 */
export function authVerifierMatches(stored: Uint8Array, candidate: Uint8Array): boolean {
  const a = requireBytes(stored);
  const b = requireBytes(candidate);
  // Lengths are public (always 32 for a well-formed hash); only the content is compared in
  // constant time.
  if (a.byteLength !== 32 || b.byteLength !== 32) return false;
  return timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------------------
// Data key and key wrapping
// ---------------------------------------------------------------------------------------

/** 32 random bytes, made once at sign-up. */
export function generateDataKey(): DataKey {
  return brand<"DataKey">(randomBytes(KEY_BYTES));
}

/**
 * What a wrapped key is for, and which key may wrap it. The purpose and the user id are
 * authenticated, so a data key wrapped for one user or purpose cannot be unwrapped as
 * another.
 */
export interface WrapPurposes {
  "data-key:password": { wrappingKey: PasswordWrappingKey; key: DataKey };
  "data-key:recovery": { wrappingKey: RecoveryKey; key: DataKey };
  "user-private-key": { wrappingKey: PrivateKeyWrappingKey; key: UserPrivateKey };
  /** The data key in a session row, under that session's random key (the cookie holds it). */
  "data-key:session": { wrappingKey: SessionKey; key: DataKey };
}
export type WrapPurpose = keyof WrapPurposes;

export interface WrapBinding<P extends WrapPurpose> {
  readonly purpose: P;
  readonly userId: string;
}

const WRAP_PURPOSES: ReadonlySet<string> = new Set<WrapPurpose>([
  "data-key:password",
  "data-key:recovery",
  "user-private-key",
  "data-key:session"
]);

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function requireId(value: unknown): string {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) fail("INVALID_INPUT");
  return value;
}

function wrapContext(binding: WrapBinding<WrapPurpose>): Buffer {
  if (typeof binding !== "object" || binding === null || !WRAP_PURPOSES.has(binding.purpose)) fail("INVALID_INPUT");
  return encodeFields(["portfolytics/key-wrap/v1", binding.purpose, requireId(binding.userId)]);
}

/** AES-256-GCM-wraps a 32-byte key. Output: header || nonce || ciphertext || tag (61 bytes). */
export function wrapKey<P extends WrapPurpose>(
  wrappingKey: WrapPurposes[P]["wrappingKey"],
  key: WrapPurposes[P]["key"],
  binding: WrapBinding<P>
): Buffer {
  const kek = requireKey(wrappingKey);
  const plaintext = requireKey(key);
  const header = Buffer.from([FORMAT_WRAPPED_KEY]);
  const { nonce, body } = gcmEncrypt(kek, Buffer.concat([header, wrapContext(binding)]), plaintext);
  return Buffer.concat([header, nonce, body]);
}

/** Reverses `wrapKey`. Throws DECRYPT_FAILED for a wrong key, purpose, user, or tampering. */
export function unwrapKey<P extends WrapPurpose>(
  wrappingKey: WrapPurposes[P]["wrappingKey"],
  wrapped: Uint8Array,
  binding: WrapBinding<P>
): WrapPurposes[P]["key"] {
  const kek = requireKey(wrappingKey);
  const envelope = requireBytes(wrapped);
  const context = wrapContext(binding);
  if (envelope.byteLength !== 1 + NONCE_BYTES + KEY_BYTES + TAG_BYTES) fail("MALFORMED_ENVELOPE");
  if (envelope[0] !== FORMAT_WRAPPED_KEY) fail("UNSUPPORTED_FORMAT");
  const header = envelope.subarray(0, 1);
  const nonce = envelope.subarray(1, 1 + NONCE_BYTES);
  const key = gcmDecrypt(kek, Buffer.concat([header, context]), nonce, envelope.subarray(1 + NONCE_BYTES));
  return key as WrapPurposes[P]["key"];
}

// ---------------------------------------------------------------------------------------
// Recovery code
// ---------------------------------------------------------------------------------------

const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const RECOVERY_CODE_BYTES = 20; // 160 bits = 32 base32 symbols
const RECOVERY_CODE_SYMBOLS = 32;
const RECOVERY_GROUP_SIZE = 4;

declare const recoveryCodeBrand: unique symbol;
/** A recovery code formatted for display, such as `ABCD-EFGH-...` (8 groups of 4). */
export type RecoveryCode = string & { readonly [recoveryCodeBrand]: true };

function base32Encode(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += CROCKFORD_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/**
 * A new recovery code: 160 random bits, grouped Crockford base32. Shown to the user once and
 * never stored; only the data key wrapped under `recoveryKey(code, salt)` is kept.
 */
export function generateRecoveryCode(): RecoveryCode {
  const symbols = base32Encode(randomBytes(RECOVERY_CODE_BYTES));
  const groups: string[] = [];
  for (let i = 0; i < symbols.length; i += RECOVERY_GROUP_SIZE) groups.push(symbols.slice(i, i + RECOVERY_GROUP_SIZE));
  return groups.join("-") as RecoveryCode;
}

/**
 * Parses a typed recovery code to its 20 bytes. Tolerant of case, spaces, hyphens,
 * underscores, and the Crockford look-alikes (O for 0, I and L for 1). Throws
 * INVALID_RECOVERY_CODE for anything else, including the wrong number of symbols.
 */
export function parseRecoveryCode(input: string): Buffer {
  if (typeof input !== "string" || input.length > 256) fail("INVALID_RECOVERY_CODE");
  const cleaned = input
    .toUpperCase()
    .replace(/[\s\-_]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  if (cleaned.length !== RECOVERY_CODE_SYMBOLS) fail("INVALID_RECOVERY_CODE");
  const out = Buffer.alloc(RECOVERY_CODE_BYTES);
  let bits = 0;
  let value = 0;
  let index = 0;
  for (const symbol of cleaned) {
    const digit = CROCKFORD_ALPHABET.indexOf(symbol);
    if (digit < 0) fail("INVALID_RECOVERY_CODE");
    value = (value << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      out[index++] = (value >>> (bits - 8)) & 0xff;
      bits -= 8;
      value &= (1 << bits) - 1;
    }
  }
  return out;
}

/** HKDF-SHA256 of the recovery code's 160 bits with the user's recovery salt. */
export function recoveryKey(code: string, salt: Uint8Array): RecoveryKey {
  const ikm = parseRecoveryCode(code);
  const saltBytes = requireBytes(salt);
  if (saltBytes.byteLength < SALT_BYTES) fail("INVALID_INPUT");
  return brand<"RecoveryKey">(hkdf32(ikm, saltBytes, "portfolytics/v1/recovery-key"));
}

// ---------------------------------------------------------------------------------------
// Per-user subkeys
// ---------------------------------------------------------------------------------------

export interface VaultKeys {
  readonly payloadKey: PayloadKey;
  readonly indexKey: IndexKey;
  readonly privateKeyWrappingKey: PrivateKeyWrappingKey;
}

/** HKDF-SHA256 of the data key into three independent 32-byte subkeys. */
export function deriveVaultKeys(dataKey: DataKey): VaultKeys {
  const ikm = requireKey(dataKey);
  const empty = Buffer.alloc(0);
  return {
    payloadKey: brand<"PayloadKey">(hkdf32(ikm, empty, "portfolytics/v1/payload-key")),
    indexKey: brand<"IndexKey">(hkdf32(ikm, empty, "portfolytics/v1/blind-index-key")),
    privateKeyWrappingKey: brand<"PrivateKeyWrappingKey">(hkdf32(ikm, empty, "portfolytics/v1/private-key-wrapping-key"))
  };
}

// ---------------------------------------------------------------------------------------
// Server-secret keys and secret comparison
// ---------------------------------------------------------------------------------------

/** What a key derived from AUTH_SECRET is for. Each purpose has its own HKDF label. */
export type ServerSecretPurpose = "session-cookie" | "known-device-cookie";

const SERVER_SECRET_PURPOSES: ReadonlySet<string> = new Set<ServerSecretPurpose>(["session-cookie", "known-device-cookie"]);
const SERVER_SECRET_MIN_CHARS = 32;

/**
 * HKDF-SHA256 of a server secret (AUTH_SECRET, at least 32 characters) into a 32-byte key
 * for one purpose, such as the session cookie's JWE key. These keys protect cookies in
 * transit and at rest in the browser; they never wrap stored data.
 */
export function serverSecretKey(secret: string, purpose: ServerSecretPurpose): ServerSecretKey {
  if (typeof secret !== "string" || secret.length < SERVER_SECRET_MIN_CHARS) fail("INVALID_KEY");
  if (!SERVER_SECRET_PURPOSES.has(purpose)) fail("INVALID_INPUT");
  return brand<"ServerSecretKey">(hkdf32(Buffer.from(secret, "utf8"), Buffer.alloc(0), `portfolytics/v1/server-secret/${purpose}`));
}

/**
 * Compares two secrets (such as an invite code typed by a visitor and the configured one)
 * without leaking their content or length through timing: both are hashed with SHA-256
 * first, and the digests are compared in constant time.
 */
export function secretsEqual(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = createHash("sha256").update(a, "utf8").digest();
  const right = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(left, right);
}

// ---------------------------------------------------------------------------------------
// Prepared keys
// ---------------------------------------------------------------------------------------

type PreparableKind = "PayloadKey" | "IndexKey";

/**
 * A payload or index key imported once into a Node `KeyObject`. `seal`, `open`, and
 * `blindIndex` accept it in place of the key's bytes and produce exactly the same output; it
 * only spares re-importing the key on every call (about five times faster per operation when
 * a request decrypts thousands of rows). Opaque like the other keys: the `KeyObject` lives in
 * a private field, serialises as a placeholder, and is checked for its kind on use.
 *
 * Hold one only as long as the keys it came from (the vault context does); never in module
 * state.
 */
export class PreparedKey<Kind extends PreparableKind> {
  readonly #object: KeyObject;
  readonly #kind: Kind;

  private constructor(kind: Kind, object: KeyObject) {
    this.#kind = kind;
    this.#object = object;
    Object.freeze(this);
  }

  /** @internal Used by `preparePayloadKey` and `prepareIndexKey` only. */
  static create<K extends PreparableKind>(kind: K, bytes: Buffer): PreparedKey<K> {
    return new PreparedKey(kind, createSecretKey(bytes));
  }

  /** @internal */
  static objectOf(key: unknown, kind: PreparableKind): KeyObject {
    if (!(key instanceof PreparedKey) || key.#kind !== kind) fail("INVALID_KEY");
    return key.#object;
  }

  toJSON(): string {
    return "[PreparedKey]";
  }
}

export type PreparedPayloadKey = PreparedKey<"PayloadKey">;
export type PreparedIndexKey = PreparedKey<"IndexKey">;

export function preparePayloadKey(key: PayloadKey): PreparedPayloadKey {
  return PreparedKey.create("PayloadKey", requireKey(key));
}

export function prepareIndexKey(key: IndexKey): PreparedIndexKey {
  return PreparedKey.create("IndexKey", requireKey(key));
}

function keyMaterial(key: unknown, kind: PreparableKind): Buffer | KeyObject {
  return key instanceof PreparedKey ? PreparedKey.objectOf(key, kind) : requireKey(key);
}

// ---------------------------------------------------------------------------------------
// Payloads: seal / open
// ---------------------------------------------------------------------------------------

export interface PayloadBinding {
  /** Prisma model or table name, e.g. "Transaction". */
  readonly table: string;
  /** Column holding the ciphertext, e.g. "payload". */
  readonly column: string;
  /** The row's id, generated before the insert. */
  readonly rowId: string;
  /** The owning user's id. */
  readonly userId: string;
}

const IDENTIFIER_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,62}$/;

/**
 * Additional authenticated data binding a payload to its table, column, row, and user.
 * Built only by `payloadAad()`; `seal` and `open` accept nothing else.
 */
export class PayloadAad {
  readonly #bytes: Buffer;

  private constructor(bytes: Buffer) {
    this.#bytes = bytes;
    Object.freeze(this);
  }

  /** @internal Used by `payloadAad()` only. */
  static create(binding: PayloadBinding): PayloadAad {
    if (typeof binding !== "object" || binding === null) fail("INVALID_INPUT");
    const { table, column, rowId, userId } = binding;
    if (typeof table !== "string" || !IDENTIFIER_PATTERN.test(table)) fail("INVALID_INPUT");
    if (typeof column !== "string" || !IDENTIFIER_PATTERN.test(column)) fail("INVALID_INPUT");
    return new PayloadAad(encodeFields(["portfolytics/payload/v1", table, column, requireId(rowId), requireId(userId)]));
  }

  /** @internal */
  static bytesOf(aad: unknown): Buffer {
    if (!(aad instanceof PayloadAad)) fail("INVALID_INPUT");
    return aad.#bytes;
  }

  toJSON(): string {
    return "[PayloadAad]";
  }
}

/** The one way to build the AAD for `seal` and `open`. */
export function payloadAad(binding: PayloadBinding): PayloadAad {
  return PayloadAad.create(binding);
}

export interface SealOptions {
  /** Deflate before encrypting. Use for uploaded files and the valuation cache. */
  readonly compress?: boolean;
}

export interface OpenOptions {
  /** Hard limit (at least 1) on the inflated size of a compressed payload. Default 64 MiB. */
  readonly maxInflatedBytes?: number;
}

export const DEFAULT_MAX_INFLATED_BYTES = 64 * 1024 * 1024;

/**
 * Encrypts a payload with AES-256-GCM under a fresh random nonce, bound to `aad`.
 * Output: header || nonce || ciphertext || tag. The same input encrypts differently each time.
 */
export function seal(payloadKey: PayloadKey | PreparedPayloadKey, plaintext: Uint8Array, aad: PayloadAad, options: SealOptions = {}): Buffer {
  const key = keyMaterial(payloadKey, "PayloadKey");
  const data = requireBytes(plaintext);
  const context = PayloadAad.bytesOf(aad);
  const compress = options.compress === true;
  const header = Buffer.from([FORMAT_PAYLOAD | (compress ? FLAG_COMPRESSED : 0)]);
  const body = compress ? deflateRawSync(data) : data;
  const { nonce, body: encrypted } = gcmEncrypt(key, Buffer.concat([header, context]), body);
  return Buffer.concat([header, nonce, encrypted]);
}

/**
 * Decrypts and authenticates a payload made by `seal` with the same key and binding, and
 * inflates it if it was compressed. Throws DECRYPT_FAILED on any mismatch or tampering and
 * INFLATE_LIMIT_EXCEEDED if it would inflate beyond `maxInflatedBytes`.
 */
export function open(payloadKey: PayloadKey | PreparedPayloadKey, sealed: Uint8Array, aad: PayloadAad, options: OpenOptions = {}): Buffer {
  const key = keyMaterial(payloadKey, "PayloadKey");
  const envelope = requireBytes(sealed);
  const context = PayloadAad.bytesOf(aad);
  const maxInflatedBytes = options.maxInflatedBytes ?? DEFAULT_MAX_INFLATED_BYTES;
  if (!Number.isSafeInteger(maxInflatedBytes) || maxInflatedBytes < 1) fail("INVALID_INPUT");
  if (envelope.byteLength < 1 + NONCE_BYTES + TAG_BYTES) fail("MALFORMED_ENVELOPE");
  const headerByte = envelope[0];
  if ((headerByte & ~FLAG_COMPRESSED) !== FORMAT_PAYLOAD) fail("UNSUPPORTED_FORMAT");
  const header = envelope.subarray(0, 1);
  const nonce = envelope.subarray(1, 1 + NONCE_BYTES);
  const decrypted = gcmDecrypt(key, Buffer.concat([header, context]), nonce, envelope.subarray(1 + NONCE_BYTES));
  if ((headerByte & FLAG_COMPRESSED) === 0) return decrypted;
  try {
    return inflateRawSync(decrypted, { maxOutputLength: maxInflatedBytes });
  } catch (error) {
    if ((error as { code?: unknown }).code === "ERR_BUFFER_TOO_LARGE") fail("INFLATE_LIMIT_EXCEEDED");
    return fail("DECRYPT_FAILED");
  }
}

// ---------------------------------------------------------------------------------------
// Blind indexes
// ---------------------------------------------------------------------------------------

/** The closed set of blind-index domains (see `docs/PRIVACY_MODEL.md` "Blind indexes"). */
export type BlindIndexDomain =
  | "instrument"
  | "import-identity"
  | "account-identity"
  | "content-identity"
  | "valuation-fingerprint"
  | "debug-window"
  | "transfer-end"
  | "transfer-pair";

const BLIND_INDEX_DOMAINS: ReadonlySet<string> = new Set<BlindIndexDomain>([
  "instrument",
  "import-identity",
  "account-identity",
  "content-identity",
  "valuation-fingerprint",
  "debug-window",
  "transfer-end",
  "transfer-pair"
]);
const BLIND_INDEX_BYTES = 16;

/**
 * HMAC-SHA256(index key, domain, value), first 16 bytes, base64url (22 characters).
 * Stable for one user and domain; unrelated across users and domains. The value is used
 * exactly as given: canonicalise it before calling.
 */
export function blindIndex(indexKey: IndexKey | PreparedIndexKey, domain: BlindIndexDomain, value: string | Uint8Array): string {
  const key = keyMaterial(indexKey, "IndexKey");
  if (!BLIND_INDEX_DOMAINS.has(domain)) fail("INVALID_INPUT");
  let message: Buffer;
  if (typeof value === "string") message = encodeFields(["portfolytics/blind-index/v1", domain, "s", value]);
  else if (isBytes(value)) message = encodeFields(["portfolytics/blind-index/v1", domain, "b", value]);
  else return fail("INVALID_INPUT");
  return createHmac("sha256", key).update(message).digest().subarray(0, BLIND_INDEX_BYTES).toString("base64url");
}

// ---------------------------------------------------------------------------------------
// User key pair and sealed boxes (X25519)
// ---------------------------------------------------------------------------------------

// Fixed DER prefixes for raw X25519 keys (RFC 8410): PKCS#8 private and SPKI public.
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

function privateKeyObject(raw: Buffer): KeyObject {
  try {
    return createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, raw]), format: "der", type: "pkcs8" });
  } catch {
    return fail("INVALID_KEY");
  }
}

function publicKeyObject(raw: Buffer): KeyObject {
  try {
    return createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, raw]), format: "der", type: "spki" });
  } catch {
    return fail("INVALID_KEY");
  }
}

function rawPublicKey(key: KeyObject): Buffer {
  return Buffer.from(key.export({ format: "der", type: "spki" }).subarray(X25519_SPKI_PREFIX.byteLength));
}

function rawPrivateKey(key: KeyObject): Buffer {
  return Buffer.from(key.export({ format: "der", type: "pkcs8" }).subarray(X25519_PKCS8_PREFIX.byteLength));
}

function x25519(privateKey: KeyObject, publicKey: KeyObject): Buffer {
  let shared: Buffer;
  try {
    shared = diffieHellman({ privateKey, publicKey });
  } catch {
    return fail("KEY_AGREEMENT_FAILED");
  }
  // Reject the all-zero output of a low-order public key (RFC 7748 section 6.1).
  if (shared.byteLength !== X25519_KEY_BYTES || timingSafeEqual(shared, Buffer.alloc(X25519_KEY_BYTES))) {
    fail("KEY_AGREEMENT_FAILED");
  }
  return shared;
}

export interface UserKeyPair {
  /** Raw 32-byte X25519 public key; stored in plaintext on `User`. */
  readonly publicKey: Buffer;
  /** Raw 32-byte X25519 private key; store only `wrapKey(..., { purpose: "user-private-key" })`. */
  readonly privateKey: UserPrivateKey;
}

/** The raw X25519 public key of a raw private key (for checking a stored public key). */
export function publicKeyOf(privateKey: UserPrivateKey): Buffer {
  return rawPublicKey(createPublicKey(privateKeyObject(requireKey(privateKey, X25519_KEY_BYTES))));
}

/** A fresh X25519 key pair, made at sign-up. */
export function generateUserKeyPair(): UserKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return { publicKey: rawPublicKey(publicKey), privateKey: brand<"UserPrivateKey">(rawPrivateKey(privateKey)) };
}

/** What a sealed box is for. Reserved for background deposits into a user's inbox. */
export type SealedBoxPurpose = "inbox";

export interface SealedBoxBinding {
  readonly purpose: SealedBoxPurpose;
  readonly userId: string;
}

function sealedBoxContext(binding: SealedBoxBinding): Buffer {
  if (typeof binding !== "object" || binding === null || binding.purpose !== "inbox") fail("INVALID_INPUT");
  return encodeFields(["portfolytics/sealed-box/v1", binding.purpose, requireId(binding.userId)]);
}

function sealedBoxKey(shared: Buffer, ephemeralPublic: Buffer, recipientPublic: Buffer): Buffer {
  return hkdf32(shared, Buffer.concat([ephemeralPublic, recipientPublic]), "portfolytics/v1/sealed-box-key");
}

/**
 * Encrypts to a user's public key without needing their data key (anonymous sender).
 * Output: header || ephemeral public key (32) || nonce || ciphertext || tag.
 */
export function sealToPublicKey(publicKey: Uint8Array, plaintext: Uint8Array, binding: SealedBoxBinding): Buffer {
  const recipientRaw = requireKey(publicKey, X25519_KEY_BYTES);
  const recipient = publicKeyObject(recipientRaw);
  const data = requireBytes(plaintext);
  const context = sealedBoxContext(binding);
  const ephemeral = generateKeyPairSync("x25519");
  const ephemeralRaw = rawPublicKey(ephemeral.publicKey);
  const key = sealedBoxKey(x25519(ephemeral.privateKey, recipient), ephemeralRaw, recipientRaw);
  const header = Buffer.from([FORMAT_SEALED_BOX]);
  const { nonce, body } = gcmEncrypt(key, Buffer.concat([header, ephemeralRaw, context]), data);
  return Buffer.concat([header, ephemeralRaw, nonce, body]);
}

/** Opens a sealed box with the recipient's private key. Throws DECRYPT_FAILED on mismatch. */
export function openWithPrivateKey(privateKey: UserPrivateKey, sealed: Uint8Array, binding: SealedBoxBinding): Buffer {
  const recipientPrivate = privateKeyObject(requireKey(privateKey, X25519_KEY_BYTES));
  const envelope = requireBytes(sealed);
  const context = sealedBoxContext(binding);
  if (envelope.byteLength < 1 + X25519_KEY_BYTES + NONCE_BYTES + TAG_BYTES) fail("MALFORMED_ENVELOPE");
  if (envelope[0] !== FORMAT_SEALED_BOX) fail("UNSUPPORTED_FORMAT");
  const header = envelope.subarray(0, 1);
  const ephemeralRaw = envelope.subarray(1, 1 + X25519_KEY_BYTES);
  const nonceStart = 1 + X25519_KEY_BYTES;
  const nonce = envelope.subarray(nonceStart, nonceStart + NONCE_BYTES);
  const recipientRaw = rawPublicKey(createPublicKey(recipientPrivate));
  let shared: Buffer;
  try {
    shared = x25519(recipientPrivate, publicKeyObject(ephemeralRaw));
  } catch {
    // A tampered ephemeral key is indistinguishable from any other tampering.
    return fail("DECRYPT_FAILED");
  }
  const key = sealedBoxKey(shared, ephemeralRaw, recipientRaw);
  return gcmDecrypt(key, Buffer.concat([header, ephemeralRaw, context]), nonce, envelope.subarray(nonceStart + NONCE_BYTES));
}

// ---------------------------------------------------------------------------------------
// Test hooks
// ---------------------------------------------------------------------------------------

/**
 * Exposed only so the tests can check the raw primitives against published vectors
 * (RFC 7914 uses empty and short salts that `derivePasswordKeys` rightly refuses).
 * Product code must not import this.
 */
export const internalsForTesting = Object.freeze({
  scryptMasterKey: (password: Uint8Array, salt: Uint8Array, params: KdfParams) =>
    scryptMasterKey(requireBytes(password), requireBytes(salt), parseKdfParams(params)),
  scryptMaxmem: (params: KdfParams) => scryptMaxmem(parseKdfParams(params)),
  encodeFields
});
