"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { SnapTradeSyncStatus } from "@/lib/snaptrade/sync-status";

const storageKey = "portfolytics-pending-sync";

function rememberJob(jobId: string | null) {
  try {
    if (jobId) sessionStorage.setItem(storageKey, jobId);
    else sessionStorage.removeItem(storageKey);
  } catch { /* Status still works when browser storage is unavailable. */ }
}

export function SnapTradeSyncPanel() {
  const router = useRouter();
  const [status, setStatus] = useState<SnapTradeSyncStatus | null>(null);
  const [jobId, setJobId] = useState<string | null>(() => {
    try { return typeof window === "undefined" ? null : sessionStorage.getItem(storageKey); }
    catch { return null; }
  });
  const [requesting, setRequesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pollError, setPollError] = useState(false);
  const [pollVersion, setPollVersion] = useState(0);
  const lastFinished = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let controller: AbortController;

    async function poll() {
      controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      let interval = 5000;
      try {
        const response = await fetch(`/api/snaptrade/status${jobId ? `?jobId=${encodeURIComponent(jobId)}` : ""}`, {
          cache: "no-store", signal: controller.signal
        });
        if (stopped) return;
        if (response.status === 404 && jobId) {
          rememberJob(null);
          setJobId(null);
          return;
        }
        if (!response.ok) throw new Error("Status unavailable");
        const next: SnapTradeSyncStatus = await response.json();
        if (stopped) return;
        setStatus(next);
        setPollError(false);
        if (jobId && next.job?.state === "failed") {
          setError("The requested sync failed. Review the latest attempt below, then try again.");
        }
        if (jobId && (["completed", "failed", "unknown"].includes(next.job?.state ?? "") || !next.connection)) {
          rememberJob(null);
          setJobId(null);
        }
        const finished = next.latestRun?.finishedAt ?? null;
        if (lastFinished.current !== undefined && finished && finished !== lastFinished.current) router.refresh();
        lastFinished.current = finished;
        const busy = next.job?.state === "queued" || next.job?.state === "running" || next.latestRun?.status === "RUNNING";
        interval = busy ? 3000 : next.provider && (next.provider.transactionsPending > 0 || next.provider.holdingsPending > 0) ? 15000 : 30000;
      } catch {
        if (!stopped) setPollError(true);
      } finally {
        clearTimeout(timeout);
        if (!stopped) timer = setTimeout(poll, interval);
      }
    }

    void poll();
    return () => { stopped = true; clearTimeout(timer); controller?.abort(); };
  }, [jobId, pollVersion, router]);

  async function syncNow() {
    if (requesting) return;
    setRequesting(true);
    setError(null);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch("/api/snaptrade/sync", { method: "POST", signal: controller.signal });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? "Could not queue a sync. Please try again shortly.");
      if (typeof body.jobId !== "string") throw new Error("Could not confirm the queued sync. Refresh to check its status.");
      rememberJob(body.jobId);
      setJobId(body.jobId);
      setStatus((previous) => previous ? { ...previous, job: { state: "queued", runId: null } } : previous);
      setPollVersion((value) => value + 1);
    } catch (cause) {
      setError(cause instanceof Error && cause.name !== "AbortError" ? cause.message : "Could not reach Portfolytics. Please check the status before trying again.");
    } finally {
      clearTimeout(timeout);
      setRequesting(false);
    }
  }

  const provider = status?.provider;
  const run = status?.latestRun;
  const queued = Boolean(status && jobId && (!status.job || status.job.state === "queued"));
  const running = status?.job?.state === "running" || run?.status === "RUNNING";
  const failed = status?.job?.state === "failed" || run?.status === "FAILED";
  const partial = run?.status === "PARTIAL";
  const pending = Boolean(provider && (provider.transactionsPending > 0 || provider.holdingsPending > 0));
  const disabled = status?.connection?.status === "DISABLED";
  const broken = status?.connection?.status === "BROKEN";
  const title = !status ? "Loading sync status…" : queued ? "Sync queued" : running ? "Syncing with SnapTrade…" : disabled ? "Sync disabled"
    : broken ? "SnapTrade connection needs attention" : failed ? "Last sync failed" : partial ? "Last sync needs review"
      : pending ? "Waiting for SnapTrade’s initial data" : provider?.accountCount === 0 ? "No brokerage accounts found"
        : run ? "Last sync completed" : status ? "Ready to sync" : "Loading sync status…";

  return (
    <section className="rounded-lg border border-line bg-panel p-5" aria-label="SnapTrade sync">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold">SnapTrade sync</h2>
          <p role="status" className={`mt-2 font-medium ${failed || broken ? "text-red-700" : pending || partial ? "text-amber-800" : "text-slate-700"}`}>
            {title}
          </p>
        </div>
        <button className="focus-ring rounded border border-line px-4 py-2 font-medium disabled:opacity-50"
          type="button" onClick={syncNow} disabled={!status?.connection || disabled || requesting || queued || running}>
          {requesting ? "Queuing sync…" : queued ? "Sync queued" : running ? "Sync in progress…" : "Sync now"}
        </button>
      </div>
      {queued ? <p className="mt-2 text-sm text-slate-600">Waiting for the worker to start. This panel updates automatically.</p> : null}
      {running ? <p className="mt-2 text-sm text-slate-600">Fetching and processing broker responses. Progress updates automatically; you can leave this page.</p> : null}
      {pending && provider ? (
        <div className="mt-4 rounded bg-amber-50 p-3 text-sm text-amber-900">
          {provider.transactionsPending > 0 ? <p>SnapTrade is still fetching transaction history for {provider.transactionsPending} account{provider.transactionsPending === 1 ? "" : "s"}. Holdings and cash may arrive first; your ledger is incomplete until the history is imported.</p> : null}
          {provider.holdingsPending > 0 ? <p className={provider.transactionsPending ? "mt-2" : ""}>SnapTrade is still fetching holdings for {provider.holdingsPending} account{provider.holdingsPending === 1 ? "" : "s"}.</p> : null}
          <p className="mt-2">This is the provider status at the last check. Sync now reads the latest available data; it does not force SnapTrade to finish its broker-side fetch.</p>
        </div>
      ) : null}
      {provider?.holdingsUnavailable ? <p className="mt-3 text-sm text-amber-800">Broker holdings are unavailable for {provider.holdingsUnavailable} account{provider.holdingsUnavailable === 1 ? "" : "s"}; reconciliation may lack evidence.</p> : null}
      {provider?.accountCount === 0 ? <p className="mt-3 text-sm text-slate-600">Connect a brokerage through the SnapTrade portal in Settings, then sync again.</p> : null}
      {broken ? <p className="mt-3 text-sm text-red-700">Automatic sync is paused after an authentication rejection. Verify and re-save your credentials in Settings, then try again.</p>
        : failed || partial ? <p className="mt-3 text-sm text-amber-800">Some data could not be imported. Review <a className="underline" href="/imports">Imports</a> and try syncing again. Existing ledger data is retained.</p> : null}
      {run ? (
        <div className="mt-4 text-sm text-slate-600">
          <p>{run.finishedAt ? "Last attempt finished" : "Current attempt started"}: <time dateTime={run.finishedAt ?? run.startedAt}>{new Date(run.finishedAt ?? run.startedAt).toLocaleString()}</time></p>
          <p className="mt-1">{run.responsesReceived} broker responses · {run.inserted} transactions added · {run.duplicates} duplicates skipped · {run.conflicts} conflicts · {run.errors} errors</p>
          {run.conflicts > 0 ? <a className="mt-1 inline-block underline" href="/imports">Review import conflicts</a> : null}
        </div>
      ) : null}
      {provider ? <p className="mt-2 text-xs text-slate-500">Provider readiness checked: <time dateTime={provider.checkedAt}>{new Date(provider.checkedAt).toLocaleString()}</time></p> : null}
      {status?.automatic ? <p className="mt-4 text-sm text-slate-600">{status.intervalMinutes === 15
        ? "Portfolytics retries automatically about every 15 minutes while SnapTrade prepares the initial data. You can leave this page, or use Sync now to check sooner."
        : "Automatic syncs run about every six hours. The scheduler checks every 15 minutes; Sync now checks sooner."}</p>
        : status?.connection && !broken ? <p className="mt-4 text-sm text-slate-600">Automatic sync is paused for this connection.</p> : null}
      {pollError || status?.queueUnavailable ? <p role="alert" className="mt-3 text-sm text-amber-800">Live status is temporarily unavailable. Any saved results shown may be out of date; this panel will retry.</p> : null}
      {error ? <p role="alert" className="mt-3 text-sm text-red-700">{error}</p> : null}
    </section>
  );
}
