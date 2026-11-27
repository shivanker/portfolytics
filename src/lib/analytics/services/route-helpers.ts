/**
 * Request parsing for the analytics routes: a bounded JSON body validated by zod. Failures are
 * 400/413/415 with messages safe to show; nothing internal reaches the response.
 */
import type { ZodType, ZodTypeDef } from "zod";
import { readTextBody, requireJsonContentType } from "@/lib/api/request-body";

const MAX_BODY_BYTES = 4096;

export async function readJsonBody<T>(request: Request, schema: ZodType<T, ZodTypeDef, unknown>): Promise<T> {
  requireJsonContentType(request);
  const text = await readTextBody(request, MAX_BODY_BYTES);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw Object.assign(new Error("Request body must be valid JSON"), { status: 400 });
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    const message = result.error.issues[0]?.message ?? "Invalid request";
    throw Object.assign(new Error(message), { status: 400 });
  }
  return result.data;
}
