import { describe, expect, it, vi } from "vitest";
import {
  createAccountKeys,
  newPasswordProblem,
  passwordColumns,
  recoveryColumns,
  unlockUnknownAccount,
  unlockUnknownAccountRecovery,
  unlockWithPassword,
  unlockWithRecoveryCode,
  verifyDataKey
} from "@/lib/security/ceremony";
import {
  deriveVaultKeys,
  derivePasswordKeys,
  generateDataKey,
  generateSalt,
  open,
  payloadAad,
  seal,
  wrapKey
} from "@/lib/vault/crypto";
import { FAST_KDF, TINY_KDF } from "./fast-kdf";

vi.mock("@/lib/vault/crypto", async (importOriginal) => (await import("./fast-kdf")).fastKdfCryptoMock(importOriginal as never));

// Synthetic credentials only.
const USER_ID = "user-ceremony-1";
const PASSWORD = "synthetic passphrase one";

async function newUser(id = USER_ID, password = PASSWORD) {
  const created = await createAccountKeys(id, password);
  return { row: { id, ...created.columns }, ...created };
}

function sealSample(dataKey: Parameters<typeof deriveVaultKeys>[0], userId = USER_ID) {
  const aad = payloadAad({ table: "Transaction", column: "payload", rowId: "row-1", userId });
  return { sealed: seal(deriveVaultKeys(dataKey).payloadKey, Buffer.from("synthetic payload 12.34"), aad), aad };
}

describe("createAccountKeys", () => {
  it("creates every key column with the documented sizes and no plaintext key", async () => {
    const { row, recoveryCode, dataKey } = await newUser();
    expect(row.kdfSalt.byteLength).toBe(16);
    expect(row.kdfParams).toEqual({ ...FAST_KDF });
    expect(row.authVerifierHash.byteLength).toBe(32);
    expect(row.passwordWrappedDataKey.byteLength).toBe(61);
    expect(row.recoverySalt.byteLength).toBe(16);
    expect(row.recoveryWrappedDataKey.byteLength).toBe(61);
    expect(row.publicKey.byteLength).toBe(32);
    expect(row.wrappedPrivateKey.byteLength).toBe(61);
    expect(recoveryCode).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){7}$/);
    const columnBytes = Buffer.concat(
      [row.kdfSalt, row.authVerifierHash, row.passwordWrappedDataKey, row.recoverySalt, row.recoveryWrappedDataKey, row.publicKey, row.wrappedPrivateKey].map((b) => Buffer.from(b))
    );
    expect(columnBytes.includes(Buffer.from(dataKey))).toBe(false);
  });

  it("gives every user a different data key and salts", async () => {
    const a = await newUser("user-a");
    const b = await newUser("user-b");
    expect(Buffer.from(a.dataKey).equals(Buffer.from(b.dataKey))).toBe(false);
    expect(Buffer.from(a.row.kdfSalt).equals(Buffer.from(b.row.kdfSalt))).toBe(false);
  });
});

describe("unlockWithPassword", () => {
  it("unwraps the same data key with the right password", async () => {
    const { row, dataKey } = await newUser();
    const result = await unlockWithPassword(row, PASSWORD);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.dataKey.equals(dataKey)).toBe(true);
      expect(result.needsRewrap).toBe(false);
    }
  });

  it("refuses a wrong password", async () => {
    const { row } = await newUser();
    expect(await unlockWithPassword(row, "synthetic passphrase two")).toEqual({ ok: false });
  });

  it("normalises the password to NFC, so composed and decomposed forms both unlock", async () => {
    const { row } = await newUser(USER_ID, "café synthetic passphrase");
    expect((await unlockWithPassword(row, "café synthetic passphrase")).ok).toBe(true);
  });

  it("asks for a re-wrap when the stored parameters are below the default", async () => {
    const dataKey = generateDataKey();
    const salt = generateSalt();
    const weak = await derivePasswordKeys(PASSWORD, salt, TINY_KDF);
    const row = {
      id: USER_ID,
      kdfSalt: salt,
      kdfParams: { ...TINY_KDF },
      authVerifierHash: weak.authVerifierHash,
      passwordWrappedDataKey: wrapKey(weak.wrappingKey, dataKey, { purpose: "data-key:password", userId: USER_ID })
    };
    const result = await unlockWithPassword(row, PASSWORD);
    expect(result.ok && result.needsRewrap).toBe(true);
  });

  it("throws on a damaged row whose verifier matches but whose wrapped key does not open", async () => {
    const { row } = await newUser();
    const other = await newUser();
    await expect(unlockWithPassword({ ...row, passwordWrappedDataKey: other.row.passwordWrappedDataKey }, PASSWORD)).rejects.toThrow();
  });
});

describe("unknown account paths", () => {
  it("derives at the default cost for an unknown email, like a wrong password", async () => {
    const spy = vi.mocked(derivePasswordKeys);
    spy.mockClear();
    expect(await unlockUnknownAccount("any synthetic password")).toEqual({ ok: false });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][2]).toEqual(FAST_KDF);
  });

  it("does the same recovery work for an unknown email and always fails", () => {
    expect(unlockUnknownAccountRecovery("0000-0000-0000-0000-0000-0000-0000-0000")).toBeNull();
    expect(unlockUnknownAccountRecovery("not a code")).toBeNull();
  });
});

describe("recovery and password change keep the data key", () => {
  it("unlocks with the recovery code, tolerating case and spacing", async () => {
    const { row, recoveryCode, dataKey } = await newUser();
    expect(unlockWithRecoveryCode(row, recoveryCode)?.equals(dataKey)).toBe(true);
    expect(unlockWithRecoveryCode(row, recoveryCode.toLowerCase().replace(/-/g, " "))?.equals(dataKey)).toBe(true);
  });

  it("refuses a wrong or malformed recovery code", async () => {
    const { row } = await newUser();
    const other = await newUser();
    expect(unlockWithRecoveryCode(row, other.recoveryCode)).toBeNull();
    expect(unlockWithRecoveryCode(row, "XXXX")).toBeNull();
  });

  it("a payload sealed before a password change opens after it", async () => {
    const { row, dataKey } = await newUser();
    const { sealed, aad } = sealSample(dataKey);
    const changed = { ...row, ...(await passwordColumns(USER_ID, "a new synthetic passphrase", dataKey)) };
    expect((await unlockWithPassword(changed, PASSWORD)).ok).toBe(false);
    const result = await unlockWithPassword(changed, "a new synthetic passphrase");
    expect(result.ok).toBe(true);
    if (result.ok) expect(open(deriveVaultKeys(result.dataKey).payloadKey, sealed, aad).toString()).toBe("synthetic payload 12.34");
  });

  it("a payload sealed before recovery opens after it, and the old code stops working", async () => {
    const { row, recoveryCode, dataKey } = await newUser();
    const { sealed, aad } = sealSample(dataKey);
    const recovered = unlockWithRecoveryCode(row, recoveryCode);
    expect(recovered).not.toBeNull();
    const fresh = recoveryColumns(USER_ID, recovered!);
    const updated = { ...row, ...fresh.columns, ...(await passwordColumns(USER_ID, "a new synthetic passphrase", recovered!)) };
    expect(fresh.recoveryCode).not.toBe(recoveryCode);
    expect(unlockWithRecoveryCode(updated, recoveryCode)).toBeNull();
    const viaCode = unlockWithRecoveryCode(updated, fresh.recoveryCode)!;
    const viaPassword = await unlockWithPassword(updated, "a new synthetic passphrase");
    expect(viaPassword.ok).toBe(true);
    for (const key of [viaCode, viaPassword.ok ? viaPassword.dataKey : null]) {
      expect(open(deriveVaultKeys(key!).payloadKey, sealed, aad).toString()).toBe("synthetic payload 12.34");
    }
  });
});

describe("verifyDataKey", () => {
  it("accepts the user's own data key and returns the subkeys", async () => {
    const { row, dataKey } = await newUser();
    const keys = verifyDataKey(row, dataKey);
    expect(keys?.payloadKey.equals(deriveVaultKeys(dataKey).payloadKey)).toBe(true);
  });

  it("refuses another data key, and the right key under another user id", async () => {
    const { row, dataKey } = await newUser();
    expect(verifyDataKey(row, generateDataKey())).toBeNull();
    expect(verifyDataKey({ ...row, id: "user-someone-else" }, dataKey)).toBeNull();
  });
});

describe("newPasswordProblem", () => {
  it("enforces the length bounds", () => {
    expect(newPasswordProblem("short")).toMatch(/at least 12/);
    expect(newPasswordProblem(" ".repeat(20))).toMatch(/spaces/);
    expect(newPasswordProblem("x".repeat(1025))).toMatch(/at most/);
    expect(newPasswordProblem("long enough synthetic")).toBeNull();
  });
});
