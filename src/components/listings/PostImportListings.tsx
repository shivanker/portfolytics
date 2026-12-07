"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { ListingSummary, SuggestListingsResponse } from "@/lib/listings/types";
import { listingRequest } from "@/components/listings/api";
import { isListingSummary, summarySentence } from "@/components/listings/review-model";
import { plural } from "@/lib/ui/format";

async function fetchSummary(batchId: string): Promise<ListingSummary | null> {
  const result = await listingRequest<unknown>(`/api/listings/summary?batch=${encodeURIComponent(batchId)}`, "GET");
  return result.ok && isListingSummary(result.data) ? result.data : null;
}

/**
 * The post-import step (docs/PLAN.md WP28 "The page"): once market data is prepared, how many of
 * the import's instruments are priced from market listings and how many want a look, with a link
 * to the review page. With WP29 it first asks suggestions for the summary's `suggestible`
 * instruments, one request at a time, and reads the summary again when one was published. A
 * failed summary prints nothing: the import itself already stands. `leftPending`: the form's
 * prepare loop ended with instruments still pending, so the pending sentence says they are matched
 * the next time the user opens Portfolytics (WP32 phase 1).
 */
export function PostImportListings({ batchId, leftPending = false, className = "" }: { batchId: string; leftPending?: boolean; className?: string }) {
  const [summary, setSummary] = useState<ListingSummary | null>(null);
  const [suggesting, setSuggesting] = useState(0);

  useEffect(() => {
    let alive = true;
    void (async () => {
      let current = await fetchSummary(batchId);
      if (!alive || !current) return;
      setSummary(current);
      const tokens = current.suggestible.slice(0, 5);
      if (tokens.length === 0) return;
      setSuggesting(tokens.length);
      let published = false;
      for (const token of tokens) {
        const result = await listingRequest<SuggestListingsResponse>("/api/listings/suggest", "POST", { instrumentToken: token });
        if (!alive) return;
        if (!result.ok) {
          if (result.status === 429 || result.status === 503 || result.status === 0) break;
          continue;
        }
        published ||= result.data.published;
        if (result.data.answer === "UNAVAILABLE" && result.data.unavailableReason !== "no_time") break;
      }
      if (published) {
        current = (await fetchSummary(batchId)) ?? current;
        if (!alive) return;
        setSummary(current);
      }
      setSuggesting(0);
    })();
    return () => {
      alive = false;
    };
  }, [batchId]);

  if (!summary) return null;
  const sentence = summarySentence(summary, { leftPending });
  if (!sentence) return null;
  return (
    <div className={`text-compact ${className}`} data-testid="post-import-listings">
      <p role="status" className="m-0">
        {sentence.text}{" "}
        <Link href="/instruments" className={sentence.wantsLook ? "link-action" : "row-link"}>
          {sentence.link}
          {sentence.wantsLook ? " →" : ""}
        </Link>
      </p>
      {suggesting > 0 ? (
        <p role="status" className="m-0 mt-1 text-muted">
          Looking for listings for {plural(suggesting, "instrument")} that have none…
        </p>
      ) : null}
    </div>
  );
}
