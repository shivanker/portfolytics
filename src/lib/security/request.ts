/**
 * Request parsing for the auth routes: JSON only, small bodies, validated by a zod schema.
 * Validation failures name the field, never echo the value (passwords and codes pass here).
 */
import type { z } from "zod";
import { readTextBody, requireJsonContentType } from "@/lib/api/request-body";

const MAX_AUTH_BODY_BYTES = 16 * 1024;

function badRequest(message: string): Error {
  return Object.assign(new Error(message), { status: 400 });
}

export async function readAuthJson<T extends z.ZodTypeAny>(request: Request, schema: T): Promise<z.infer<T>> {
  requireJsonContentType(request);
  const text = await readTextBody(request, MAX_AUTH_BODY_BYTES);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw badRequest("Request body must be JSON");
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join(".");
    throw badRequest(field ? `Invalid or missing field: ${field}` : "Invalid request");
  }
  return parsed.data;
}
