"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import type { TrustSummary } from "@/lib/analytics/types";

type Valuation = Pick<TrustSummary["valuation"], "state" | "runId" | "builtAt">;

/** Polling cadence while another request's build is running: quick at first, then slower. */
export const UPDATE_POLL_MS = 3_000;
export const UPDATE_SLOW_POLL_MS = 20_000;
export const UPDATE_SLOW_AFTER_MS = 5 * 60_000;

/**
 * How long an automatic update in this tab holds off the next one: navigating between pages
 * just after an automatic attempt ran (or failed) starts no second request.
 */
export const AUTO_UPDATE_THROTTLE_MS = 2 * 60_000;
/** The tab's `sessionStorage` key holding when its last automatic update started (epoch ms). */
export const AUTO_UPDATE_STORAGE_KEY = "portfolytics.valuationAutoUpdateAt";

/** Whether the "Update now" action belongs on the page: never while current or already updating. */
export function canUpdateNow(valuation: Pick<Valuation, "state"> | null): boolean {
  return valuation === null || valuation.state === "NOT_BUILT" || valuation.state === "STALE" || valuation.state === "FAILED";
}

/**
 * Whether a page opening on this valuation updates it by itself: only when it is out of date or
 * not built yet. Never after a failed build (the user retries by hand), never while a build is
 * running (the status poller follows it), and never when the state is unknown.
 */
export function shouldAutoUpdate(valuation: Pick<Valuation, "state"> | null): boolean {
  return valuation !== null && (valuation.state === "STALE" || valuation.state === "NOT_BUILT");
}

/**
 * Claims this tab's automatic update: false when one started less than
 * `AUTO_UPDATE_THROTTLE_MS` ago, else records `now` and answers true. A browser that blocks
 * `sessionStorage` is not throttled across pages (each page load still tries at most once).
 */
export function claimAutoUpdate(now: number = Date.now()): boolean {
  let storage: Storage;
  try {
    storage = window.sessionStorage;
  } catch {
    return true;
  }
  try {
    const last = Number(storage.getItem(AUTO_UPDATE_STORAGE_KEY));
    if (Number.isFinite(last) && last > 0 && now >= last && now - last < AUTO_UPDATE_THROTTLE_MS) return false;
    storage.setItem(AUTO_UPDATE_STORAGE_KEY, String(now));
  } catch {
    /* Blocked or full: this page load's one attempt goes ahead unthrottled. */
  }
  return true;
}

/**
 * One status observation while following a build that was already running when Update now
 * was pressed (the recompute answered BUSY): `done` once a different run (or the same run
 * rebuilt) is active, `failed` when a build failed after the request, else `waiting`. A FAILED
 * state that was already showing before the request only counts once a build has been seen
 * running.
 */
export function updateStep(start: Valuation | null, observed: Valuation, sawUpdating: boolean): "done" | "failed" | "waiting" {
  const changed = observed.runId !== (start?.runId ?? null) || observed.builtAt !== (start?.builtAt ?? null);
  if ((observed.state === "CURRENT" || observed.state === "STALE") && changed && observed.runId !== null) return "done";
  if (observed.state === "FAILED" && (sawUpdating || start?.state !== "FAILED")) return "failed";
  return "waiting";
}

/** A short, user-safe reason for a failed update request. */
export function requestFailureText(status: number): string {
  if (status === 401 || status === 403) return "Your session has ended. Sign in again to update.";
  if (status === 504) return "The update took too long to finish. Refresh the page in a few minutes.";
  if (status >= 500) return "The update failed. The figures shown are from the previous build.";
  return "The update could not be started. Try again.";
}

/** The recompute route's answer (`POST /api/analytics/recompute`). */
type RecomputeAnswer = { result?: { status?: "BUILT" | "SKIPPED_UNCHANGED" | "BUSY"; runId?: string } };

/** Which valuation a phase belongs to: a finished update is over once the page shows another. */
const signatureOf = (v: Valuation | null) => (v ? `${v.state}|${v.runId ?? ""}|${v.builtAt ?? ""}` : "");

type Phase =
  | { kind: "idle" }
  | { kind: "requesting" }
  | { kind: "waiting"; building: boolean }
  | { kind: "done"; from: string }
  | { kind: "failed"; message: string };

export type ValuationUpdate = {
  valuation: Valuation | null;
  phase: Phase;
  /** The phase belongs to an update the page started by itself. */
  automatic: boolean;
  /** An update is being requested or followed. */
  running: boolean;
  /** Starts a manual (forced) update. */
  start: () => void;
};

/**
 * Whether automatic updates may run under this part of the tree. Off unless a provider turns it
 * on: `AnalyticsShell` does, except while it serves the synthetic demo data.
 */
const AutoUpdateContext = createContext(false);

export function AutoValuationUpdates({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  return <AutoUpdateContext.Provider value={enabled}>{children}</AutoUpdateContext.Provider>;
}

/**
 * The update request behind "Update now" and the automatic update. `start()` posts
 * `POST /api/analytics/recompute`, which rebuilds the valuation inside the request, and
 * refreshes the page when it answers. When another build was already running (BUSY) it follows
 * `GET /api/analytics/status` until that build's run is active instead. Failures of the
 * request, of checking progress, or of the build itself become a failed phase with words to
 * show.
 *
 * With `auto` (and automatic updates enabled by `AutoValuationUpdates`), a page that opens on a
 * valuation `shouldAutoUpdate` accepts starts one update by itself, unforced
 * (`{ "force": false }`, so a snapshot already made current elsewhere is answered from its
 * fingerprint): at most once per mount, and not when this tab started one within
 * `AUTO_UPDATE_THROTTLE_MS` (`claimAutoUpdate`). A failed automatic update leaves the manual
 * button to retry.
 */
export function useValuationUpdate(valuation: Valuation | null, { auto = false }: { auto?: boolean } = {}): ValuationUpdate {
  const router = useRouter();
  const autoEnabled = useContext(AutoUpdateContext);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [automatic, setAutomatic] = useState(false);
  const startRef = useRef<Valuation | null>(valuation);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);
  const autoSeen = useRef(false);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  const run = useCallback(
    (from: Valuation | null, isAutomatic: boolean) => {
      const fromSignature = signatureOf(from);

      async function poll(startedAt: number, sawUpdating: boolean) {
        if (!alive.current) return;
        let next = sawUpdating;
        try {
          const response = await fetch("/api/analytics/status", { cache: "no-store" });
          if (!alive.current) return;
          if (!response.ok) {
            setPhase({
              kind: "failed",
              message: response.status === 401 || response.status === 403 ? requestFailureText(response.status) : "The update was requested, but its progress could not be checked. Refresh the page later."
            });
            return;
          }
          const observed = (await response.json()) as Valuation;
          next = sawUpdating || observed.state === "UPDATING";
          const step = updateStep(startRef.current, observed, next);
          if (step === "done") {
            setPhase({ kind: "done", from: fromSignature });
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

      async function go() {
        startRef.current = from;
        setAutomatic(isAutomatic);
        setPhase({ kind: "requesting" });
        let answer: RecomputeAnswer;
        try {
          // The manual request sends no body (a forced rebuild); the automatic one asks for a
          // rebuild only when the inputs changed.
          const init: RequestInit = isAutomatic
            ? { method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ force: false }) }
            : { method: "POST", cache: "no-store" };
          const response = await fetch("/api/analytics/recompute", init);
          if (!alive.current) return;
          if (!response.ok) {
            setPhase({ kind: "failed", message: requestFailureText(response.status) });
            return;
          }
          answer = ((await response.json().catch(() => ({}))) ?? {}) as RecomputeAnswer;
        } catch {
          if (alive.current) setPhase({ kind: "failed", message: "The update could not be finished. Check your connection and try again." });
          return;
        }
        if (!alive.current) return;
        if (answer.result?.status !== "BUSY") {
          setPhase({ kind: "done", from: fromSignature });
          router.refresh();
          return;
        }
        // Another build is already running: follow it rather than start a second one.
        setPhase({ kind: "waiting", building: true });
        const startedAt = Date.now();
        timer.current = setTimeout(() => void poll(startedAt, true), UPDATE_POLL_MS);
      }

      void go();
    },
    [router]
  );

  const eligible = auto && autoEnabled && shouldAutoUpdate(valuation);
  useEffect(() => {
    // The first eligible state this mount sees starts one update or is throttled; never again,
    // so a build that leaves the valuation out of date cannot start a loop.
    if (!eligible || autoSeen.current) return;
    autoSeen.current = true;
    if (claimAutoUpdate()) run(valuation, true);
  }, [eligible, run, valuation]);

  // A finished update is over once the page shows another valuation (the refresh arrived): the
  // page is then current, or the manual button is offered again.
  const shown: Phase = phase.kind === "done" && phase.from !== signatureOf(valuation) ? { kind: "idle" } : phase;
  return {
    valuation,
    phase: shown,
    automatic,
    running: shown.kind === "requesting" || shown.kind === "waiting",
    start: () => run(valuation, false)
  };
}

/**
 * The manual control for an update: the button and a status line saying what the update is
 * doing, or why it failed with a retry. Renders nothing while the valuation is current or
 * updating and nothing was started here. While an automatic update runs it shows only
 * `autoText`, without a button.
 */
export function UpdateNowControl({
  update,
  className = "btn",
  label = "Update now",
  autoText = "Updating valuations… this page refreshes when they are ready."
}: {
  update: ValuationUpdate;
  className?: string;
  label?: string;
  autoText?: string;
}) {
  const { phase, valuation } = update;
  if (!canUpdateNow(valuation) && phase.kind === "idle") return null;

  if (phase.kind === "done") {
    return (
      <span role="status" aria-live="polite" className="text-compact text-muted">
        Valuation updated.
      </span>
    );
  }

  if (update.automatic && update.running) {
    return (
      <span role="status" aria-live="polite" aria-busy="true" className="text-compact text-muted">
        {autoText}
      </span>
    );
  }

  const busy = update.running;
  const status =
    phase.kind === "requesting"
      ? "Building the valuation…"
      : phase.kind === "waiting"
        ? phase.building
          ? "Another update is already building the valuation… this page refreshes when it is ready."
          : "Waiting for the update to start…"
        : phase.kind === "failed"
          ? phase.message
          : "";
  return (
    <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1">
      <button type="button" className={className} disabled={busy} aria-busy={busy} onClick={update.start}>
        {phase.kind === "failed" ? "Try again" : busy ? "Updating…" : label}
      </button>
      <span role="status" aria-live="polite" className={phase.kind === "failed" ? "text-compact font-[600] text-loss-ink" : "text-compact text-muted"}>
        {status}
      </span>
    </span>
  );
}

/**
 * "Update now" (TECH_PLAN 7.4): the update request (`useValuationUpdate`) with its control.
 * With `auto`, the page also starts the update by itself when it opens on an out-of-date or
 * unbuilt valuation, and the button appears only if that fails. Renders nothing while the
 * valuation is current or updating.
 */
export function UpdateNowButton({
  valuation,
  className = "btn",
  label = "Update now",
  auto = false,
  autoText
}: {
  valuation: Valuation | null;
  className?: string;
  label?: string;
  auto?: boolean;
  autoText?: string;
}) {
  const update = useValuationUpdate(valuation, { auto });
  return <UpdateNowControl update={update} className={className} label={label} autoText={autoText} />;
}
