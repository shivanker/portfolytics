import { describe, expect, it, vi } from "vitest";

// Records the exact options derivePasswordKeys hands to scrypt, then derives with tiny
// parameters so the test stays fast. crypto.test.ts runs one real derivation at the default
// cost to prove Node accepts the memory limit.
const scryptCalls = vi.hoisted(() => [] as Array<{ keyLength: number; options: Record<string, number> }>);

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  const scrypt = (
    password: Buffer,
    salt: Buffer,
    keyLength: number,
    options: Record<string, number>,
    callback: (error: Error | null, derived: Buffer) => void
  ) => {
    scryptCalls.push({ keyLength, options: { ...options } });
    actual.scrypt(password, salt, keyLength, { N: 16, r: 1, p: 1 }, callback);
  };
  return { ...actual, default: { ...actual, scrypt }, scrypt };
});

const { SCRYPT_DEFAULTS, derivePasswordKeys, generateSalt } = await import("@/lib/vault/crypto");

describe("derivePasswordKeys defaults", () => {
  it("passes N=2^17, r=8, p=1, a 64-byte length, and a sufficient maxmem to scrypt", async () => {
    scryptCalls.length = 0;
    const keys = await derivePasswordKeys("synthetic-password", generateSalt());
    expect(scryptCalls).toHaveLength(1);
    const [{ keyLength, options }] = scryptCalls;
    expect(keyLength).toBe(64);
    expect(options.N).toBe(2 ** 17);
    expect(options.r).toBe(8);
    expect(options.p).toBe(1);
    expect(options.maxmem).toBeGreaterThanOrEqual(128 * options.r * (options.N + options.p + 2));
    expect(keys.params).toEqual({ kdf: "scrypt", N: 2 ** 17, r: 8, p: 1 });
    expect(keys.params).toEqual(SCRYPT_DEFAULTS);
  });

  it("passes stored parameters through unchanged", async () => {
    scryptCalls.length = 0;
    await derivePasswordKeys("synthetic-password", generateSalt(), { kdf: "scrypt", N: 2 ** 18, r: 8, p: 2 });
    expect(scryptCalls[0].options).toMatchObject({ N: 2 ** 18, r: 8, p: 2 });
  });
});
