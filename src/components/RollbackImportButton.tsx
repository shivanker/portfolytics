"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

/**
 * Rolls back one committed import: removes exactly the ledger rows it added and the broker
 * evidence it stored. The server refuses while another committed import confirms them.
 */
export function RollbackImportButton({ batchId }: { batchId: string }) {
  const router = useRouter();
  const [state, setState] = useState<"idle" | "confirm" | "working">("idle");
  const [error, setError] = useState<string | null>(null);

  async function rollback() {
    setState("working");
    setError(null);
    const response = await fetch(`/api/imports/${batchId}/rollback`, { method: "POST" });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      setError(body.error ?? "The rollback failed.");
      setState("idle");
      return;
    }
    setState("idle");
    router.refresh();
  }

  if (state === "confirm") {
    return (
      <span className="flex flex-wrap items-center gap-2">
        <span className="text-xs">Remove this import&apos;s rows and evidence?</span>
        <button className="focus-ring rounded bg-berry px-2 py-1 text-xs font-medium text-white" onClick={rollback} type="button">
          Roll back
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
        {state === "working" ? "Rolling back..." : "Roll back"}
      </button>
      {error ? <span className="block text-xs text-red-700" role="alert">{error}</span> : null}
    </span>
  );
}
