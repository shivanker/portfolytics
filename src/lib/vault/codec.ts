/**
 * Payload codec: turns a typed value into the bytes `seal` encrypts, and back, without losing
 * anything the ledger depends on. Each private payload type gets a codec from
 * `definePayloadCodec(name, schema)`; the zod schema is checked on both encode and decode, so
 * nothing is written that could not be read back as the same type.
 *
 * ## Format (UTF-8 JSON with tagged values)
 *
 * Plain JSON carries strings, booleans, `null`, finite numbers other than -0, arrays, and
 * plain objects. Everything else that the codec supports is written as a single-key tagged
 * object:
 *
 *   Decimal (decimal.js, including Prisma.Decimal)  {"$decimal": "<toString()>"}
 *       Negative zero is written "-0"; NaN and +/-Infinity as decimal.js spells them. The
 *       constructor does not round to the configured precision, so every digit survives.
 *   Date                                             {"$date": "<toISOString()>"}
 *   bigint                                           {"$bigint": "<base-10 digits>"}
 *   number -0, NaN, Infinity, -Infinity              {"$number": "-0" | "NaN" | ...}
 *
 * An object key that starts with "$" is escaped by doubling the "$" ("$x" is written "$$x"),
 * so user data can never be mistaken for a tag. On decode, an object whose key starts with a
 * single "$" must be exactly one known tag.
 *
 * Refused (throws `CodecError("UNSUPPORTED_VALUE")`): `undefined` at the top level or in an
 * array (JSON would turn it into null), functions, symbols, symbol-keyed properties, sparse
 * arrays, cycles, invalid dates, and any object that is not a plain object, array, Date, or
 * Decimal (Map, Set, Buffer, class instances). An object property whose value is
 * `undefined` is omitted, matching JSON and optional fields in zod.
 *
 * Decoded Decimals are instances of the project's `Decimal` (`src/lib/decimal.ts`).
 *
 * The format has no version prefix. A future binary format can be told apart by its first
 * byte, because JSON text never starts with a byte below 0x20 other than whitespace.
 *
 * Errors carry a fixed message, the payload name (a constant from code), and zod issue codes.
 * They never carry values, object keys from the data, or the underlying ZodError.
 */
import type { z, ZodTypeDef } from "zod";
import { z as zod } from "zod";
import { Decimal } from "@/lib/decimal";

export type CodecErrorCode = "UNSUPPORTED_VALUE" | "MALFORMED" | "SCHEMA_MISMATCH";

export class CodecError extends Error {
  readonly code: CodecErrorCode;
  /** The payload type's name, from `definePayloadCodec`; empty for the untyped functions. */
  readonly payload: string;
  /** zod issue codes for SCHEMA_MISMATCH (for example "invalid_type"); never values. */
  readonly issueCodes: readonly string[];

  constructor(code: CodecErrorCode, payload = "", issueCodes: readonly string[] = []) {
    const subject = payload ? `Payload "${payload}"` : "Payload";
    const messages: Record<CodecErrorCode, string> = {
      UNSUPPORTED_VALUE: `${subject} contains a value the codec cannot encode`,
      MALFORMED: `${subject} bytes are not a valid codec encoding`,
      SCHEMA_MISMATCH: `${subject} does not match its schema`
    };
    super(messages[code]);
    this.name = "CodecError";
    this.code = code;
    this.payload = payload;
    this.issueCodes = Object.freeze([...issueCodes]);
  }
}

/** Values the codec round-trips exactly. */
export type CodecValue =
  | null
  | boolean
  | number
  | string
  | bigint
  | Decimal
  | Date
  | readonly CodecValue[]
  | { readonly [key: string]: CodecValue | undefined };

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const TAG_DECIMAL = "$decimal";
const TAG_DATE = "$date";
const TAG_BIGINT = "$bigint";
const TAG_NUMBER = "$number";
const SPECIAL_NUMBERS: Record<string, number> = { "-0": -0, NaN: Number.NaN, Infinity: Infinity, "-Infinity": -Infinity };

function unsupported(): never {
  throw new CodecError("UNSUPPORTED_VALUE");
}

function malformed(): never {
  throw new CodecError("MALFORMED");
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function defineKey(target: Record<string, unknown>, key: string, value: unknown): void {
  // defineProperty, not assignment: a "__proto__" key must stay an own data property.
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function decimalToTagged(value: Decimal): Json {
  const text = value.isZero() && value.isNegative() ? "-0" : value.toString();
  return { [TAG_DECIMAL]: text };
}

function toJson(value: unknown, ancestors: Set<object>): Json {
  switch (typeof value) {
    case "string":
    case "boolean":
      return value;
    case "number":
      if (Number.isFinite(value) && !Object.is(value, -0)) return value;
      return { [TAG_NUMBER]: Object.is(value, -0) ? "-0" : String(value) };
    case "bigint":
      return { [TAG_BIGINT]: value.toString(10) };
    case "object":
      break;
    default:
      return unsupported();
  }
  if (value === null) return null;
  if (Decimal.isDecimal(value)) return decimalToTagged(value as Decimal);
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) unsupported();
    return { [TAG_DATE]: value.toISOString() };
  }
  if (ancestors.has(value)) unsupported();
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const out: Json[] = [];
      for (let i = 0; i < value.length; i += 1) {
        if (!(i in value) || value[i] === undefined) unsupported();
        out.push(toJson(value[i], ancestors));
      }
      return out;
    }
    if (!isPlainObject(value) || Object.getOwnPropertySymbols(value).length > 0) unsupported();
    const out: { [key: string]: Json } = {};
    for (const key of Object.keys(value)) {
      const child = (value as Record<string, unknown>)[key];
      if (child === undefined) continue;
      defineKey(out, key.startsWith("$") ? `$${key}` : key, toJson(child, ancestors));
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

function tagText(record: Record<string, Json>, tag: string): string {
  const text = record[tag];
  if (typeof text !== "string") malformed();
  return text;
}

function fromTagged(record: Record<string, Json>, key: string): CodecValue {
  switch (key) {
    case TAG_DECIMAL: {
      const text = tagText(record, key);
      try {
        return new Decimal(text);
      } catch {
        return malformed();
      }
    }
    case TAG_DATE: {
      const date = new Date(tagText(record, key));
      if (Number.isNaN(date.getTime())) malformed();
      return date;
    }
    case TAG_BIGINT: {
      const text = tagText(record, key);
      if (!/^-?\d+$/.test(text)) malformed();
      return BigInt(text);
    }
    case TAG_NUMBER: {
      const text = tagText(record, key);
      if (!Object.prototype.hasOwnProperty.call(SPECIAL_NUMBERS, text)) malformed();
      return SPECIAL_NUMBERS[text];
    }
    default:
      return malformed();
  }
}

function fromJson(value: Json): CodecValue {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(fromJson);
  const keys = Object.keys(value);
  let tag: string | null = null;
  for (const key of keys) {
    if (key.charCodeAt(0) === 36 /* $ */ && key.charCodeAt(1) !== 36) {
      tag = key;
      break;
    }
  }
  if (tag !== null) {
    if (keys.length !== 1) malformed();
    return fromTagged(value, tag);
  }
  const out: Record<string, CodecValue> = {};
  for (const key of keys) {
    const name = key.charCodeAt(0) === 36 ? key.slice(1) : key;
    const child = fromJson(value[key]);
    // Plain assignment is fast; "__proto__" must stay an own data property.
    if (name === "__proto__") defineKey(out, name, child);
    else out[name] = child;
  }
  return out;
}

/** Encodes any supported value to UTF-8 JSON bytes. Prefer a typed `definePayloadCodec`. */
export function encodeValue(value: unknown): Buffer {
  if (value === undefined) unsupported();
  let json: Json;
  try {
    json = toJson(value, new Set());
  } catch (error) {
    // Nesting deep enough to exhaust the stack is refused like any other unsupported value.
    if (error instanceof RangeError) unsupported();
    throw error;
  }
  return Buffer.from(JSON.stringify(json), "utf8");
}

// Stateless; reused so each decode does not construct one.
const UTF8 = new TextDecoder("utf-8", { fatal: true });

/** Decodes bytes made by `encodeValue`. Prefer a typed `definePayloadCodec`. */
export function decodeValue(bytes: Uint8Array): CodecValue {
  if (!(bytes instanceof Uint8Array)) malformed();
  let parsed: Json;
  try {
    parsed = JSON.parse(UTF8.decode(bytes)) as Json;
  } catch {
    return malformed();
  }
  try {
    return fromJson(parsed);
  } catch (error) {
    if (error instanceof RangeError) malformed();
    throw error;
  }
}

export interface PayloadCodec<T> {
  readonly name: string;
  /** Validates `value` against the schema, then encodes the validated value. */
  encode(value: T): Buffer;
  /** Decodes, then validates against the schema. */
  decode(bytes: Uint8Array): T;
}

export interface PayloadCodecOptions<T> {
  /**
   * A hand-written check, for payloads decoded many times per request (the ledger), that
   * accepts a decoded value only when the schema would accept it unchanged. Decode returns a
   * value it accepts as is and sends anything else through the schema, which then throws the
   * usual error, so the check may be stricter than the schema but never looser. A test must
   * show it agrees with the schema (see the transaction payload's).
   */
  readonly accept?: (value: unknown) => value is T;
}

/**
 * A codec for one payload type. The schema's input and output types must be the same `T`
 * (no transforms that change the type), so that whatever `encode` writes, `decode` reads back
 * as the same `T`. Use `zDecimal`/`zFiniteDecimal` and `z.date()` for exact values.
 */
export function definePayloadCodec<T>(name: string, schema: z.ZodType<T, ZodTypeDef, T>, options: PayloadCodecOptions<T> = {}): PayloadCodec<T> {
  if (!/^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(name)) throw new TypeError("Payload codec name must be an identifier");
  const check = (value: unknown): T => {
    const result = schema.safeParse(value);
    if (!result.success) {
      throw new CodecError("SCHEMA_MISMATCH", name, result.error.issues.map((issue) => issue.code));
    }
    return result.data;
  };
  const rethrowNamed = (error: unknown): never => {
    if (error instanceof CodecError && error.payload === "") throw new CodecError(error.code, name, error.issueCodes);
    throw error;
  };
  return Object.freeze({
    name,
    encode(value: T): Buffer {
      const valid = check(value);
      try {
        return encodeValue(valid);
      } catch (error) {
        return rethrowNamed(error);
      }
    },
    decode(bytes: Uint8Array): T {
      let decoded: CodecValue;
      try {
        decoded = decodeValue(bytes);
      } catch (error) {
        return rethrowNamed(error);
      }
      if (options.accept?.(decoded)) return decoded as T;
      return check(decoded);
    }
  });
}

/**
 * zod schema for any decimal.js value (the project's Decimal or Prisma.Decimal). Decoded
 * payloads always hold the project's Decimal.
 */
export const zDecimal: z.ZodType<Decimal, ZodTypeDef, Decimal> = zod.custom<Decimal>(
  (value) => Decimal.isDecimal(value),
  { message: "Expected a Decimal" }
);

/** As `zDecimal`, but rejects NaN and +/-Infinity. Use for money and quantities. */
export const zFiniteDecimal: z.ZodType<Decimal, ZodTypeDef, Decimal> = zod.custom<Decimal>(
  (value) => Decimal.isDecimal(value) && (value as Decimal).isFinite(),
  { message: "Expected a finite Decimal" }
);
