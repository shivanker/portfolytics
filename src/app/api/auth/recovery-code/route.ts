import { NextResponse } from "next/server";
import { z } from "zod";
import { jsonError } from "@/lib/api/response";
import { log, safeError } from "@/lib/log";
import { prisma } from "@/lib/prisma";
import { reissueRecoveryCode } from "@/lib/security/accounts";
import { requireApiSession } from "@/lib/security/auth";
import { PASSWORD_MAX_LENGTH } from "@/lib/security/ceremony";
import { readAuthJson } from "@/lib/security/request";
import { busyResponse, noStore } from "@/lib/security/session";

export const dynamic = "force-dynamic";

const bodySchema = z.object({ currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH) });

function fail(status: number, error: string, headers?: Record<string, string>) {
  return noStore(NextResponse.json({ error }, { status, headers }));
}

/**
 * A new recovery code for the signed-in user (Settings): re-checks the current password,
 * re-wraps the data key under a new code, and returns the code once in the body (never stored,
 * never logged). The old code stops working; sessions and the password are unchanged.
 */
export async function POST(request: Request) {
  try {
    const { user } = await requireApiSession();
    const input = await readAuthJson(request, bodySchema);
    const outcome = await reissueRecoveryCode(prisma, { userId: user.id, epoch: user.sessionEpoch }, input);
    switch (outcome.kind) {
      case "ok":
        log.event("auth.recovery_code_reissued", { outcome: "ok", userId: user.id });
        return noStore(NextResponse.json({ recoveryCode: outcome.recoveryCode }));
      case "invalid":
        log.event("auth.recovery_code_reissued", { outcome: "wrong_password", userId: user.id });
        return fail(400, "Your current password is not correct.");
      case "throttled":
        log.warn("auth.recovery_code_reissued", { outcome: "throttled", userId: user.id });
        return fail(429, `Too many failed attempts. Try again in ${outcome.retryAfterSeconds} seconds.`, { "Retry-After": String(outcome.retryAfterSeconds) });
      case "busy":
        log.warn("auth.scrypt_busy", { operation: "recovery_code" });
        return busyResponse(outcome.retryAfterSeconds);
      case "signed_out":
        return fail(401, "Unauthorized");
      case "conflict":
        return fail(409, "Your recovery code changed elsewhere. Reload the page and try again.");
    }
  } catch (error) {
    log.error("auth.recovery_code_failed", { error: safeError(error) });
    return noStore(jsonError(error));
  }
}
