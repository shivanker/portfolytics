/**
 * A zod schema for plain JSON values (what a Postgres `jsonb` column held), so payloads that
 * used to be JSON columns keep exactly the same content when sealed.
 */
import { z } from "zod";

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

// The union is built once: a getter that built it inside `z.lazy` would rebuild six schemas at
// every node of every value parsed (it dominated large imports). Same schema, same results.
export const zJson: z.ZodType<JsonValue, JsonValue> = z.lazy(() => JSON_VALUE);
const JSON_VALUE: z.ZodType<JsonValue, JsonValue> = z.union([z.string(), z.number().finite(), z.boolean(), z.null(), z.array(zJson), z.record(z.string(), zJson)]);

/** Exactly what storing a value in a JSON column and reading it back gave. */
export function asJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

/**
 * True when `value` is plain JSON that `zJson` accepts unchanged: strings, finite numbers,
 * booleans, null, dense arrays, and plain objects (no class instances, no own `__proto__`
 * key) of those. Stricter than `zJson` where they differ; used by fast payload checks, which
 * fall back to the schema.
 */
export function isPlainJson(value: unknown, depth = 0): value is JsonValue {
  if (depth > 64) return false;
  switch (typeof value) {
    case "string":
    case "boolean":
      return true;
    case "number":
      return Number.isFinite(value);
    case "object": {
      if (value === null) return true;
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i += 1) if (!(i in value) || !isPlainJson(value[i], depth + 1)) return false;
        return true;
      }
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) return false;
      for (const key of Object.keys(value)) {
        // An own "__proto__" key (JSON.parse makes one) is dropped by zod, so it is not
        // accepted unchanged; refuse it and let the schema decide.
        if (key === "__proto__") return false;
        if (!isPlainJson((value as Record<string, unknown>)[key], depth + 1)) return false;
      }
      return true;
    }
    default:
      return false;
  }
}
