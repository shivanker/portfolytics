"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { TrustSummary } from "@/lib/analytics/types";
import { refreshPricesNow, useRefreshGate, type ManualRefreshOutcome } from "@/components/analytics/shared/UpdateNow";

type Valuation = Pick<TrustSummary["valuation"], "state" | "runId" | "builtAt">;

/** How long "Prices are up to date" stays before the control reads "Refresh" again. */
export const REFRESH_UP_TO_DATE_MS = 5_000;
/** How long the control stays disabled after the price provider said it is busy. */
export const REFRESH_RATE_LIMITED_MS = 2 * 60_000;

type RefreshState = "idle" | "prices" | "figures" | "upToDate" | "failed" | "rateLimited";

/** What the control says in each state (it replaces "Refresh" in place); null for the idle mark and word. */
export const REFRESH_TEXT: Record<Exclude<RefreshState, "idle">, string> = {
  prices: "Refreshing prices…",
  figures: "Updating figures…",
  upToDate: "Prices are up to date",
  failed: "Couldn't refresh prices. Try again.",
  rateLimited: "The price provider is busy. Try again in a few minutes."
};
/** Announced when a refresh brought new prices and the page refreshed. */
export const REFRESHED_ANNOUNCEMENT = "Prices refreshed";

/**
 * "↻ Refresh" at the end of the evidence strip's collapsed line (WP31, DESIGN_SPEC "Valuation
 * evidence"): asks for the newest quotes, live exchange rates, and closes of the user's listings
 * through the page-open flow's own refresh (`refreshPricesNow`, `trigger: "manual"`), rebuilds the
 * valuation once when it no longer matches its inputs, and refreshes the page. Never on a timer.
 *
 * The text replaces "Refresh" in place and is announced through a polite live region: "Refreshing
 * prices…" then "Updating figures…" (disabled, `aria-busy`), "Prices are up to date" for
 * `REFRESH_UP_TO_DATE_MS`, "Couldn't refresh prices. Try again." in loss ink, or the provider's
 * busy text (disabled for `REFRESH_RATE_LIMITED_MS`; whatever the refresh stored before the
 * provider refused is still rebuilt and the page refreshed, so the figures that did change show).
 * A refresh that brought new prices announces
 * "Prices refreshed" and the strip's time moves with the refreshed page. Disabled until the page's
 * own refresh has answered (also after the strip stops saying "updating" at its display deadline)
 * and while its automatic rebuild runs (`useRefreshGate`). A press's request is followed to its
 * answer, with no deadline of its own, so the words stay true while it runs. The caller decides
 * whether it shows (market data on, not demo data).
 */
export function RefreshPricesButton({ valuation, className = "" }: { valuation: Valuation | null; className?: string }) {
  const router = useRouter();
  const gate = useRefreshGate();
  const [state, setState] = useState<RefreshState>("idle");
  const [announcement, setAnnouncement] = useState("");
  const alive = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  /** Shows a state, announces its text, and returns to idle after `ms` when given. */
  function show(next: RefreshState, ms?: number, announce: string = next === "idle" ? "" : REFRESH_TEXT[next]) {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setState(next);
    setAnnouncement(announce);
    if (ms !== undefined) {
      timer.current = setTimeout(() => {
        timer.current = null;
        if (!alive.current) return;
        setState("idle");
        setAnnouncement("");
      }, ms);
    }
  }

  const working = state === "prices" || state === "figures";
  const disabled = working || state === "rateLimited" || gate.blocked;

  async function press() {
    if (disabled) return;
    const outcome: ManualRefreshOutcome = await refreshPricesNow({
      valuation,
      alive: () => alive.current,
      refreshPage: () => router.refresh(),
      takeRebuild: gate.takeRebuild,
      onStep: (step) => {
        if (alive.current) show(step);
      }
    });
    if (!alive.current) return;
    switch (outcome) {
      case "UPDATED":
        show("idle", undefined, REFRESHED_ANNOUNCEMENT);
        return;
      case "NOTHING_NEW":
        show("upToDate", REFRESH_UP_TO_DATE_MS);
        return;
      case "RATE_LIMITED":
        show("rateLimited", REFRESH_RATE_LIMITED_MS);
        return;
      case "FAILED":
        show("failed");
        return;
      case "BUILD_FAILED":
        // The refreshed page shows the failed build in the strip ("last build failed").
        show("idle");
        return;
      case "GONE":
        return;
    }
  }

  const tone = state === "failed" ? "font-[600] text-loss-ink" : state === "idle" ? "" : "text-muted";
  return (
    <span className={`inline-flex min-h-[24px] items-center ${className}`}>
      <button
        type="button"
        className={`link-action inline-flex items-center gap-1 whitespace-nowrap text-legend disabled:cursor-default disabled:no-underline disabled:opacity-70 max-sm:whitespace-normal max-sm:text-left max-sm:text-[11px] ${tone}`}
        disabled={disabled}
        aria-busy={working || undefined}
        // The idle control's name is "Refresh prices"; in every other state its words are its name.
        aria-label={state === "idle" ? "Refresh prices" : undefined}
        onClick={() => void press()}
      >
        {state === "idle" ? (
          <>
            <span aria-hidden="true">↻</span>
            <span>Refresh</span>
          </>
        ) : (
          REFRESH_TEXT[state]
        )}
      </button>
      <span role="status" aria-live="polite" className="sr-only">
        {announcement}
      </span>
    </span>
  );
}
