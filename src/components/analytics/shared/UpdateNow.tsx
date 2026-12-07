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
/**
 * How long a page shows its price refresh as running before it goes on without it. The refresh's
 * budget is 20 s and one request may still be running after it; a refresh normally answers in a
 * second or two. The request is not abandoned: when it answers, its answer is applied then.
 */
export const PRICE_REFRESH_WAIT_MS = 45_000;
/** At most this many prepare steps run after a page opens with instruments still without a listing. */
export const PREPARE_ON_OPEN_MAX_STEPS = 4;
/**
 * And the page shows them as running at most this long in all: at the deadline it stops showing
 * the step in flight as running and starts no further step; that step is still followed, and its
 * answer is applied when it finishes.
 */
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
 * One status observation while following a build that was already running when an update was
 * asked for (the recompute answered BUSY). `done` once a different run (or the same run rebuilt)
 * is active and matches its inputs. `stale` once a different run is active but the valuation
 * still does not match its inputs: the build that was followed ended, but it read its inputs
 * before what the update was asked for (a refresh's new prices, say), so the rebuild is still
 * owed. `failed` when a build failed after the request, else `waiting`. A FAILED state that was
 * already showing before the request only counts once a build has been seen running. The status
 * route reports UPDATING while any build holds the user's lease, so `done` and `stale` both mean
 * that no build held it when the status was read.
 */
export function updateStep(start: Valuation | null, observed: Valuation, sawUpdating: boolean): "done" | "stale" | "failed" | "waiting" {
  const changed = observed.runId !== (start?.runId ?? null) || observed.builtAt !== (start?.builtAt ?? null);
  if (observed.state === "CURRENT" && changed && observed.runId !== null) return "done";
  if (observed.state === "STALE" && changed && observed.runId !== null) return "stale";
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

/** What starts a price refresh (WP31): a page opening, or a press of the evidence strip's Refresh. */
export type PriceRefreshTrigger = "open" | "manual";
/**
 * The price refresh's answer (`POST /api/market-data/refresh`): WP30's counts and WP31's
 * (`MarketRefreshAnswer`), every field optional so the page reads either.
 */
type PriceRefreshAnswer = {
  status?: string;
  listingsUpdated?: number;
  instrumentsPending?: number;
  closesStored?: number;
  quotesChanged?: number;
  ratesChanged?: number;
  valuationStale?: boolean;
};
/** How the refresh request ended: an answer, an HTTP refusal, or no answer at all (network, unreadable answer). */
type PriceRefreshResponse = { kind: "answer"; answer: PriceRefreshAnswer } | { kind: "refused"; status: number } | { kind: "failed" };
/** One prepare step's answer (`POST /api/market-data/prepare`). */
type PrepareAnswer = { status?: "WORKING" | "DONE" | "DISABLED"; valuation?: { status?: string } | null };

/** The recompute route's answer (`POST /api/analytics/recompute`). */
type RecomputeAnswer = { result?: { status?: "BUILT" | "SKIPPED_UNCHANGED" | "BUSY"; runId?: string } };

/**
 * Whether an unforced recompute built nothing the page does not already show: it skipped, and the
 * run it names is the current one the page shows. A page refresh would bring the same figures.
 */
function changedNothing(answer: RecomputeAnswer, shown: Valuation | null): boolean {
  return answer.result?.status === "SKIPPED_UNCHANGED" && shown?.state === "CURRENT" && shown.runId !== null && answer.result.runId === shown.runId;
}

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
  /**
   * What the refresh left the page owing, known once its requests have finished (not at a
   * deadline): `pending` until then, and no automatic rebuild starts; `rebuild` when it (or a
   * prepare step that did not build) says the valuation no longer matches its inputs, so one
   * rebuild runs whatever state the page opened in; `built` when a prepare step built the
   * valuation, so no automatic rebuild starts during this mount (the refreshed page brings the
   * build); else `none`.
   */
  afterPrices: "pending" | "none" | "rebuild" | "built";
  /**
   * Hands out the page load's one automatic rebuild: true once, then false. Kept in the page's
   * memory, so it holds with browser storage blocked or full; the tab's throttle is a separate record.
   */
  takeRebuild: () => boolean;
  /** An automatic rebuild started under this flow is running (or its refreshed page is on its way). */
  rebuilding: boolean;
  report: (who: symbol, running: boolean) => void;
};

const OFF: PageOpenFlow = { enabled: false, prices: "settled", afterPrices: "none", takeRebuild: () => false, rebuilding: false, report: () => undefined };

/**
 * Whether automatic updates may run under this part of the tree, and the page-open flow's state.
 * Off unless a provider turns it on: `AnalyticsShell` does, except while it serves the synthetic
 * demo data.
 */
const AutoUpdateContext = createContext<PageOpenFlow>(OFF);

/**
 * Posts the price refresh with its trigger (`{ "trigger": "open" | "manual" }`). The request is
 * never abandoned: it answers when the server has finished (WP30's second review).
 */
async function postPriceRefresh(trigger: PriceRefreshTrigger): Promise<PriceRefreshResponse> {
  try {
    const response = await fetch("/api/market-data/refresh", {
      method: "POST",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ trigger })
    });
    if (!response.ok) return { kind: "refused", status: response.status };
    const answer = ((await response.json().catch(() => null)) ?? null) as PriceRefreshAnswer | null;
    return answer ? { kind: "answer", answer } : { kind: "failed" };
  } catch {
    return { kind: "failed" };
  }
}

/**
 * Whether a refresh request ended without an answer after it may have reached the server's work: a
 * 5xx (the route, or the platform's timeout), an answer that could not be read, or a failure in
 * transit (which cannot tell a request never sent from one whose answer was lost). One batch may
 * have committed quotes, rates, or closes before a later step threw, so what it stored is unknown
 * and the unforced rebuild is owed (the server skips it when the fingerprint is unchanged). A
 * status below 500 is the route refusing the request itself before any work (no session, a bad
 * body, the sign-in gate's 429: the route's own `isRequestRefusal`), so nothing is owed.
 */
function refreshOutcomeUncertain(response: PriceRefreshResponse): boolean {
  return response.kind === "failed" || (response.kind === "refused" && response.status >= 500);
}

/**
 * Drives the prepare steps for instruments still without a listing: at most
 * `PREPARE_ON_OPEN_MAX_STEPS`, none started once `over()` (the page's deadline); the step in
 * flight then is still followed to its answer. Answers whether a step was sent and whether the
 * last one built the valuation (prepare rebuilds once nothing is left). A step counts once it is
 * sent: one that answers an error or fails in transit may still have stored listings or closes,
 * so its outcome is uncertain and the flow owes the unforced rebuild (a no-op when nothing changed).
 */
async function preparePending(over: () => boolean): Promise<{ stepped: boolean; built: boolean }> {
  let stepped = false;
  for (let step = 0; step < PREPARE_ON_OPEN_MAX_STEPS && !over(); step += 1) {
    let answer: PrepareAnswer | null;
    stepped = true;
    try {
      const response = await fetch("/api/market-data/prepare", { method: "POST", cache: "no-store" });
      if (!response.ok) return { stepped, built: false };
      answer = ((await response.json().catch(() => null)) ?? null) as PrepareAnswer | null;
    } catch {
      return { stepped, built: false };
    }
    if (answer?.status !== "WORKING") return { stepped, built: answer?.valuation?.status === "BUILT" };
  }
  return { stepped, built: false };
}

/** What a finished price refresh leaves the page owing (`PageOpenFlow.afterPrices`). */
type PriceOutcome = Exclude<PageOpenFlow["afterPrices"], "pending">;

/**
 * The tab's price refresh in flight: the page-open refresh and its prepare steps, or a press of
 * the evidence strip's Refresh whose control has gone. It lives in the page's memory (this module),
 * not in a page's component, so it survives client navigation between pages that run the flow: the
 * page navigated to follows it (`AutoValuationUpdates`) instead of starting another, and applies
 * its answer exactly once. It holds no figures, only whether pages show it as running and what it
 * left them owing; nothing of it outlives the tab, and a sign-out is a full page load.
 */
type PriceOperation = {
  startedAt: number;
  /** Pages show it as running: until its answer, or its display deadline. */
  showing: boolean;
  /** What it left the page owing, once its requests have finished. */
  outcome: PriceOutcome | null;
  listeners: Set<(operation: PriceOperation) => void>;
};
let operation: PriceOperation | null = null;

function publish(op: PriceOperation): void {
  for (const listener of [...op.listeners]) listener(op);
}

function beginOperation(): PriceOperation {
  const op: PriceOperation = { startedAt: Date.now(), showing: true, outcome: null, listeners: new Set() };
  operation = op;
  return op;
}

function stopShowing(op: PriceOperation): void {
  if (!op.showing) return;
  op.showing = false;
  publish(op);
}

function finishOperation(op: PriceOperation, outcome: PriceOutcome): void {
  op.outcome = outcome;
  op.showing = false;
  publish(op);
  // An answer that owes nothing needs no page to apply it: a page opened later refreshes by itself.
  if (outcome === "none" && operation === op) operation = null;
}

/**
 * The operation a page that opens now follows: one in flight, or one that finished with no page
 * to apply its answer, while that answer is younger than the tab's refresh throttle (after that the
 * page refreshes by itself again, and its own answer says what is owed).
 */
function operationToFollow(now: number): PriceOperation | null {
  if (operation && operation.outcome !== null && now - operation.startedAt >= PRICE_REFRESH_THROTTLE_MS) operation = null;
  return operation;
}

/** Forgets the page's operation, as a page load does (for tests, which share one module). */
export function forgetPriceOperation(): void {
  operation = null;
}

/**
 * Keeps a rebuild a price refresh owes in page memory while it runs (the recompute, a follow of
 * `BUSY`, the one retry): an operation that pages do not show as running and that owes nothing yet.
 * `releaseOwedRebuild` ends it when the rebuild has finished (built, skipped, or failed);
 * `handBackOwedRebuild` when the component running it goes first, so the page navigated to (or the
 * next that runs the flow, within the refresh throttle) applies it as `"rebuild"` with its own
 * ticket. Null while another operation is the page's: that one decides what is owed.
 */
function holdOwedRebuild(): PriceOperation | null {
  if (operation !== null) return null;
  const op = beginOperation();
  op.showing = false;
  return op;
}

function releaseOwedRebuild(op: PriceOperation): void {
  if (op.outcome === null) finishOperation(op, "none");
}

function handBackOwedRebuild(op: PriceOperation): void {
  if (op.outcome !== null) return;
  // A fresh start: the page navigated to may still be inside the tab's refresh throttle.
  op.startedAt = Date.now();
  finishOperation(op, "rebuild");
}

/**
 * Starts the page-open refresh as the page's operation. The page shows it as running for at most
 * `PRICE_REFRESH_WAIT_MS`, then the prepare steps for at most `PREPARE_ON_OPEN_MAX_MS`; a deadline
 * only ends that. The requests are followed to their answers, which decide what follows when they
 * come, whichever page is open then.
 */
function startPageOpenOperation(): PriceOperation {
  const op = beginOperation();
  const refreshShown = setTimeout(() => stopShowing(op), PRICE_REFRESH_WAIT_MS);
  void (async () => {
    const response = await postPriceRefresh("open");
    clearTimeout(refreshShown);
    const answer = response.kind === "answer" ? response.answer : null;
    let prepared = { stepped: false, built: false };
    if ((answer?.instrumentsPending ?? 0) > 0) {
      let over = false;
      const prepareShown = setTimeout(() => {
        over = true;
        stopShowing(op);
      }, PREPARE_ON_OPEN_MAX_MS);
      prepared = await preparePending(() => over);
      clearTimeout(prepareShown);
    }
    // Whatever the answer's status: a refresh the provider refused part-way (`RATE_LIMITED`) may
    // have stored prices before the refusal, and says so with `valuationStale`. A refresh that
    // ended with no answer may have stored some too (`refreshOutcomeUncertain`).
    const owed = answer?.valuationStale === true || prepared.stepped || refreshOutcomeUncertain(response);
    finishOperation(op, prepared.built ? "built" : owed ? "rebuild" : "none");
  })();
  return op;
}

/**
 * The provider every analytics page renders inside. With `enabled`, opening the page first refreshes
 * the prices of the listings the user's valuation prices from (`POST /api/market-data/refresh`, at
 * most once per `PRICE_REFRESH_THROTTLE_MS` per tab) and, when instruments still have no listing,
 * drives a few prepare steps; only then may an automatic rebuild start (`useValuationUpdate`), so
 * the refresh and the rebuild never race and the rebuild sees the new closes. A failed refresh
 * changes nothing on the page. A page opened while the tab's refresh is still running (the user
 * moved on from the page that started it) follows that refresh and applies its answer.
 */
export function AutoValuationUpdates({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const router = useRouter();
  const [prices, setPrices] = useState<PageOpenFlow["prices"]>(enabled ? "pending" : "settled");
  const [afterPrices, setAfterPrices] = useState<PageOpenFlow["afterPrices"]>("none");
  const [rebuilders, setRebuilders] = useState<ReadonlySet<symbol>>(() => new Set());
  const started = useRef(false);
  const followed = useRef<PriceOperation | null>(null);
  const applied = useRef(false);
  const rebuildOwed = useRef(true);

  // Once per mount: follow the tab's refresh already running (or one whose answer no page has
  // applied yet), else start one if the tab's throttle allows. The operation outlives this page;
  // only the following ends when it unmounts. The page takes the operation's state as it changes
  // (and once at the start, a microtask later, like any later change).
  useEffect(() => {
    if (!enabled) return;
    let following = true;
    let op = followed.current;
    if (op === null) {
      if (started.current) return;
      started.current = true;
      op = operationToFollow(Date.now()) ?? (claimPriceRefresh() ? startPageOpenOperation() : null);
      if (op === null) {
        // Not guarded by `following`: a remount (strict mode) runs no second claim and must see it.
        queueMicrotask(() => setPrices("settled"));
        return;
      }
      followed.current = op;
    }
    const apply = (o: PriceOperation) => {
      setPrices(o.showing ? "running" : "settled");
      if (o.outcome === null) {
        setAfterPrices("pending");
        return;
      }
      if (applied.current) return;
      applied.current = true;
      if (operation === o) operation = null;
      if (o.outcome === "built") router.refresh();
      setAfterPrices(o.outcome);
    };
    const followedOp = op;
    followedOp.listeners.add(apply);
    queueMicrotask(() => {
      if (following) apply(followedOp);
    });
    return () => {
      following = false;
      followedOp.listeners.delete(apply);
    };
  }, [enabled, router]);

  const report = useCallback((who: symbol, running: boolean) => {
    setRebuilders((current) => {
      if (current.has(who) === running) return current;
      const next = new Set(current);
      if (running) next.add(who);
      else next.delete(who);
      return next;
    });
  }, []);

  const takeRebuild = useCallback(() => {
    if (!rebuildOwed.current) return false;
    rebuildOwed.current = false;
    return true;
  }, []);

  const value = enabled ? { enabled, prices, afterPrices, takeRebuild, rebuilding: rebuilders.size > 0, report } : OFF;
  return <AutoUpdateContext.Provider value={value}>{children}</AutoUpdateContext.Provider>;
}

/**
 * The page-open flow's price refresh as a page outside the analytics shell sees it (WP32 phase 1:
 * the Instrument prices page shows that matching runs, and reloads its rows once it settled with
 * `afterPrices: "rebuild"`; with `"built"` the flow has refreshed the page itself). Read only.
 */
export function usePageOpenPrices(): Pick<PageOpenFlow, "prices" | "afterPrices"> {
  const flow = useContext(AutoUpdateContext);
  return { prices: flow.prices, afterPrices: flow.afterPrices };
}

/** Whether automatic updates (and so price refreshes) run on this page: on inside the analytics shell, off on demo data. */
export function useAutomaticUpdatesEnabled(): boolean {
  return useContext(AutoUpdateContext).enabled;
}

/**
 * What the evidence strip's Refresh (WP31) needs from the page-open flow. `blocked` while the
 * page's own refresh has not answered (past its display deadline too: its answer still decides
 * whether a rebuild is owed) or its automatic rebuild runs, so a press never races either.
 * `takeRebuild` is the page load's ticket: a press that leads to a rebuild takes it, so no
 * automatic rebuild starts beside or after it; the press does not need it to rebuild.
 */
export function useRefreshGate(): { blocked: boolean; takeRebuild: () => boolean } {
  const flow = useContext(AutoUpdateContext);
  return { blocked: flow.enabled && (flow.prices !== "settled" || flow.afterPrices === "pending" || flow.rebuilding), takeRebuild: flow.takeRebuild };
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
 * `GET /api/analytics/status` until that build's run is active instead. When that build ends
 * but the valuation still does not match its inputs (it read them before this update's reason,
 * such as a refresh's new prices), the update is not done: one unforced request follows once the
 * build's lease has ended, a second BUSY is followed once more, and the build then stored is
 * final (`updateStep`'s `stale`). Failures of the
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
  /** The rebuild a price refresh owes, held in page memory while this hook runs it (`holdOwedRebuild`). */
  const held = useRef<PriceOperation | null>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (timer.current) clearTimeout(timer.current);
      // Gone before the owed rebuild (or the build it follows) finished: hand it back, so the page
      // navigated to runs it rather than lose it to the tab's update throttle.
      if (held.current) handBackOwedRebuild(held.current);
      held.current = null;
    };
  }, []);

  const run = useCallback(
    (from: Valuation | null, isAutomatic: boolean, owedByRefresh = false) => {
      const fromSignature = signatureOf(from);
      // Whether the one unforced retry after a followed build ended stale has been sent.
      let retried = false;
      const hold = owedByRefresh ? holdOwedRebuild() : null;
      if (hold) held.current = hold;
      /** The update has finished (done or failed): what the refresh owed is no longer owed. */
      const settle = () => {
        if (!hold) return;
        releaseOwedRebuild(hold);
        if (held.current === hold) held.current = null;
      };

      async function poll(startedAt: number, sawUpdating: boolean) {
        if (!alive.current) return;
        let next = sawUpdating;
        try {
          const response = await fetch("/api/analytics/status", { cache: "no-store" });
          if (!alive.current) return;
          if (!response.ok) {
            settle();
            setPhase({
              kind: "failed",
              message: response.status === 401 || response.status === 403 ? requestFailureText(response.status) : "The update was requested, but its progress could not be checked. Refresh the page later."
            });
            return;
          }
          const observed = (await response.json()) as Valuation;
          next = sawUpdating || observed.state === "UPDATING";
          const step = updateStep(startRef.current, observed, next);
          // After the retry, a build that ends stale still includes what this update was asked
          // for: its lease was taken after the first followed build had ended.
          if (step === "done" || (step === "stale" && retried)) {
            settle();
            setPhase({ kind: "done", from: fromSignature, built: true });
            router.refresh();
            return;
          }
          if (step === "stale") {
            // The build followed has ended without matching the inputs: it began before this
            // update's reason (a refresh's prices). One unforced rebuild is still owed, now that
            // its lease has ended; a second BUSY is followed once more, and that build is final.
            retried = true;
            startRef.current = observed;
            void request(false, startedAt);
            return;
          }
          if (step === "failed") {
            settle();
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

      /**
       * Posts the recompute (`forced`: no body), and follows a build already running when it
       * answers BUSY. `followingSince` keeps the polling cadence of a follow already under way.
       */
      async function request(forced: boolean, followingSince: number | null) {
        setPhase({ kind: "requesting" });
        let answer: RecomputeAnswer;
        try {
          // The manual request sends no body (a forced rebuild); the automatic one, and the retry
          // after a followed build ended stale, ask for a rebuild only when the inputs changed.
          const init: RequestInit = forced
            ? { method: "POST", cache: "no-store" }
            : { method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ force: false }) };
          const response = await fetch("/api/analytics/recompute", init);
          if (!alive.current) return;
          if (!response.ok) {
            settle();
            setPhase({ kind: "failed", message: requestFailureText(response.status) });
            return;
          }
          answer = ((await response.json().catch(() => ({}))) ?? {}) as RecomputeAnswer;
        } catch {
          if (!alive.current) return;
          settle();
          setPhase({ kind: "failed", message: "The update could not be finished. Check your connection and try again." });
          return;
        }
        if (!alive.current) return;
        if (answer.result?.status !== "BUSY") settle();
        if (!retried && changedNothing(answer, from)) {
          // The stored valuation is the one the page shows and it matches its inputs (a rebuild owed
          // only because a refresh's outcome was unknown): nothing to show, so no page refresh.
          setPhase({ kind: "idle" });
          return;
        }
        if (answer.result?.status !== "BUSY") {
          // After a retry the stored build is newer than the page's even when this answer skipped
          // (another request built it): the page's refresh brings it.
          setPhase({ kind: "done", from: fromSignature, built: answer.result?.status === "BUILT" || retried });
          router.refresh();
          return;
        }
        // Another build is already running: follow it rather than start a second one.
        setPhase({ kind: "waiting", building: true });
        const startedAt = followingSince ?? Date.now();
        timer.current = setTimeout(() => void poll(startedAt, true), UPDATE_POLL_MS);
      }

      async function go() {
        startRef.current = from;
        setAutomatic(isAutomatic);
        await request(!isAutomatic, null);
      }

      void go();
    },
    [router]
  );

  // Nothing starts while the page's price refresh runs (WP30) or until its requests have
  // answered, nor during a mount whose prepare step already built the valuation (its refreshed
  // page is on the way). When the refresh says the valuation no longer matches its inputs, one
  // update runs whether the page opened current, stale, or not built (never after a failed
  // build, nor while one runs).
  const owed = flow.afterPrices === "rebuild" && (valuation?.state === "CURRENT" || shouldAutoUpdate(valuation));
  const eligible =
    auto && autoEnabled && flow.prices === "settled" && flow.afterPrices !== "pending" && flow.afterPrices !== "built" && (shouldAutoUpdate(valuation) || owed);
  const takeRebuild = flow.takeRebuild;
  useEffect(() => {
    // The first eligible state this mount sees starts one update or is throttled; never again,
    // so a build that leaves the valuation out of date cannot start a loop. The page load's one
    // automatic update is handed out by `takeRebuild` (page memory, so two consumers start one
    // even with storage blocked). The update a price refresh owes is bounded by the refresh's own
    // throttle, so the tab's update throttle does not hold it off; it is still recorded. It stays in
    // page memory until it has finished (`holdOwedRebuild`), and is handed back when this page goes
    // first, so the page navigated to runs it under the same bounded rule.
    if (!eligible || autoSeen.current) return;
    autoSeen.current = true;
    if (owed) {
      if (!takeRebuild()) return;
      claimAutoUpdate();
    } else if (!claimAutoUpdate() || !takeRebuild()) return;
    run(valuation, true, owed);
  }, [eligible, owed, takeRebuild, run, valuation]);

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

/** What a press of the evidence strip's Refresh came to (WP31, `refreshPricesNow`). */
export type ManualRefreshOutcome =
  /** New prices or a rebuilt valuation: the page was refreshed. */
  | "UPDATED"
  /** Nothing changed and the valuation already matched its inputs (or every listing was inside its minimum gap). */
  | "NOTHING_NEW"
  /**
   * The price provider refused for now (its 429). Anything the refresh stored before the refusal
   * was rebuilt when the valuation no longer matched, and the page was refreshed.
   */
  | "RATE_LIMITED"
  /**
   * The refresh did not answer, failed, or market data is off. A stale valuation was still rebuilt,
   * and so was one the refresh may have changed before it ended without an answer.
   */
  | "FAILED"
  /** The refresh answered, but the rebuild it led to failed; the page was refreshed so the strip shows the failure. */
  | "BUILD_FAILED"
  /** The page went away before the refresh finished. */
  | "GONE";

/** How following a running build ended (`followRunningBuild`); `observed` is the run then active. */
type FollowEnd = { end: "done"; observed: Valuation } | { end: "stale"; observed: Valuation } | { end: "failed" } | { end: "gone" };

/**
 * Follows a build another request is running (the recompute answered BUSY) through
 * `GET /api/analytics/status`, at the cadence `useValuationUpdate` uses (counted from
 * `startedAt`), until a newer build is stored that matches its inputs (`done`) or does not
 * (`stale`, `updateStep`), the build fails (`failed`), or the page goes away (`gone`).
 */
async function followRunningBuild(start: Valuation | null, alive: () => boolean, startedAt: number): Promise<FollowEnd> {
  let sawUpdating = true;
  for (;;) {
    const delay = Date.now() - startedAt > UPDATE_SLOW_AFTER_MS ? UPDATE_SLOW_POLL_MS : UPDATE_POLL_MS;
    await new Promise((resolve) => setTimeout(resolve, delay));
    if (!alive()) return { end: "gone" };
    try {
      const response = await fetch("/api/analytics/status", { cache: "no-store" });
      if (!alive()) return { end: "gone" };
      if (!response.ok) return { end: "failed" };
      const observed = (await response.json()) as Valuation;
      sawUpdating = sawUpdating || observed.state === "UPDATING";
      const step = updateStep(start, observed, sawUpdating);
      if (step === "done" || step === "stale") return step === "done" ? { end: "done", observed } : { end: "stale", observed };
      if (step === "failed") return { end: "failed" };
    } catch {
      /* A transient network error: keep following. */
    }
  }
}

/**
 * The unforced rebuild a refresh leads to (`{ "force": false }`), following a running build when
 * BUSY. A build that was followed and ended stale read its inputs before the refresh stored its
 * prices, so the rebuild is still owed: one more unforced request goes once that build's lease
 * has ended. A second BUSY is followed once more and its build is final whatever its state: its
 * lease was taken after the first build had ended, so it read the refresh's prices. `built` only
 * when a build that includes the refresh is stored (or the stored one already matched);
 * `unchanged` when the first request skipped and named the current run the page shows
 * (`changedNothing`), so the page has nothing new to show.
 */
async function rebuildIfStale(start: Valuation | null, alive: () => boolean): Promise<"built" | "unchanged" | "failed" | "gone"> {
  let from = start;
  let followingSince: number | null = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let answer: RecomputeAnswer;
    try {
      const response = await fetch("/api/analytics/recompute", {
        method: "POST",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ force: false })
      });
      if (!alive()) return "gone";
      if (!response.ok) return "failed";
      answer = ((await response.json().catch(() => ({}))) ?? {}) as RecomputeAnswer;
    } catch {
      return alive() ? "failed" : "gone";
    }
    // BUILT, or SKIPPED_UNCHANGED when another request already made it current: either way the
    // stored valuation is now the current one.
    if (answer.result?.status !== "BUSY") return attempt === 0 && changedNothing(answer, start) ? "unchanged" : "built";
    followingSince ??= Date.now();
    const followed = await followRunningBuild(from, alive, followingSince);
    if (followed.end === "failed" || followed.end === "gone") return followed.end;
    if (followed.end === "done" || attempt > 0) return "built";
    from = followed.observed;
  }
  return "built";
}

/** Whether a refresh answer says any close, quote, or rate was stored or changed. */
function refreshChangedPrices(answer: PriceRefreshAnswer): boolean {
  const counts = [answer.closesStored, answer.quotesChanged, answer.ratesChanged, answer.listingsUpdated];
  return answer.status === "UPDATED" || counts.some((n) => typeof n === "number" && n > 0);
}

/**
 * A press of Refresh (WP31): the page-open flow's price refresh with `trigger: "manual"` (the
 * server asks the provider only for listings and pairs last asked a minute or more ago), then,
 * when the answer says the valuation no longer matches its inputs (for whatever reason, and
 * whatever the answer's status: a refresh the provider refused part-way may have stored prices
 * first), one unforced rebuild, following a build already running (and retrying once when that
 * build ended without the refresh's prices, `rebuildIfStale`); then a page refresh when anything
 * new was stored. A request that ended with no answer after it may have stored prices
 * (`refreshOutcomeUncertain`) owes the same unforced rebuild before the control says it couldn't
 * refresh; the page is refreshed only when that rebuild changed what it shows. The status then
 * decides only what the control says. `onStep` says which phase is running ("prices", then "figures" during the rebuild).
 * Nothing here polls on a timer except while following a build another request runs.
 *
 * The press is the user's own request, so neither the tab's throttles nor the page load's rebuild
 * ticket hold it back, and it reads no browser storage. Its rebuild takes the ticket when it is
 * still there (`takeRebuild`), so the page's automatic rebuild does not start beside or after it;
 * a build already running answers BUSY and is followed, never doubled. The request has no
 * deadline: like the page-open refresh it is followed to its answer (the route's `maxDuration`
 * bounds it), and the control says what is running until then. It is the page's operation while it
 * runs: if the control goes (the user moved to another page), the page now open follows it and
 * applies its answer (one rebuild when the valuation is stale), instead of starting another. It
 * stays the page's operation through its rebuild, so a control that goes during the recompute or
 * the follow of a build already running hands the rebuild to that page (`handBackOwedRebuild`).
 */
export async function refreshPricesNow({
  valuation,
  alive,
  refreshPage,
  onStep,
  takeRebuild
}: {
  valuation: Valuation | null;
  /** False once the control is gone: nothing more is requested and the page is not refreshed. */
  alive: () => boolean;
  refreshPage: () => void;
  onStep?: (step: "prices" | "figures") => void;
  /** The page load's rebuild ticket (`useRefreshGate`), taken before the rebuild; its answer does not matter. */
  takeRebuild?: () => boolean;
}): Promise<ManualRefreshOutcome> {
  onStep?.("prices");
  const op = beginOperation();
  const shown = setTimeout(() => stopShowing(op), PRICE_REFRESH_WAIT_MS);
  const response = await postPriceRefresh("manual");
  clearTimeout(shown);
  const answer = response.kind === "answer" ? response.answer : null;
  // A rebuild is owed when the answer says the valuation no longer matches its inputs, whatever its
  // status (a refresh the provider refused part-way may have stored prices first), and when the
  // request ended with no answer after it may have stored some (`refreshOutcomeUncertain`).
  const uncertain = refreshOutcomeUncertain(response);
  const owed = answer?.valuationStale === true || uncertain;
  if (!alive()) {
    // The control has gone: the page open now (or the next to open) applies the answer.
    finishOperation(op, owed ? "rebuild" : "none");
    return "GONE";
  }
  if (!owed) {
    // The control answers for its own refresh; no page is left to follow it.
    finishOperation(op, "none");
    // Refused before any work (`refreshOutcomeUncertain`): nothing was stored.
    if (response.kind === "refused") return response.status === 429 ? "RATE_LIMITED" : "FAILED";
  }
  // The status decides only what the control says. What the refresh stored is rebuilt and shown
  // whatever it is: a refresh whose later request the provider refused (`RATE_LIMITED`) may have
  // stored quotes, rates, or closes from its earlier ones, and answers `valuationStale` for them.
  const refused: ManualRefreshOutcome | null =
    answer === null
      ? "FAILED"
      : answer.status === "RATE_LIMITED"
        ? "RATE_LIMITED"
        : answer.status === "FAILED" || answer.status === "DISABLED"
          ? "FAILED"
          : null;
  if (owed) {
    // The rebuild stays the page's operation until it has finished: if the control goes during the
    // recompute or the follow of a build already running, the page navigated to (which follows this
    // operation) runs the owed rebuild itself, with its own ticket. Pages do not show it as running.
    stopShowing(op);
    onStep?.("figures");
    takeRebuild?.();
    const rebuilt = await rebuildIfStale(valuation, alive);
    if (rebuilt === "gone") {
      handBackOwedRebuild(op);
      return "GONE";
    }
    releaseOwedRebuild(op);
    if (!alive()) return "GONE";
    // A rebuild owed only because the refresh's outcome was unknown, which built nothing the page
    // does not show, leaves the page as it is.
    if (answer === null && rebuilt === "unchanged") return "FAILED";
    refreshPage();
    return refused ?? (rebuilt === "failed" ? "BUILD_FAILED" : "UPDATED");
  }
  if (answer && refreshChangedPrices(answer)) {
    refreshPage();
    return refused ?? "UPDATED";
  }
  return refused ?? "NOTHING_NEW";
}
