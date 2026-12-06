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

/**
 * How long a price refresh in this tab holds off the next one (WP30): moving between pages within
 * it sends no second refresh. The listings' own minimum gap is kept on the server (`top-up.ts`).
 */
export const PRICE_REFRESH_THROTTLE_MS = 10 * 60_000;
/** The tab's `sessionStorage` key holding when its last price refresh started (epoch ms). */
export const PRICE_REFRESH_STORAGE_KEY = "portfolytics.priceRefreshAt";
/** At most this many prepare steps run after a page opens with instruments still without a listing. */
export const PREPARE_ON_OPEN_MAX_STEPS = 4;
/** And no step starts after this long. */
export const PREPARE_ON_OPEN_MAX_MS = 90_000;

/** Claims a once-per-window slot in the tab's `sessionStorage` (see `claimAutoUpdate`). */
function claimSlot(key: string, windowMs: number, now: number): boolean {
  let storage: Storage;
  try {
    storage = window.sessionStorage;
  } catch {
    return true;
  }
  try {
    const last = Number(storage.getItem(key));
    if (Number.isFinite(last) && last > 0 && now >= last && now - last < windowMs) return false;
    storage.setItem(key, String(now));
  } catch {
    /* Blocked or full: this page load's one attempt goes ahead unthrottled. */
  }
  return true;
}

/** Claims this tab's price refresh: false when one started less than `PRICE_REFRESH_THROTTLE_MS` ago. */
export function claimPriceRefresh(now: number = Date.now()): boolean {
  return claimSlot(PRICE_REFRESH_STORAGE_KEY, PRICE_REFRESH_THROTTLE_MS, now);
}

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
  return claimSlot(AUTO_UPDATE_STORAGE_KEY, AUTO_UPDATE_THROTTLE_MS, now);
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

/** The page-open price refresh's answer (`POST /api/market-data/refresh`, `OpenRefreshAnswer`). */
type PriceRefreshAnswer = { status?: string; listingsUpdated?: number; instrumentsPending?: number; valuationStale?: boolean };
/** One prepare step's answer (`POST /api/market-data/prepare`). */
type PrepareAnswer = { status?: "WORKING" | "DONE" | "DISABLED"; valuation?: { status?: string } | null };

/** The recompute route's answer (`POST /api/analytics/recompute`). */
type RecomputeAnswer = { result?: { status?: "BUILT" | "SKIPPED_UNCHANGED" | "BUSY"; runId?: string } };

/** Which valuation a phase belongs to: a finished update is over once the page shows another. */
const signatureOf = (v: Valuation | null) => (v ? `${v.state}|${v.runId ?? ""}|${v.builtAt ?? ""}` : "");

type Phase =
  | { kind: "idle" }
  | { kind: "requesting" }
  | { kind: "waiting"; building: boolean }
  /** `built`: the answer promised a newer valuation, which the page's refresh brings. */
  | { kind: "done"; from: string; built?: boolean }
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
 * What a page does by itself when it opens (WP27, WP30), shared by everything under
 * `AutoValuationUpdates`: first the price refresh, then at most one automatic rebuild.
 */
type PageOpenFlow = {
  /** Automatic updates may run here (off for demo data, and outside the analytics shell). */
  enabled: boolean;
  /**
   * The price refresh: `pending` before it is looked at, `running` while it (and any prepare steps)
   * run, `settled` once it finished, failed, was throttled, or is off. Automatic rebuilds wait for it.
   */
  prices: "pending" | "running" | "settled";
  /** The refresh says the valuation no longer matches its inputs: a page that opened current rebuilds once. */
  staleAfterPrices: boolean;
  /** An automatic rebuild started under this flow is running (or its refreshed page is on its way). */
  rebuilding: boolean;
  report: (who: symbol, running: boolean) => void;
};

const OFF: PageOpenFlow = { enabled: false, prices: "settled", staleAfterPrices: false, rebuilding: false, report: () => undefined };

/**
 * Whether automatic updates may run under this part of the tree, and the page-open flow's state.
 * Off unless a provider turns it on: `AnalyticsShell` does, except while it serves the synthetic
 * demo data.
 */
const AutoUpdateContext = createContext<PageOpenFlow>(OFF);

/** Posts the page-open price refresh; null when it fails in any way (the stored figures stay). */
async function requestPriceRefresh(): Promise<PriceRefreshAnswer | null> {
  try {
    const response = await fetch("/api/market-data/refresh", { method: "POST", cache: "no-store" });
    if (!response.ok) return null;
    return ((await response.json().catch(() => null)) ?? null) as PriceRefreshAnswer | null;
  } catch {
    return null;
  }
}

/**
 * Drives the prepare steps for instruments still without a listing, bounded by
 * `PREPARE_ON_OPEN_MAX_STEPS` and `PREPARE_ON_OPEN_MAX_MS`. Answers whether a step ran and whether
 * the last one built the valuation (prepare rebuilds once nothing is left).
 */
async function preparePending(alive: () => boolean): Promise<{ stepped: boolean; built: boolean }> {
  const startedAt = Date.now();
  let stepped = false;
  for (let step = 0; step < PREPARE_ON_OPEN_MAX_STEPS && Date.now() - startedAt < PREPARE_ON_OPEN_MAX_MS && alive(); step += 1) {
    let answer: PrepareAnswer | null;
    try {
      const response = await fetch("/api/market-data/prepare", { method: "POST", cache: "no-store" });
      if (!response.ok) return { stepped, built: false };
      answer = ((await response.json().catch(() => null)) ?? null) as PrepareAnswer | null;
    } catch {
      return { stepped, built: false };
    }
    stepped = true;
    if (answer?.status !== "WORKING") return { stepped, built: answer?.valuation?.status === "BUILT" };
  }
  return { stepped, built: false };
}

/**
 * The provider every analytics page renders inside. With `enabled`, opening the page first refreshes
 * the prices of the listings the user's valuation prices from (`POST /api/market-data/refresh`, at
 * most once per `PRICE_REFRESH_THROTTLE_MS` per tab) and, when instruments still have no listing,
 * drives a few prepare steps; only then may an automatic rebuild start (`useValuationUpdate`), so
 * the refresh and the rebuild never race and the rebuild sees the new closes. A failed refresh
 * changes nothing on the page.
 */
export function AutoValuationUpdates({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const router = useRouter();
  const [prices, setPrices] = useState<PageOpenFlow["prices"]>(enabled ? "pending" : "settled");
  const [staleAfterPrices, setStaleAfterPrices] = useState(false);
  const [rebuilders, setRebuilders] = useState<ReadonlySet<symbol>>(() => new Set());
  const alive = useRef(true);
  const started = useRef(false);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // Runs once per mount: the throttle decides whether this page load refreshes prices at all.
  const start = useCallback(() => {
    if (!claimPriceRefresh()) {
      setPrices("settled");
      return;
    }
    setPrices("running");
    void (async () => {
      const answer = await requestPriceRefresh();
      let prepared = { stepped: false, built: false };
      if (alive.current && (answer?.instrumentsPending ?? 0) > 0) prepared = await preparePending(() => alive.current);
      if (!alive.current) return;
      if (prepared.built) router.refresh();
      setStaleAfterPrices(!prepared.built && (answer?.valuationStale === true || prepared.stepped));
      setPrices("settled");
    })();
  }, [router]);

  useEffect(() => {
    if (!enabled || started.current) return;
    started.current = true;
    start();
  }, [enabled, start]);

  const report = useCallback((who: symbol, running: boolean) => {
    setRebuilders((current) => {
      if (current.has(who) === running) return current;
      const next = new Set(current);
      if (running) next.add(who);
      else next.delete(who);
      return next;
    });
  }, []);

  const value = enabled ? { enabled, prices, staleAfterPrices, rebuilding: rebuilders.size > 0, report } : OFF;
  return <AutoUpdateContext.Provider value={value}>{children}</AutoUpdateContext.Provider>;
}

/** Whether the page is refreshing its prices or rebuilding its valuation by itself (the evidence strip's "updating"). */
export function usePageUpdating(): boolean {
  const flow = useContext(AutoUpdateContext);
  return flow.enabled && (flow.prices === "running" || flow.rebuilding);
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
  const flow = useContext(AutoUpdateContext);
  const autoEnabled = flow.enabled;
  const self = useRef(Symbol("valuation-update"));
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
            setPhase({ kind: "done", from: fromSignature, built: true });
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
          setPhase({ kind: "done", from: fromSignature, built: answer.result?.status === "BUILT" });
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

  // Nothing starts while the page's price refresh runs (WP30). A page that opened current starts
  // one update when the refresh says its valuation no longer matches the new prices.
  const afterPrices = flow.staleAfterPrices && valuation?.state === "CURRENT";
  const eligible = auto && autoEnabled && flow.prices === "settled" && (shouldAutoUpdate(valuation) || afterPrices);
  useEffect(() => {
    // The first eligible state this mount sees starts one update or is throttled; never again,
    // so a build that leaves the valuation out of date cannot start a loop. The update that
    // follows a price refresh is bounded by the refresh's own throttle, so the tab's update
    // throttle does not hold it off (it is still recorded).
    if (!eligible || autoSeen.current) return;
    autoSeen.current = true;
    if (claimAutoUpdate() || afterPrices) run(valuation, true);
  }, [eligible, afterPrices, run, valuation]);

  // A finished update is over once the page shows another valuation (the refresh arrived): the
  // page is then current, or the manual button is offered again.
  const shown: Phase = phase.kind === "done" && phase.from !== signatureOf(valuation) ? { kind: "idle" } : phase;

  // The page-open flow shows "updating" while this hook's automatic update runs, and until the
  // newer valuation it built reaches the page.
  const reportRebuild = flow.report;
  const autoBusy = automatic && (shown.kind === "requesting" || shown.kind === "waiting" || (shown.kind === "done" && shown.built === true));
  useEffect(() => {
    const who = self.current;
    reportRebuild(who, autoBusy);
    return () => reportRebuild(who, false);
  }, [autoBusy, reportRebuild]);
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
