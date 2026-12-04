"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import type { TrustSummary } from "@/lib/analytics/types";

type Valuation = TrustSummary["valuation"];

/**
 * Polls `GET /api/analytics/status` (TECH_PLAN 7.4; returns TrustSummary["valuation"])
 * while a build started by another request is running (state UPDATING), and refreshes the
 * page once its run is current. Nothing builds in the background, so a missing or stale
 * valuation is not polled for; the page's automatic update (or Update now) builds it. Stops
 * quietly if the route is missing or the session ends. Renders nothing.
 */
export function ValuationStatusPoller({ valuation, intervalMs = 20_000 }: { valuation: Pick<Valuation, "state" | "runId" | "builtAt"> | null; intervalMs?: number }) {
  const router = useRouter();
  const seen = useRef({ runId: valuation?.runId ?? null, builtAt: valuation?.builtAt ?? null });
  const active = valuation !== null && valuation.state === "UPDATING";

  useEffect(() => {
    if (!active) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const response = await fetch("/api/analytics/status", { cache: "no-store" });
        if (stopped) return;
        if (response.status === 404 || response.status === 401 || response.status === 403) return; // nothing to poll
        if (response.ok) {
          const next = (await response.json()) as Valuation;
          const changed = next.runId !== seen.current.runId || next.builtAt !== seen.current.builtAt;
          if ((next.state === "CURRENT" || next.state === "STALE") && changed) {
            seen.current = { runId: next.runId, builtAt: next.builtAt };
            router.refresh();
            return;
          }
        }
      } catch {
        /* transient; try again */
      }
      if (!stopped) timer = setTimeout(poll, intervalMs);
    }
    timer = setTimeout(poll, intervalMs);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [active, intervalMs, router]);

  return null;
}
