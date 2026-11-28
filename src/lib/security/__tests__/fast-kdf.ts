/**
 * Test-only: `vi.mock("@/lib/vault/crypto", fastKdfCryptoMock)` lowers the scrypt default
 * the ceremony uses (128 MiB per derivation in production) to a cheap setting, keeps
 * `kdfParamsBelowDefaults` consistent with it, and wraps `derivePasswordKeys` in a spy.
 */
import { vi } from "vitest";
import type { KdfParams } from "@/lib/vault/crypto";

export const FAST_KDF: KdfParams = Object.freeze({ kdf: "scrypt", N: 1024, r: 8, p: 1 });
export const TINY_KDF: KdfParams = Object.freeze({ kdf: "scrypt", N: 16, r: 1, p: 1 });

export async function fastKdfCryptoMock(importOriginal: () => Promise<typeof import("@/lib/vault/crypto")>) {
  const actual = await importOriginal();
  return {
    ...actual,
    SCRYPT_DEFAULTS: FAST_KDF,
    kdfParamsBelowDefaults: (params: KdfParams) => params.N < FAST_KDF.N || params.r < FAST_KDF.r || params.p < FAST_KDF.p,
    derivePasswordKeys: vi.fn(actual.derivePasswordKeys)
  };
}
