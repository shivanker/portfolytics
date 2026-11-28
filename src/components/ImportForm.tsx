"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

type PrepareResponse = {
  status: "WORKING" | "DONE" | "DISABLED";
  instrumentsPending: number;
  listingsPending: number;
};

/** Calls made at most while preparing market data after a commit (each is a few seconds). */
const MAX_PREPARE_CALLS = 30;

type Preview = {
  id: string;
  rowCount: number;
  insertedCount: number;
  duplicateCount: number;
  conflictCount: number;
  errorCount: number;
};

export function ImportForm() {
  const router = useRouter();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [preparing, setPreparing] = useState<string | null>(null);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoading(true);
    setError(null);
    setPreview(null);
    const form = new FormData(event.currentTarget);
    const response = await fetch("/api/imports/preview", { method: "POST", body: form });
    setLoading(false);
    const body = await response.json();
    if (!response.ok) {
      setError(body.error ?? "Import preview failed");
      return;
    }
    setPreview(body);
  }

  async function commit() {
    if (!preview) return;
    setLoading(true);
    const response = await fetch(`/api/imports/${preview.id}/commit`, { method: "POST" });
    if (!response.ok) {
      setLoading(false);
      const body = await response.json();
      setError(body.error ?? "Commit failed");
      return;
    }
    await prepareMarketData();
    setLoading(false);
    router.refresh();
  }

  /**
   * Finds market listings and price history for the newly imported instruments in short calls,
   * then rebuilds the valuation. The import already stands; valuation uses trade-price
   * estimates for anything still without closes, so a failure here is not an error.
   */
  async function prepareMarketData() {
    setPreparing("Preparing market data...");
    try {
      for (let call = 0; call < MAX_PREPARE_CALLS; call++) {
        const response = await fetch("/api/market-data/prepare", { method: "POST" });
        if (!response.ok) break;
        const body = (await response.json()) as PrepareResponse;
        if (body.status !== "WORKING") break;
        setPreparing(`Preparing market data: ${body.instrumentsPending} instruments to look up, ${body.listingsPending} price histories to fetch...`);
      }
    } catch {
      // Leave it to the next import or Update now.
    } finally {
      setPreparing(null);
    }
  }

  return (
    <div className="rounded-lg border border-line bg-panel p-5">
      <h2 className="text-lg font-semibold">CSV import</h2>
      <form className="mt-5 grid gap-4 md:grid-cols-2" onSubmit={submit}>
        <label className="text-sm font-medium">
          Institution
          <select className="mt-1 w-full rounded border-line" name="institutionSlug" defaultValue="trading212">
            <option value="trading212">Trading 212</option>
            <option value="ibkr">IBKR</option>
            <option value="schwab">Charles Schwab</option>
            <option value="fidelity_netbenefits">Fidelity NetBenefits</option>
            <option value="hargreaves_lansdown">Hargreaves Lansdown</option>
            <option value="aviva_mymoney">Aviva MyMoney</option>
            <option value="legal_and_general">Legal &amp; General</option>
            <option value="manual">Manual</option>
          </select>
        </label>
        <label className="text-sm font-medium">
          Account type
          <select className="mt-1 w-full rounded border-line" name="accountType" defaultValue="ISA">
            <option value="ISA">ISA</option>
            <option value="GIA">GIA</option>
            <option value="PENSION">Pension</option>
            <option value="EQUITY_COMP">Equity comp</option>
            <option value="OTHER">Other</option>
          </select>
        </label>
        <label className="text-sm font-medium">
          Account name
          <input className="mt-1 w-full rounded border-line" name="accountName" required />
        </label>
        <label className="text-sm font-medium">
          Durable account key
          <input
            className="mt-1 w-full rounded border-line"
            name="durableAccountKey"
            placeholder="Broker account number if available"
          />
        </label>
        <label className="text-sm font-medium">
          Account currency
          <input className="mt-1 w-full rounded border-line" name="accountCurrency" defaultValue="GBP" />
        </label>
        <label className="text-sm font-medium">
          CSV file
          <input className="mt-1 w-full rounded border border-line p-2" name="file" type="file" accept=".csv,text/csv" required />
        </label>
        <div className="md:col-span-2">
          <button className="focus-ring rounded bg-teal px-4 py-2 font-medium text-white" disabled={loading} type="submit">
            {loading ? "Checking..." : "Preview import"}
          </button>
        </div>
      </form>
      {error ? <p className="mt-4 rounded bg-red-50 p-3 text-sm text-red-700">{error}</p> : null}
      {preparing ? (
        <p className="mt-4 rounded bg-paper p-3 text-sm text-ink" role="status">
          {preparing}
        </p>
      ) : null}
      {preview ? (
        <div className="mt-5 rounded border border-line bg-paper p-4">
          <div className="grid gap-3 text-sm md:grid-cols-5">
            <span>{preview.rowCount} rows</span>
            <span>{preview.insertedCount} new</span>
            <span>{preview.duplicateCount} duplicates</span>
            <span>{preview.conflictCount} conflicts</span>
            <span>{preview.errorCount} invalid</span>
          </div>
          <button
            className="focus-ring mt-4 rounded bg-ink px-4 py-2 font-medium text-white disabled:opacity-60"
            disabled={loading || preview.errorCount > 0}
            onClick={commit}
            type="button"
          >
            Commit new rows
          </button>
        </div>
      ) : null}
    </div>
  );
}
