/**
 * A zod schema for plain JSON values (what a Postgres `jsonb` column held), so payloads that
 * used to be JSON columns keep exactly the same content when sealed.
 */
import { z } from "zod";

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export const zJson: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([z.string(), z.number().finite(), z.boolean(), z.null(), z.array(zJson), z.record(zJson)])
);

/** Exactly what storing a value in a JSON column and reading it back gave. */
export function asJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}
