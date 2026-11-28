/**
 * Synthetic users with real keys, made cheaply: the same key ceremony as sign-up
 * (`src/lib/security/ceremony.ts`), but scrypt at the tiny test cost, so a user can also be
 * unlocked by `unlockScriptVault` with `TEST_PASSWORD`. Returns the stored user and the vault
 * context a signed-in request would carry.
 */
import { randomUUID } from "node:crypto";
import type { PrismaClient, UserRole } from "@prisma/client";
import {
  derivePasswordKeys,
  deriveVaultKeys,
  generateDataKey,
  generateRecoveryCode,
  generateSalt,
  generateUserKeyPair,
  recoveryKey,
  wrapKey,
  type KdfParams
} from "@/lib/vault/crypto";
import { VaultContext } from "@/lib/vault/context";

export const TEST_PASSWORD = "synthetic test password 0001";
const TEST_KDF: KdfParams = Object.freeze({ kdf: "scrypt", N: 16, r: 1, p: 1 });

const bytes = (buffer: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(buffer);

export async function createVaultUser(
  prisma: PrismaClient,
  input: { email: string; role?: UserRole; baseCurrency?: string; id?: string }
): Promise<{ user: Awaited<ReturnType<PrismaClient["user"]["create"]>>; vault: VaultContext }> {
  const id = input.id ?? randomUUID();
  const dataKey = generateDataKey();
  const salt = generateSalt();
  const password = await derivePasswordKeys(TEST_PASSWORD, salt, TEST_KDF);
  const recoverySalt = generateSalt();
  const recovery = recoveryKey(generateRecoveryCode(), recoverySalt);
  const pair = generateUserKeyPair();
  const keys = deriveVaultKeys(dataKey);
  const user = await prisma.user.create({
    data: {
      id,
      email: input.email,
      role: input.role ?? "USER",
      ...(input.baseCurrency ? { baseCurrency: input.baseCurrency } : {}),
      kdfSalt: bytes(salt),
      kdfParams: { kdf: "scrypt", N: TEST_KDF.N, r: TEST_KDF.r, p: TEST_KDF.p },
      authVerifierHash: bytes(password.authVerifierHash),
      passwordWrappedDataKey: bytes(wrapKey(password.wrappingKey, dataKey, { purpose: "data-key:password", userId: id })),
      recoverySalt: bytes(recoverySalt),
      recoveryWrappedDataKey: bytes(wrapKey(recovery, dataKey, { purpose: "data-key:recovery", userId: id })),
      publicKey: bytes(pair.publicKey),
      wrappedPrivateKey: bytes(wrapKey(keys.privateKeyWrappingKey, pair.privateKey, { purpose: "user-private-key", userId: id }))
    }
  });
  dataKey.fill(0);
  return { user, vault: new VaultContext({ userId: user.id, role: user.role, keys, debug: false }) };
}
