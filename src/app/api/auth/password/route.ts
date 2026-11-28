import { NextResponse } from "next/server";
import { z } from "zod";
import { jsonError } from "@/lib/api/response";
import { log, safeError } from "@/lib/log";
import { prisma } from "@/lib/prisma";
import { changePassword } from "@/lib/security/accounts";
import { requireApiSession } from "@/lib/security/auth";
import { PASSWORD_MAX_LENGTH } from "@/lib/security/ceremony";
import { readAuthJson } from "@/lib/security/request";
import { busyResponse, issueSession, noStore } from "@/lib/security/session";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
  newPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH)
});

function fail(status: number, error: string, headers?: Record<string, string>) {
  return noStore(NextResponse.json({ error }, { status, headers }));
}

/**
 * Password change: re-checks the current password, re-wraps the same data key under the new
 * one, and bumps the session epoch (other sessions end). This browser gets a fresh cookie.
 */
export async function POST(request: Request) {
  try {
    const { user } = await requireApiSession();
    const input = await readAuthJson(request, bodySchema);
    const outcome = await changePassword(prisma, { userId: user.id, epoch: user.sessionEpoch }, input);
    switch (outcome.kind) {
      case "ok": {
        const response = noStore(NextResponse.json({ ok: true }));
        await issueSession(prisma, response, outcome.user, outcome.dataKey);
        outcome.dataKey.fill(0);
        log.event("auth.password_changed", { outcome: "ok", userId: user.id });
        return response;
      }
      case "busy":
        log.warn("auth.scrypt_busy", { operation: "password_change" });
        return busyResponse(outcome.retryAfterSeconds);
      case "invalid":
        log.event("auth.password_changed", { outcome: "wrong_password", userId: user.id });
        return fail(400, "Your current password is not correct.");
      case "weak_password":
        return fail(400, outcome.message);
      case "throttled":
        log.warn("auth.password_changed", { outcome: "throttled", userId: user.id });
        return fail(429, `Too many failed attempts. Try again in ${outcome.retryAfterSeconds} seconds.`, {
          "Retry-After": String(outcome.retryAfterSeconds)
        });
      case "signed_out":
        return fail(401, "Unauthorized");
      case "conflict":
        return fail(409, "Your password changed elsewhere. Sign in again.");
    }
  } catch (error) {
    log.error("auth.password_change_failed", { error: safeError(error) });
    return noStore(jsonError(error));
  }
}
