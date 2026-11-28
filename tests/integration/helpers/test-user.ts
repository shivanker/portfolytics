/**
 * Placeholder key columns for users that tests create directly with `prisma.user.create`
 * (WP4 made them required). The values are zero bytes, not keys: such a user cannot sign in
 * or unlock a vault. Tests of sign-in and sessions create users through the key ceremony
 * instead (see tests/integration/auth.test.ts).
 */
export const TEST_USER_KEYS = Object.freeze({
  kdfSalt: new Uint8Array(16),
  kdfParams: { kdf: "scrypt", N: 1024, r: 8, p: 1 },
  authVerifierHash: new Uint8Array(32),
  passwordWrappedDataKey: new Uint8Array(61),
  recoverySalt: new Uint8Array(16),
  recoveryWrappedDataKey: new Uint8Array(61),
  publicKey: new Uint8Array(32),
  wrappedPrivateKey: new Uint8Array(61)
});
