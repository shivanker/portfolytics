"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

/**
 * Discards one staged import (a preview never committed): its preview, rows, and uploaded file
 * are deleted; the ledger is unchanged. Asks first. Committed imports are rolled back instead.
 */
export function DiscardImportButton({ batchId, fetchImpl = fetch }: { batchId: string; fetchImpl?: typeof fetch }) {
  const router = useRouter();
  const [state, setState] = useState<"idle" | "confirm" | "working">("idle");
  const [error, setError] = useState<string | null>(null);

  async function discard() {
    setState("working");
    setError(null);
    let response: Response;
    try {
      response = await fetchImpl(`/api/imports/${encodeURIComponent(batchId)}/discard`, { method: "POST" });
    } catch {
      setError("Could not reach the server. Try again.");
      setState("idle");
      return;
    }
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      setError(body.error ?? "The preview could not be discarded.");
      setState("idle");
      return;
    }
    setState("idle");
    router.refresh();
  }

  if (state === "confirm") {
    return (
      <span className="flex flex-wrap items-center gap-2">
        <span className="text-xs">Delete this preview and its uploaded file? The ledger is not changed.</span>
        <button className="focus-ring rounded bg-berry px-2 py-1 text-xs font-medium text-white" onClick={discard} type="button">
          Discard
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
        {state === "working" ? "Discarding..." : "Discard"}
      </button>
      {error ? <span className="block text-xs text-red-700" role="alert">{error}</span> : null}
    </span>
  );
}
