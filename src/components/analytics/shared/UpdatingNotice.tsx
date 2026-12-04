"use client";

import type { TrustSummary } from "@/lib/analytics/types";
import { ValuationStatusPoller } from "@/components/analytics/shared/ValuationStatusPoller";
import { UpdateNowControl, useValuationUpdate } from "@/components/analytics/shared/UpdateNow";
import { formatInstant, formatLocalDate } from "@/lib/ui/format";

/**
 * The slim notice above a page's figures while its valuation is not current: out of date
 * (STALE), building in another request (UPDATING), or after a failed build (FAILED). An
 * out-of-date valuation updates by itself when the page opens (`useValuationUpdate` with
 * `auto`; at most once per page load, throttled per tab, off for demo data), and the notice
 * says so while it runs; the "Update now" button appears when no automatic update is running
 * (after a failed one, after a failed build, or while throttled). Renders nothing while the
 * valuation is current or not built.
 */
export function UpdatingNotice({ valuation }: { valuation: TrustSummary["valuation"] }) {
  // Called before any return, so the update's state survives the page moving between states.
  const update = useValuationUpdate(valuation, { auto: true });
  if (valuation.state === "CURRENT" || valuation.state === "NOT_BUILT") return null;
  const date = valuation.valuationDate ? formatLocalDate(valuation.valuationDate) : null;
  const autoRunning = update.automatic && update.running;
  const text = autoRunning
    ? `Updating valuations to include newer prices and ledger activity. Until it finishes, the figures below run to ${date ?? "an earlier date"}; this page refreshes by itself.`
    : valuation.state === "UPDATING"
      ? `Updating valuations. The figures below are from ${date ?? "the previous build"}${valuation.builtAt ? `, built ${formatInstant(valuation.builtAt)}` : ""}.`
      : valuation.state === "STALE"
        ? `These valuations run to ${date ?? "an earlier date"}. Newer ledger activity or prices are not included yet.`
        : `The latest valuation build failed. The figures below are from ${date ?? "the previous build"}.`;
  return (
    <div
      className={`mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-panel border px-4 py-2 text-compact ${valuation.state === "FAILED" ? "border-berry/40 bg-heat-neg-1 text-loss-ink" : "border-wash-line bg-wash text-ink"}`}
    >
      <p role="status" aria-live="polite" aria-busy={autoRunning || undefined} className="m-0">
        {text}
      </p>
      <ValuationStatusPoller valuation={valuation} />
      {autoRunning ? null : <UpdateNowControl update={update} />}
    </div>
  );
}
