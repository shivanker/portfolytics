import { NextResponse } from "next/server";
import { z } from "zod";
import { jsonError } from "@/lib/api/response";
import { log, safeError } from "@/lib/log";
import { prisma } from "@/lib/prisma";
import { signUp } from "@/lib/security/accounts";
import { PASSWORD_MAX_LENGTH } from "@/lib/security/ceremony";
import { signUpPolicy } from "@/lib/security/config";
import { readAuthJson } from "@/lib/security/request";
import { busyResponse, issueSession, noStore } from "@/lib/security/session";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  email: z.string().min(1).max(320),
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
  inviteCode: z.string().max(256).optional()
});

function refuse(status: number, error: string) {
  return noStore(NextResponse.json({ error }, { status }));
}

/**
 * Sign-up, gated by SIGNUP_MODE. Creates every key, signs the new user in, and returns the
 * recovery code in the response body (never stored, never logged) for the one-time screen.
 */
export async function POST(request: Request) {
  try {
    const input = await readAuthJson(request, bodySchema);
    const outcome = await signUp(prisma, input, signUpPolicy());
    switch (outcome.kind) {
      case "ok": {
        const response = noStore(NextResponse.json({ recoveryCode: outcome.recoveryCode }, { status: 201 }));
        await issueSession(prisma, response, outcome.user, outcome.dataKey);
        outcome.dataKey.fill(0);
        log.event("auth.sign_up", { outcome: "ok", userId: outcome.user.id });
        return response;
      }
      case "busy":
        log.warn("auth.scrypt_busy", { operation: "sign_up" });
        return busyResponse(outcome.retryAfterSeconds);
      case "closed":
        log.event("auth.sign_up", { outcome: "closed" });
        return refuse(403, "Sign-up is closed.");
      case "bad_invite":
        log.event("auth.sign_up", { outcome: "bad_invite" });
        return refuse(403, "That invite code is not valid.");
      case "invalid_email":
        return refuse(400, "Enter a valid email address.");
      case "weak_password":
        return refuse(400, outcome.message);
      case "email_taken":
        log.event("auth.sign_up", { outcome: "email_taken" });
        return refuse(409, "An account with this email already exists.");
    }
  } catch (error) {
    log.error("auth.sign_up_failed", { error: safeError(error) });
    return noStore(jsonError(error));
  }
}
