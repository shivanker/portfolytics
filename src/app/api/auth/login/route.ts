import { NextResponse } from "next/server";
import { z } from "zod";
import { jsonError } from "@/lib/api/response";
import { log, safeError } from "@/lib/log";
import { prisma } from "@/lib/prisma";
import { signIn } from "@/lib/security/accounts";
import { PASSWORD_MAX_LENGTH } from "@/lib/security/ceremony";
import { readAuthJson } from "@/lib/security/request";
import { busyResponse, issueSession, noStore, readKnownDevice } from "@/lib/security/session";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  email: z.string().min(1).max(320),
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH)
});

/** Sign-in: verifies the password, unwraps the data key, and sets the session cookie. */
export async function POST(request: Request) {
  try {
    const input = await readAuthJson(request, bodySchema);
    const outcome = await signIn(prisma, { ...input, knownDevice: await readKnownDevice(request) });
    switch (outcome.kind) {
      case "ok": {
        const response = noStore(NextResponse.json({ ok: true }));
        await issueSession(prisma, response, outcome.user, outcome.dataKey);
        outcome.dataKey.fill(0);
        log.event("auth.sign_in", {
          outcome: "ok",
          userId: outcome.user.id,
          knownDevice: outcome.lane === "known-device",
          rewrapped: outcome.rewrapped
        });
        return response;
      }
      case "invalid":
        log.event("auth.sign_in", { outcome: outcome.userId ? "wrong_password" : "unknown_email", userId: outcome.userId });
        return noStore(NextResponse.json({ error: "Invalid email or password" }, { status: 401 }));
      case "busy":
        log.warn("auth.scrypt_busy", { operation: "sign_in" });
        return busyResponse(outcome.retryAfterSeconds);
      case "throttled":
        log.warn("auth.sign_in", { outcome: "throttled", userId: outcome.userId });
        return noStore(
          NextResponse.json(
            {
              error: `Too many failed sign-ins for this account. Try again in ${outcome.retryAfterSeconds} seconds, or use your recovery code.`,
              retryAfterSeconds: outcome.retryAfterSeconds
            },
            { status: 429, headers: { "Retry-After": String(outcome.retryAfterSeconds) } }
          )
        );
    }
  } catch (error) {
    log.error("auth.sign_in_failed", { error: safeError(error) });
    return noStore(jsonError(error));
  }
}
