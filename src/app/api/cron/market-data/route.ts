import { NextResponse } from "next/server";
import { isAuthorizedCronRequest } from "@/lib/api/cron-auth";
import { noStoreJson } from "@/lib/api/response";
import { env } from "@/lib/env";
import { runScheduledMarketData, summarizeRun } from "@/lib/market-data/jobs";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

/**
 * The scheduled market-data refresh, for a platform cron: `GET` with
 * `Authorization: Bearer $CRON_SECRET`. Prunes retained fetch bodies, then resolves due links,
 * fills FX gaps, and fetches due listings (stalest first) until its time budget is spent.
 * Safe to call repeatedly; a call after a PARTIAL one continues with what is still due.
 *
 * Touches shared reference data only and rebuilds no one's valuation. Answers counts and
 * statuses, never symbols, user ids, or provider messages.
 */
export async function GET(request: Request) {
  if (!env.CRON_SECRET) return NextResponse.json({ error: "Cron is not configured" }, { status: 503 });
  if (!isAuthorizedCronRequest(request, env.CRON_SECRET)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const started = Date.now();
  try {
    const { pruned, refresh } = await runScheduledMarketData({ prisma });
    return noStoreJson({ pruned, refresh: summarizeRun(refresh), durationMs: Date.now() - started });
  } catch {
    return NextResponse.json({ error: "Market-data refresh failed" }, { status: 500 });
  }
}
