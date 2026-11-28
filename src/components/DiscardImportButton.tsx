"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

/**
 * Discards one staged import (a preview never committed): its preview, rows, and uploaded file
 * are deleted; the ledger is unchanged. Asks first. Committed imports are rolled back instead.
 * With `path`, deletes an upload that was never imported (`POST /api/uploads/[id]/delete`).
 */
export function DiscardImportButton({
  batchId,
  fetchImpl = fetch,
  path = `/api/imports/${encodeURIComponent(batchId)}/discard`,
  question = "Delete this preview and its uploaded file? The ledger is not changed.",
  failure = "The preview could not be discarded.",
  action = "Discard"
}: {
  batchId: string;
  fetchImpl?: typeof fetch;
  /** The route that deletes it (an upload that was never imported uses its own). */
  path?: string;
  question?: string;
  failure?: string;
  /** The button's word. */
  action?: string;
}) {
  const router = useRouter();
  const [state, setState] = useState<"idle" | "confirm" | "working">("idle");
  const [error, setError] = useState<string | null>(null);

  async function discard() {
    setState("working");
    setError(null);
    let response: Response;
    try {
      response = await fetchImpl(path, { method: "POST" });
    } catch {
      setError("Could not reach the server. Try again.");
      setState("idle");
      return;
    }
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      setError(body.error ?? failure);
      setState("idle");
      return;
    }
    setState("idle");
    router.refresh();
  }

  if (state === "confirm") {
    return (
      <span className="flex flex-wrap items-center gap-2">
        <span className="text-xs">{question}</span>
        <button className="focus-ring rounded bg-berry px-2 py-1 text-xs font-medium text-white" onClick={discard} type="button">
          {action}
        </button>
        <button className="focus-ring rounded border border-line px-2 py-1 text-xs" onClick={() => setState("idle")} type="button">
          Keep
        </button>
      </span>
    );
  }
  return (
    <span>
      <button className="focus-ring rounded border border-line px-2 py-1 text-xs disabled:opacity-60" disabled={state === "working"} onClick={() => setState("confirm")} type="button">
        {state === "working" ? "Working..." : action}
      </button>
      {error ? <span className="block text-xs text-red-700" role="alert">{error}</span> : null}
    </span>
  );
}
