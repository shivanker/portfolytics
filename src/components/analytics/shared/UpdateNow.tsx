"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { TrustSummary } from "@/lib/analytics/types";

type Valuation = Pick<TrustSummary["valuation"], "state" | "runId" | "builtAt">;

/** Polling cadence after an update request: quick at first, then slower for long builds. */
export const UPDATE_POLL_MS = 3_000;
export const UPDATE_SLOW_POLL_MS = 20_000;
export const UPDATE_SLOW_AFTER_MS = 5 * 60_000;

/** Whether the "Update now" action belongs on the page: never while current or already updating. */
export function canUpdateNow(valuation: Pick<Valuation, "state"> | null): boolean {
  return valuation === null || valuation.state === "NOT_BUILT" || valuation.state === "STALE" || valuation.state === "FAILED";
}

/**
 * One status observation after an update was requested: `done` once a different run (or the
 * same run rebuilt) is active, `failed` when a build failed after the request, else `waiting`.
 * A FAILED state that was already showing before the request only counts once a build has been
 * seen running, since the queued job may not have started yet.
 */
export function updateStep(start: Valuation | null, observed: Valuation, sawUpdating: boolean): "done" | "failed" | "waiting" {
  const changed = observed.runId !== (start?.runId ?? null) || observed.builtAt !== (start?.builtAt ?? null);
  if ((observed.state === "CURRENT" || observed.state === "STALE") && changed && observed.runId !== null) return "done";
  if (observed.state === "FAILED" && (sawUpdating || start?.state !== "FAILED")) return "failed";
  return "waiting";
}

/** A short, user-safe reason for a refused update request. */
export function requestFailureText(status: number): string {
  if (status === 401 || status === 403) return "Your session has ended. Sign in again to update.";
  if (status === 503) return "Updates can't be started right now because the job queue is unavailable. Try again shortly.";
  return "The update could not be started. Try again.";
}

type Phase = { kind: "idle" } | { kind: "requesting" } | { kind: "waiting"; building: boolean } | { kind: "done" } | { kind: "failed"; message: string };

/**
 * "Update now" (TECH_PLAN 7.4): posts to `POST /api/analytics/recompute`, then follows
 * `GET /api/analytics/status` until the new run is active and refreshes the page. Failures to
 * start, to check progress, or of the build itself are said in words with a retry. Renders
 * nothing while the valuation is current or already updating.
 */
export function UpdateNowButton({ valuation, className = "btn", label = "Update now" }: { valuation: Valuation | null; className?: string; label?: string }) {
  const router = useRouter();
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const startRef = useRef<Valuation | null>(valuation);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  if (!canUpdateNow(valuation) && phase.kind === "idle") return null;

  async function poll(startedAt: number, sawUpdating: boolean) {
    if (!alive.current) return;
    let next = sawUpdating;
    try {
      const response = await fetch("/api/analytics/status", { cache: "no-store" });
      if (!alive.current) return;
      if (!response.ok) {
        setPhase({ kind: "failed", message: response.status === 401 || response.status === 403 ? requestFailureText(response.status) : "The update was requested, but its progress could not be checked. Refresh the page later." });
        return;
      }
      const observed = (await response.json()) as Valuation;
      next = sawUpdating || observed.state === "UPDATING";
      const step = updateStep(startRef.current, observed, next);
      if (step === "done") {
        setPhase({ kind: "done" });
        router.refresh();
        return;
      }
      if (step === "failed") {
        setPhase({ kind: "failed", message: "The update failed. The figures shown are from the previous build." });
        return;
      }
      setPhase({ kind: "waiting", building: next });
    } catch {
      /* A transient network error: keep following. */
    }
    const delay = Date.now() - startedAt > UPDATE_SLOW_AFTER_MS ? UPDATE_SLOW_POLL_MS : UPDATE_POLL_MS;
    timer.current = setTimeout(() => void poll(startedAt, next), delay);
  }

  async function start() {
    startRef.current = valuation;
    setPhase({ kind: "requesting" });
    try {
      const response = await fetch("/api/analytics/recompute", { method: "POST", cache: "no-store" });
      if (!alive.current) return;
      if (!response.ok) {
        setPhase({ kind: "failed", message: requestFailureText(response.status) });
        return;
      }
    } catch {
      if (alive.current) setPhase({ kind: "failed", message: "The update could not be started. Check your connection and try again." });
      return;
    }
    setPhase({ kind: "waiting", building: false });
    const startedAt = Date.now();
    timer.current = setTimeout(() => void poll(startedAt, false), UPDATE_POLL_MS);
  }

  if (phase.kind === "done") {
    return (
      <span role="status" aria-live="polite" className="text-compact text-muted">
        Valuation updated.
      </span>
    );
  }

  const busy = phase.kind === "requesting" || phase.kind === "waiting";
  const status =
    phase.kind === "requesting"
      ? "Requesting an update…"
      : phase.kind === "waiting"
        ? phase.building
          ? "Building the valuation… this page refreshes when it is ready."
          : "Update requested. Waiting for it to start…"
        : phase.kind === "failed"
          ? phase.message
          : "";
  return (
    <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1">
      <button type="button" className={className} disabled={busy} aria-busy={busy} onClick={() => void start()}>
        {phase.kind === "failed" ? "Try again" : busy ? "Updating…" : label}
      </button>
      <span role="status" aria-live="polite" className={phase.kind === "failed" ? "text-compact font-[600] text-loss-ink" : "text-compact text-muted"}>
        {status}
      </span>
    </span>
  );
}
