/**
 * The transaction payload's hand-written decode check (`isTransactionPayload`) must never be
 * looser than its zod schema: whatever it accepts, the schema accepts unchanged. Random valid
 * payloads (deterministic seeds) and every kind of single-field corruption are tried; the
 * corruptions must be refused by the check (and then by the schema, through the codec). All
 * values are synthetic.
 */
import { TransactionSource, TransactionType } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { Decimal } from "@/lib/decimal";
import { CodecError, decodeValue, encodeValue } from "@/lib/vault/codec";
import { isTransactionPayload, TRANSACTION_PAYLOAD, TRANSACTION_PAYLOAD_SCHEMA } from "@/lib/vault/repos/transactions";

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
type Random = ReturnType<typeof rng>;
const pick = <T,>(r: Random, list: readonly T[]): T => list[Math.floor(r() * list.length)];
const maybe = <T,>(r: Random, value: () => T): T | null => (r() < 0.3 ? null : value());
const decimal = (r: Random) => new Decimal(`${r() < 0.5 ? "-" : ""}${Math.floor(r() * 1e9)}.${Math.floor(r() * 1e12)}`);
const json = (r: Random): unknown => pick(r, [null, "text", 1.5, -0, true, [1, "a", null], { a: { b: [false] } }, { $x: "escaped", __proto__x: 1 }])!;

function validPayload(r: Random): Record<string, unknown> {
  return {
    accountId: `acc-${Math.floor(r() * 1e6)}`,
    type: pick(r, Object.values(TransactionType)),
    tradeDate: new Date(Math.floor(r() * 2e12)),
    source: pick(r, Object.values(TransactionSource)),
    instrumentId: maybe(r, () => `ins-${Math.floor(r() * 100)}`),
    settleDate: maybe(r, () => new Date(Math.floor(r() * 2e12))),
    currency: pick(r, ["GBP", "USD", "GBX"]),
    quantity: maybe(r, () => decimal(r)),
    price: maybe(r, () => decimal(r)),
    ...(r() < 0.3 ? { priceCurrency: pick(r, ["USD", "EUR"]) } : {}),
    amount: decimal(r),
    fees: decimal(r),
    taxes: decimal(r),
    fxRate: maybe(r, () => decimal(r)),
    externalId: maybe(r, () => "ext"),
    description: maybe(r, () => "desc ü"),
    metadata: r() < 0.4 ? null : json(r),
    dedupKey: `e:${Math.floor(r() * 1e9)}`
  };
}

const CORRUPTIONS: Record<string, unknown[]> = {
  accountId: [null, 1, undefined],
  type: ["NOT_A_TYPE", null],
  tradeDate: [null, "2024-01-01", new Date(Number.NaN)],
  source: ["UPLOAD", null],
  instrumentId: [1, undefined],
  settleDate: ["2024-01-01", new Date(Number.NaN), undefined],
  currency: [null, 3],
  quantity: [new Decimal(Number.NaN), "1", 1, undefined],
  price: [new Decimal(Infinity), "1"],
  priceCurrency: [null, 3],
  amount: [null, new Decimal(Number.NaN), "1", 1],
  fees: [null, "0"],
  taxes: [new Decimal(-Infinity), undefined],
  fxRate: ["1.2", new Decimal(Number.NaN)],
  externalId: [1, undefined],
  description: [false],
  metadata: [new Date(0), Number.NaN, [1, , 2], undefined],
  dedupKey: [null, 7]
};

/** The property: whatever the check accepts, the schema accepts unchanged. */
function agree(value: unknown) {
  if (!isTransactionPayload(value)) return false;
  const parsed = TRANSACTION_PAYLOAD_SCHEMA.safeParse(value);
  expect(parsed.success).toBe(true);
  expect(parsed.data).toEqual(value);
  return true;
}

describe("isTransactionPayload agrees with the transaction schema", () => {
  it.each([1, 2, 3, 4])("accepts random valid payloads exactly as the schema decodes them (seed %i)", (seed) => {
    const r = rng(seed);
    for (let i = 0; i < 200; i += 1) {
      const payload = validPayload(r);
      const decoded = decodeValue(TRANSACTION_PAYLOAD.encode(payload as never));
      expect(agree(decoded)).toBe(true);
    }
  });

  it("refuses every single-field corruption, a missing field, an extra field, and non-objects", () => {
    const r = rng(9);
    for (const [field, values] of Object.entries(CORRUPTIONS)) {
      for (const bad of values) {
        const payload = validPayload(r);
        if (bad === undefined) delete payload[field];
        else payload[field] = bad;
        expect(isTransactionPayload(payload), `${field} = ${String(bad)}`).toBe(false);
        expect(TRANSACTION_PAYLOAD_SCHEMA.safeParse(payload).success, `${field} = ${String(bad)} (schema)`).toBe(false);
      }
    }
    expect(isTransactionPayload({ ...validPayload(r), extra: 1 })).toBe(false);
    for (const value of [null, [], "x", 1, new Date(0), Object.assign(Object.create({ inherited: 1 }), validPayload(r))]) expect(isTransactionPayload(value)).toBe(false);
  });

  it("refuses a metadata object with its own __proto__ key, which zod would drop (review finding 13)", () => {
    const payload = validPayload(rng(11));
    payload.metadata = JSON.parse('{"note":"synthetic","__proto__":{"polluted":true}}') as unknown;
    expect(Object.prototype.hasOwnProperty.call(payload.metadata, "__proto__")).toBe(true);
    expect(isTransactionPayload(payload)).toBe(false);
    payload.metadata = JSON.parse('{"nested":[{"__proto__":1}]}') as unknown;
    expect(isTransactionPayload(payload)).toBe(false);
  });

  it("a corruption the check refuses still fails through the schema with the usual error", () => {
    const payload = { ...validPayload(rng(5)), amount: "12.5" };
    expect(() => TRANSACTION_PAYLOAD.decode(encodeValue(payload))).toThrow(CodecError);
  });
});
