import { NextResponse } from "next/server";
import { jsonError } from "@/lib/api/response";
import { log, safeError } from "@/lib/log";
import { prisma } from "@/lib/prisma";
import { signOutEverywhere } from "@/lib/security/accounts";
import { requireApiSession } from "@/lib/security/auth";
import { clearSession, noStore } from "@/lib/security/session";

/** Sign out everywhere: bumps the session epoch, so every session cookie stops working. */
export async function POST() {
  try {
    const { user } = await requireApiSession();
    await signOutEverywhere(prisma, user.id);
    const response = noStore(NextResponse.json({ ok: true }));
    clearSession(response);
    log.event("auth.signed_out_everywhere", { userId: user.id });
    return response;
  } catch (error) {
    log.error("auth.sign_out_everywhere_failed", { error: safeError(error) });
    return noStore(jsonError(error));
  }
}
