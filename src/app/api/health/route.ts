import { noStoreJson } from "@/lib/api/response";
import { log, safeError } from "@/lib/log";
import { prisma } from "@/lib/prisma";

/**
 * Unauthenticated liveness check with one database round trip. A database failure answers 503
 * with a fixed body and a redacted log line; the error never reaches the response or the log
 * (a driver error can carry connection details).
 */
export async function GET() {
  try {
    await prisma.$queryRaw`select 1`;
    return noStoreJson({ ok: true, service: "portfolytics" });
  } catch (error) {
    log.error("health.failed", { error: safeError(error) });
    return noStoreJson({ ok: false, service: "portfolytics" }, { status: 503 });
  }
}
