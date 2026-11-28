import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Decimal } from "@/lib/decimal";
import { definePayloadCodec, zFiniteDecimal } from "@/lib/vault/codec";
import { VaultCryptoError } from "@/lib/vault/crypto";
import { accountIdentityIndex, contentIdentityIndex, importIdentityIndex, instrumentIndex } from "@/lib/vault/indexes";
import { checkCopies, checkIndex, newRowId, openColumn, sealColumn, storedNumeric, StoredNumericError, VaultIntegrityError } from "@/lib/vault/rows";
import { testVault } from "@/lib/vault/testing";

// Synthetic values only.

const codec = definePayloadCodec("test.row", z.object({ amount: zFiniteDecimal, at: z.date(), note: z.string().nullable() }).strict());

describe("newRowId", () => {
  it("makes UUID v7 ids that sort in the order they were made", () => {
    const ids = Array.from({ length: 5000 }, () => newRowId());
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual(ids);
  });
});

describe("sealColumn / openColumn", () => {
  const vault = testVault("user-a");
  const binding = { table: "Transaction", column: "payload", rowId: "row-1" } as const;
  const value = { amount: new Decimal("-12345678901234.123456789012"), at: new Date("2024-02-29T23:59:59.999Z"), note: null };

  it("round-trips a value exactly", () => {
    const opened = openColumn(vault, codec, binding, sealColumn(vault, codec, binding, value));
    expect(opened.amount.toString()).toBe(value.amount.toString());
    expect(opened.at.getTime()).toBe(value.at.getTime());
    expect(opened.note).toBeNull();
  });

  it("fails under another row, column, table, user, or key", () => {
    const sealed = sealColumn(vault, codec, binding, value);
    const sameUserOtherKey = testVault("user-a");
    for (const [ctx, other] of [
      [vault, { ...binding, rowId: "row-2" }],
      [vault, { ...binding, column: "other" }],
      [vault, { ...binding, table: "Account" }],
      [testVault("user-b"), binding],
      [sameUserOtherKey, binding]
    ] as const) {
      expect(() => openColumn(ctx, codec, other, sealed)).toThrow(VaultCryptoError);
    }
  });
});

describe("integrity checks", () => {
  it("passes equal copies and names the field of the first difference", () => {
    const at = new Date("2024-01-02T10:00:00.000Z");
    expect(() => checkCopies("Transaction", "row-1", { type: ["BUY", "BUY"], tradeDate: [at, new Date(at.getTime())], none: [null, null] })).not.toThrow();
    let caught: unknown;
    try {
      checkCopies("Transaction", "row-1", { type: ["BUY", "BUY"], tradeDate: [at, new Date(at.getTime() + 1)] });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(VaultIntegrityError);
    expect(caught).toMatchObject({ code: "COPY_MISMATCH", table: "Transaction", field: "tradeDate", rowId: "row-1" });
    expect(() => checkCopies("Transaction", "row-1", { accountId: ["a", null] })).toThrow(VaultIntegrityError);
    expect(() => checkIndex("Transaction", "row-1", "instrumentIndex", "x", "y")).toThrow(VaultIntegrityError);
  });
});

describe("blind indexes", () => {
  it("are stable for one user, distinct across users and domains", () => {
    const a = testVault("user-a");
    const b = testVault("user-b");
    expect(instrumentIndex(a, "inst-1")).toBe(instrumentIndex(a, "inst-1"));
    expect(instrumentIndex(a, "inst-1")).not.toBe(instrumentIndex(b, "inst-1"));
    const values = new Set([instrumentIndex(a, "v"), importIdentityIndex(a, "v"), accountIdentityIndex(a, "v"), contentIdentityIndex(a, "v")]);
    expect(values.size).toBe(4);
  });
});

describe("storedNumeric", () => {
  it("does what numeric(36,12) did on insert", () => {
    expect(storedNumeric("1.0000000000005", "x").toString()).toBe("1.000000000001");
    expect(storedNumeric("-1.0000000000005", "x").toString()).toBe("-1.000000000001");
    expect(storedNumeric("1.0000000000004999", "x").toString()).toBe("1");
    expect(storedNumeric("-0.0000000000001", "x").isNegative()).toBe(false);
    expect(storedNumeric("-0", "x").toString()).toBe("0");
    expect(storedNumeric("999999999999999999999999.999999999999", "x").toFixed()).toBe("999999999999999999999999.999999999999");
    expect(() => storedNumeric("1e24", "x")).toThrow(StoredNumericError);
    expect(() => storedNumeric("999999999999999999999999.9999999999995", "x")).toThrow(StoredNumericError);
  });
});
