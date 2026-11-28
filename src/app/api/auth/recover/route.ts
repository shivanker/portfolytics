import { NextResponse } from "next/server";
import { z } from "zod";
import { jsonError } from "@/lib/api/response";
import { log, safeError } from "@/lib/log";
import { prisma } from "@/lib/prisma";
import { recoverAccount } from "@/lib/security/accounts";
import { PASSWORD_MAX_LENGTH } from "@/lib/security/ceremony";
import { readAuthJson } from "@/lib/security/request";
import { busyResponse, issueSession, noStore } from "@/lib/security/session";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  email: z.string().min(1).max(320),
  recoveryCode: z.string().min(1).max(256),
  newPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH)
});

/**
 * Recovery: the recovery code unwraps the data key, which is re-wrapped under the new password
 * and a newly issued recovery code (returned once in the body). Ends every other session and
 * signs this browser in.
 */
export async function POST(request: Request) {
  try {
    const input = await readAuthJson(request, bodySchema);
    const outcome = await recoverAccount(prisma, input);
    switch (outcome.kind) {
      case "ok": {
        const response = noStore(NextResponse.json({ recoveryCode: outcome.recoveryCode }));
        await issueSession(prisma, response, outcome.user, outcome.dataKey);
        outcome.dataKey.fill(0);
        log.event("auth.recovered", { outcome: "ok", userId: outcome.user.id });
        return response;
      }
      case "busy":
        log.warn("auth.scrypt_busy", { operation: "recover" });
        return busyResponse(outcome.retryAfterSeconds);
      case "invalid":
        log.event("auth.recovered", { outcome: "invalid", userId: outcome.userId });
        return noStore(NextResponse.json({ error: "That email and recovery code do not match." }, { status: 401 }));
      case "weak_password":
        return noStore(NextResponse.json({ error: outcome.message }, { status: 400 }));
      case "conflict":
        return noStore(NextResponse.json({ error: "The account changed while recovering. Try again." }, { status: 409 }));
    }
  } catch (error) {
    log.error("auth.recover_failed", { error: safeError(error) });
    return noStore(jsonError(error));
  }
}
