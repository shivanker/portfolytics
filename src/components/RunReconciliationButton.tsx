"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export function RunReconciliationButton() {
  const router = useRouter();
  const [loading, setLoading] = useState(false);

  async function run() {
    setLoading(true);
    await fetch("/api/reconciliation", { method: "POST" });
    setLoading(false);
    router.refresh();
  }

  return (
    <button
      className="focus-ring rounded bg-teal px-4 py-2 font-medium text-white disabled:opacity-60"
      disabled={loading}
      onClick={run}
      type="button"
    >
      {loading ? "Reconciling..." : "Run reconciliation"}
    </button>
  );
}
