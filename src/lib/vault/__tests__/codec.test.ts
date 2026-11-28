import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Decimal } from "@/lib/decimal";
import {
  CodecError,
  decodeValue,
  definePayloadCodec,
  encodeValue,
  zDecimal,
  zFiniteDecimal,
  type CodecErrorCode
} from "@/lib/vault/codec";
import { deriveVaultKeys, generateDataKey, open, payloadAad, seal } from "@/lib/vault/crypto";

// All values are synthetic.

function expectCodecError(fn: () => unknown, code: CodecErrorCode): CodecError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CodecError);
  expect((caught as CodecError).code).toBe(code);
  return caught as CodecError;
}

/**
 * Structural equality that is stricter than toEqual: Decimals must be the project's class,
 * with identical digits, exponent, and sign (so -0 differs from 0); numbers compare with
 * Object.is; Dates by time value; object key order must match.
 */
function assertIdentical(actual: unknown, expected: unknown, path = "$"): void {
  if (Decimal.isDecimal(expected)) {
    const e = expected as Decimal;
    if (!(actual instanceof Decimal)) throw new Error(`${path}: expected a project Decimal`);
    const same =
      actual.toString() === e.toString() &&
      Object.is(actual.s, e.s) &&
      Object.is(actual.e, e.e) &&
      JSON.stringify(actual.d) === JSON.stringify(e.d);
    if (!same) throw new Error(`${path}: Decimal differs (${actual.toString()} vs ${e.toString()})`);
    return;
  }
  if (expected instanceof Date) {
    if (!(actual instanceof Date) || actual.getTime() !== expected.getTime()) throw new Error(`${path}: Date differs`);
    return;
  }
  if (typeof expected === "number" || typeof expected === "bigint" || typeof expected !== "object" || expected === null) {
    if (!Object.is(actual, expected)) throw new Error(`${path}: ${String(actual)} !== ${String(expected)}`);
    return;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) throw new Error(`${path}: array differs`);
    expected.forEach((item, i) => assertIdentical(actual[i], item, `${path}[${i}]`));
    return;
  }
  if (typeof actual !== "object" || actual === null || Array.isArray(actual)) throw new Error(`${path}: expected an object`);
  const expectedKeys = Object.keys(expected).filter((k) => (expected as Record<string, unknown>)[k] !== undefined);
  const actualKeys = Object.keys(actual);
  if (JSON.stringify(actualKeys) !== JSON.stringify(expectedKeys)) {
    throw new Error(`${path}: keys differ (${actualKeys.join(",")} vs ${expectedKeys.join(",")})`);
  }
  for (const key of expectedKeys) {
    assertIdentical((actual as Record<string, unknown>)[key], (expected as Record<string, unknown>)[key], `${path}.${key}`);
  }
}

function roundTrip(value: unknown): unknown {
  const bytes = encodeValue(value);
  const decoded = decodeValue(bytes);
  assertIdentical(decoded, value);
  // Encoding is stable: re-encoding the decoded value gives the same bytes.
  expect(encodeValue(decoded).equals(bytes)).toBe(true);
  return decoded;
}

/** Small deterministic PRNG (mulberry32), so a failing case can be replayed from its seed. */
function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generators(random: () => number) {
  const int = (min: number, max: number) => min + Math.floor(random() * (max - min + 1));
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)];
  const digits = (n: number) => Array.from({ length: n }, () => int(0, 9)).join("");

  const decimal = (): Decimal => {
    const kind = int(0, 9);
    if (kind === 0) return new Decimal(pick(["0", "-0", "NaN", "Infinity", "-Infinity", "1e-9000000000000000", "-9.99e+9000000000000000"]));
    const sign = random() < 0.5 ? "-" : "";
    const intPart = digits(int(1, 40)).replace(/^0+(?=\d)/, "");
    const fracPart = digits(int(0, 60));
    if (kind <= 5) return new Decimal(`${sign}${intPart}${fracPart ? `.${fracPart}` : ""}`);
    // Very large and very small magnitudes, with many significant digits.
    const exponent = pick([int(-400, 400), int(-9_000_000_000_000_000 + 100, -9_000_000_000_000_000 + 200), int(1e15, 9e15 - 100)]);
    return new Decimal(`${sign}${int(1, 9)}.${digits(int(0, 90))}e${exponent}`);
  };

  const date = (): Date => {
    const kind = int(0, 4);
    if (kind === 0) return new Date(pick([-8.64e15, 8.64e15, 0, -1, 253402300800000, -62198755200000]));
    return new Date(int(-8.64e15, 8.64e15));
  };

  const string = (): string =>
    pick([
      "",
      "synthetic",
      "$decimal",
      "$$",
      "__proto__",
      "line\nbreak \"quoted\" \\ back",
      "é́ \u{1F4B0} \u0000 \ud800",
      digits(int(1, 30))
    ]);

  const key = (): string => pick(["a", "amount", "$decimal", "$date", "$", "$$x", "__proto__", "constructor", "", "kéy", "0", "toString"]);

  const leaf = (): unknown =>
    pick([
      () => null,
      () => true,
      () => false,
      () => decimal(),
      () => date(),
      () => string(),
      () => pick([0, -0, 1.5, -1e308, 5e-324, Number.MAX_SAFE_INTEGER, NaN, Infinity, -Infinity, int(-1e9, 1e9)]),
      () => BigInt(`${random() < 0.5 ? "-" : ""}${digits(int(1, 40))}`)
    ])();

  const value = (depth: number): unknown => {
    if (depth <= 0 || random() < 0.4) return leaf();
    if (random() < 0.5) return Array.from({ length: int(0, 5) }, () => value(depth - 1));
    const out: Record<string, unknown> = {};
    for (let i = int(0, 5); i > 0; i -= 1) {
      Object.defineProperty(out, key(), { value: value(depth - 1), enumerable: true, writable: true, configurable: true });
    }
    return out;
  };

  return { decimal, date, value };
}

describe("codec round-trips exactly", () => {
  it("random Decimals: many places, huge and tiny magnitudes, -0, NaN, Infinity (2,000 cases)", () => {
    const { decimal } = generators(prng(20261128));
    for (let i = 0; i < 2000; i += 1) roundTrip({ value: decimal() });
  });

  it("Decimals with more digits than the configured precision are not rounded", () => {
    const long = `-${"9".repeat(120)}.${"0123456789".repeat(30)}1`;
    const decoded = roundTrip(new Decimal(long)) as Decimal;
    expect(decoded.toFixed()).toBe(long);
    expect(decoded.precision()).toBeGreaterThan(400);
  });

  it("negative zero stays negative", () => {
    const decoded = roundTrip(new Decimal("-0")) as Decimal;
    expect(decoded.isZero() && decoded.isNegative()).toBe(true);
    expect((roundTrip(new Decimal(0)) as Decimal).isNegative()).toBe(false);
    expect(Object.is(roundTrip(-0), -0)).toBe(true);
  });

  it("Prisma.Decimal encodes and decodes as the project's Decimal with the same value", () => {
    const value = new Prisma.Decimal("-12345678901234567890.000000000000000000123");
    const decoded = decodeValue(encodeValue({ value })) as { value: Decimal };
    expect(decoded.value).toBeInstanceOf(Decimal);
    expect(decoded.value.toFixed()).toBe(value.toFixed());
  });

  it("random Dates across the whole representable range (1,000 cases)", () => {
    const { date } = generators(prng(7));
    for (let i = 0; i < 1000; i += 1) roundTrip([date()]);
  });

  it("random nested structures with tricky keys and every supported leaf (1,000 cases)", () => {
    const { value } = generators(prng(42));
    for (let i = 0; i < 1000; i += 1) roundTrip({ root: value(5) });
  });

  it("keeps a __proto__ key as data and never touches the prototype", () => {
    const input = JSON.parse('{"__proto__": {"polluted": true}, "a": 1}') as Record<string, unknown>;
    const decoded = roundTrip(input) as Record<string, unknown>;
    expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(decoded, "__proto__")).toBe(true);
  });

  it("does not mistake user keys for tags", () => {
    roundTrip({ $decimal: "1.5" });
    roundTrip({ $date: "2024-01-02T00:00:00.000Z", other: 1 });
    roundTrip({ $$decimal: { $number: "NaN" } });
    const bytes = encodeValue({ $decimal: "1.5" });
    expect(bytes.toString("utf8")).toBe('{"$$decimal":"1.5"}');
  });

  it("writes the documented format", () => {
    const bytes = encodeValue({
      amount: new Decimal("-0.000000012345"),
      zero: new Decimal("-0"),
      at: new Date(Date.UTC(2024, 0, 2, 3, 4, 5, 6)),
      big: 12345678901234567890n,
      neg: -0,
      list: [null, true, "x", 1.25]
    });
    expect(bytes.toString("utf8")).toBe(
      '{"amount":{"$decimal":"-1.2345e-8"},"zero":{"$decimal":"-0"},"at":{"$date":"2024-01-02T03:04:05.006Z"},' +
        '"big":{"$bigint":"12345678901234567890"},"neg":{"$number":"-0"},"list":[null,true,"x",1.25]}'
    );
  });

  it("omits undefined object properties, as JSON and optional zod fields do", () => {
    const decoded = decodeValue(encodeValue({ a: 1, b: undefined })) as Record<string, unknown>;
    expect(Object.keys(decoded)).toEqual(["a"]);
  });

  it("round-trips through seal and open", () => {
    const { payloadKey } = deriveVaultKeys(generateDataKey());
    const aad = payloadAad({ table: "Transaction", column: "payload", rowId: "row_1", userId: "user_1" });
    const { value } = generators(prng(99));
    for (let i = 0; i < 50; i += 1) {
      const input = { payload: value(4) };
      const opened = open(payloadKey, seal(payloadKey, encodeValue(input), aad, { compress: i % 2 === 0 }), aad);
      assertIdentical(decodeValue(opened), input);
    }
  });
});

describe("codec refuses what it cannot round-trip", () => {
  class Custom {
    readonly x = 1;
  }
  const sparse: unknown[] = [];
  sparse[2] = 1;
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;

  it.each([
    ["top-level undefined", undefined],
    ["undefined in an array", [1, undefined]],
    ["a sparse array", sparse],
    ["a cycle", cycle],
    ["an invalid Date", new Date(Number.NaN)],
    ["a Map", new Map()],
    ["a Set", new Set()],
    ["a Buffer", Buffer.from("x")],
    ["a class instance", new Custom()],
    ["a function", { f: () => 1 }],
    ["a symbol", { s: Symbol("x") }],
    ["a symbol-keyed property", { [Symbol("x")]: 1 }],
    ["an Error", new Error("synthetic")]
  ])("%s", (_label, value) => {
    expectCodecError(() => encodeValue(value), "UNSUPPORTED_VALUE");
  });

  it("nesting deep enough to exhaust the stack", () => {
    let deep: unknown = 1;
    for (let i = 0; i < 200_000; i += 1) deep = [deep];
    expectCodecError(() => encodeValue(deep), "UNSUPPORTED_VALUE");
    const bytes = Buffer.from(`${"[".repeat(200_000)}1${"]".repeat(200_000)}`);
    expect(() => decodeValue(bytes)).toThrow(CodecError);
  });

  it("allows the same object twice when it is not a cycle", () => {
    const shared = { a: new Decimal("1.1") };
    roundTrip({ x: shared, y: shared, z: [shared, shared] });
  });
});

describe("codec rejects malformed bytes", () => {
  it.each([
    ["invalid UTF-8", Buffer.from([0x7b, 0xff, 0x7d])],
    ["invalid JSON", Buffer.from("{")],
    ["an unknown tag", Buffer.from('{"$money":"1"}')],
    ["a tag with extra keys", Buffer.from('{"$decimal":"1","x":1}')],
    ["a non-string tag value", Buffer.from('{"$decimal":1}')],
    ["a bad decimal", Buffer.from('{"$decimal":"1.2.3"}')],
    ["a bad date", Buffer.from('{"$date":"yesterday"}')],
    ["a bad bigint", Buffer.from('{"$bigint":"1e3"}')],
    ["a bad special number", Buffer.from('{"$number":"1"}')],
    ["an inherited special-number name", Buffer.from('{"$number":"constructor"}')]
  ])("%s", (_label, bytes) => {
    expectCodecError(() => decodeValue(bytes), "MALFORMED");
  });
});

describe("definePayloadCodec", () => {
  const legSchema = z.object({ quantity: zFiniteDecimal, price: zFiniteDecimal.nullable() });
  const transactionSchema = z.object({
    amount: zFiniteDecimal,
    fxRate: zDecimal.optional(),
    tradeDate: z.date(),
    description: z.string().nullable(),
    kind: z.enum(["BUY", "SELL"]),
    legs: z.array(legSchema)
  });
  type SyntheticTransaction = z.infer<typeof transactionSchema>;
  const codec = definePayloadCodec<SyntheticTransaction>("syntheticTransaction", transactionSchema);

  const sample: SyntheticTransaction = {
    amount: new Decimal("-1234.567890123456789"),
    tradeDate: new Date(Date.UTC(2024, 1, 29)),
    description: null,
    kind: "BUY",
    legs: [
      { quantity: new Decimal("0.00000001"), price: new Decimal("99999999999.99999999") },
      { quantity: new Decimal("-0"), price: null }
    ]
  };

  it("round-trips a typed payload exactly", () => {
    const decoded = codec.decode(codec.encode(sample));
    assertIdentical(decoded, sample);
    expect(codec.name).toBe("syntheticTransaction");
  });

  it("refuses to encode a value that does not match the schema, without echoing values", () => {
    const canary = "CANARY-synthetic-4471";
    const error = expectCodecError(
      () => codec.encode({ ...sample, kind: canary as "BUY", amount: new Decimal("Infinity") }),
      "SCHEMA_MISMATCH"
    );
    expect(error.payload).toBe("syntheticTransaction");
    expect(error.issueCodes).toEqual(expect.arrayContaining(["invalid_enum_value", "custom"]));
    const rendered = `${error.message} ${JSON.stringify(error)} ${error.stack ?? ""}`;
    expect(rendered).not.toContain(canary);
    expect(rendered).not.toContain("Infinity");
    expect(error.cause).toBeUndefined();
  });

  it("refuses to decode bytes that do not match the schema", () => {
    const bytes = encodeValue({ ...sample, legs: [{ quantity: "1.5" }] });
    const error = expectCodecError(() => codec.decode(bytes), "SCHEMA_MISMATCH");
    expect(error.message).not.toContain("1.5");
  });

  it("names the payload on malformed bytes", () => {
    const error = expectCodecError(() => codec.decode(Buffer.from("not json")), "MALFORMED");
    expect(error.payload).toBe("syntheticTransaction");
    expect(error.message).toContain("syntheticTransaction");
  });

  it("accepts Prisma.Decimal on encode", () => {
    const decoded = codec.decode(codec.encode({ ...sample, amount: new Prisma.Decimal("5.25") as unknown as Decimal }));
    expect(decoded.amount).toBeInstanceOf(Decimal);
    expect(decoded.amount.toString()).toBe("5.25");
  });

  it("requires an identifier as the payload name", () => {
    expect(() => definePayloadCodec("bad name", z.string())).toThrow(TypeError);
  });

  it("rejects a schema whose transform changes the type at compile time", () => {
    const misuse = () => {
      // @ts-expect-error input and output types differ
      definePayloadCodec<number>("transformed", z.string().transform((s) => s.length));
    };
    expect(typeof misuse).toBe("function");
  });
});
