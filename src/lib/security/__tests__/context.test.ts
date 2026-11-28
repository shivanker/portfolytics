import { inspect } from "node:util";
import type { PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { createAccountKeys } from "@/lib/security/ceremony";
import { ScriptUnlockError, VaultContext, unlockScriptVault } from "@/lib/vault/context";
import { deriveVaultKeys, generateDataKey } from "@/lib/vault/crypto";

vi.mock("@/lib/vault/crypto", async (importOriginal) => (await import("./fast-kdf")).fastKdfCryptoMock(importOriginal as never));

// Synthetic credentials only.
const PASSWORD = "synthetic script passphrase";

function hexAndBase64(key: Buffer): string[] {
  return [key.toString("hex"), key.toString("base64"), key.toString("base64url")];
}

describe("VaultContext", () => {
  it("never exposes key bytes through JSON, inspect, or string conversion", () => {
    const keys = deriveVaultKeys(generateDataKey());
    const context = new VaultContext({ userId: "user-ctx-1", role: "USER", keys, debug: false });
    const renderings = [JSON.stringify(context), inspect(context, { depth: 10, showHidden: true }), String(context), JSON.stringify({ nested: context })];
    for (const text of renderings) {
      for (const key of [keys.payloadKey, keys.indexKey, keys.privateKeyWrappingKey]) {
        for (const encoding of hexAndBase64(key)) expect(text).not.toContain(encoding);
      }
    }
    expect(JSON.parse(JSON.stringify(context))).toEqual({ userId: "user-ctx-1", role: "USER", debug: false });
    expect(Object.keys(context)).not.toContain("keys");
    expect(context.keys.payloadKey.equals(keys.payloadKey)).toBe(true);
  });

  it("is immutable", () => {
    const context = new VaultContext({ userId: "user-ctx-1", role: "USER", keys: deriveVaultKeys(generateDataKey()), debug: false });
    expect(Object.isFrozen(context)).toBe(true);
    expect(Object.isFrozen(context.keys)).toBe(true);
    expect(() => {
      (context as unknown as { debug: boolean }).debug = true;
    }).toThrow();
  });
});

describe("unlockScriptVault", () => {
  async function fakeDb() {
    const id = "user-script-1";
    const { columns, recoveryCode, dataKey } = await createAccountKeys(id, PASSWORD);
    const row = { id, email: "script@example.test", role: "ADMIN" as const, baseCurrency: "GBP", ...columns };
    const prisma = { user: { findUnique: vi.fn(async ({ where }: { where: { email: string } }) => (where.email === row.email ? row : null)) } };
    return { prisma: prisma as unknown as PrismaClient, recoveryCode, dataKey };
  }

  it("unlocks with --user and PORTFOLYTICS_PASSWORD, giving the user's own keys", async () => {
    const { prisma, dataKey } = await fakeDb();
    const { context, user } = await unlockScriptVault({ argv: ["node", "x.ts", "--user", "Script@Example.test"], env: { PORTFOLYTICS_PASSWORD: PASSWORD }, prisma });
    expect(user).toEqual({ id: "user-script-1", email: "script@example.test", role: "ADMIN", baseCurrency: "GBP" });
    expect(context.userId).toBe("user-script-1");
    expect(context.debug).toBe(false);
    expect(context.keys.payloadKey.equals(deriveVaultKeys(dataKey).payloadKey)).toBe(true);
  });

  it("unlocks with --recovery-code, prompting when the environment has no secret", async () => {
    const { prisma, recoveryCode, dataKey } = await fakeDb();
    const prompt = vi.fn(async () => recoveryCode);
    const { context } = await unlockScriptVault({ argv: ["--user=script@example.test", "--recovery-code"], env: {}, prisma, prompt });
    expect(prompt).toHaveBeenCalledWith("Recovery code for script@example.test: ");
    expect(context.keys.indexKey.equals(deriveVaultKeys(dataKey).indexKey)).toBe(true);
  });

  it("fails without --user, for an unknown user, and for a wrong password, without echoing the secret", async () => {
    const { prisma } = await fakeDb();
    await expect(unlockScriptVault({ argv: [], env: { PORTFOLYTICS_PASSWORD: PASSWORD }, prisma })).rejects.toThrow(ScriptUnlockError);
    await expect(unlockScriptVault({ argv: ["--user", "nobody@example.test"], env: { PORTFOLYTICS_PASSWORD: PASSWORD }, prisma })).rejects.toThrow(/Unlock failed/);
    const wrong = unlockScriptVault({ argv: ["--user", "script@example.test"], env: { PORTFOLYTICS_PASSWORD: "wrong synthetic secret" }, prisma });
    await expect(wrong).rejects.toThrow(/Unlock failed/);
    await expect(wrong).rejects.not.toThrow(/wrong synthetic secret/);
  });
});
