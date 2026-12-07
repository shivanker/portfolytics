import { NextResponse } from "next/server";
import { z } from "zod";
import { jsonError } from "@/lib/api/response";
import { log, safeError } from "@/lib/log";
import { prisma } from "@/lib/prisma";
import { DEBUG_DEFAULT_MINUTES, DEBUG_MAX_MINUTES, setDebugWindow } from "@/lib/security/accounts";
import { requireApiSession } from "@/lib/security/auth";
import { refuseMovedWrite } from "@/lib/security/move-lock";
import { readAuthJson } from "@/lib/security/request";
import { noStore } from "@/lib/security/session";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  enabled: z.boolean(),
  minutes: z.number().int().min(1).max(DEBUG_MAX_MINUTES).optional()
});

/**
 * The time-boxed debug switch (docs/PRIVACY_MODEL.md "Debug mode"): the signed-in user opens
 * detailed logging for their own requests for 30 minutes by default, or closes it.
 */
export async function POST(request: Request) {
  try {
    const { user, context } = await requireApiSession();
    refuseMovedWrite(context);
    const input = await readAuthJson(request, bodySchema);
    const until = await setDebugWindow(prisma, context, input.enabled ? (input.minutes ?? DEBUG_DEFAULT_MINUTES) : null);
    log.event("auth.debug_switch", { enabled: input.enabled, userId: user.id, durationMs: until ? until.getTime() - Date.now() : null });
    return noStore(NextResponse.json({ debugUntil: until?.toISOString() ?? null }));
  } catch (error) {
    log.error("auth.debug_switch_failed", { error: safeError(error) });
    return noStore(jsonError(error));
  }
}
