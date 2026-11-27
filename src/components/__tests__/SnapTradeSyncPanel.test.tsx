// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SnapTradeSyncPanel } from "@/components/SnapTradeSyncPanel";
import type { SnapTradeSyncStatus } from "@/lib/snaptrade/sync-status";

const router = { refresh: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));

function snapshot(): SnapTradeSyncStatus {
  return {
    connection: { id: "connection-1", status: "ACTIVE" }, automatic: true, intervalMinutes: 15,
    provider: { checkedAt: "2026-09-14T14:48:13Z", accountCount: 1, transactionsPending: 1, holdingsPending: 0, holdingsUnavailable: 0 },
    latestRun: { id: "run-1", status: "SUCCEEDED", startedAt: "2026-09-14T14:48:12Z", finishedAt: "2026-09-14T14:48:16Z", responsesReceived: 4, inserted: 0, duplicates: 0, conflicts: 0, errors: 0 },
    job: null, queueUnavailable: false
  };
}
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });

beforeEach(() => {
  sessionStorage.clear();
  router.refresh.mockReset();
  vi.useFakeTimers();
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); sessionStorage.clear(); });

describe("SnapTrade sync status", () => {
  it("explains empty imports while initial history is pending and shows automatic retries", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response(snapshot())));
    await act(async () => { render(<SnapTradeSyncPanel />); });
    expect(screen.getByRole("status")).toHaveTextContent("Waiting for SnapTrade’s initial data");
    expect(screen.getByText(/still fetching transaction history for 1 account/)).toBeInTheDocument();
    expect(screen.getByText(/retries automatically about every 15 minutes/)).toBeInTheDocument();
    expect(screen.getByText(/0 transactions added/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sync now" })).toBeEnabled();
  });

  it("follows queued and running work through completion, refreshing the ledger without claiming pending history is ready", async () => {
    let current = snapshot();
    const fetchMock = vi.fn(async (url: string) => url === "/api/snaptrade/sync"
      ? response({ jobId: "sync-connection-1-manual-100" }, 202) : response(current));
    vi.stubGlobal("fetch", fetchMock);
    await act(async () => { render(<SnapTradeSyncPanel />); });
    current = { ...snapshot(), job: { state: "queued", runId: null } };
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Sync now" })); });
    expect(screen.getByRole("status")).toHaveTextContent("Sync queued");
    expect(screen.getByRole("button", { name: "Sync queued" })).toBeDisabled();
    current = { ...snapshot(), job: { state: "running", runId: "run-2" },
      latestRun: { ...snapshot().latestRun!, id: "run-2", status: "RUNNING", finishedAt: null } };
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(screen.getByRole("status")).toHaveTextContent("Syncing with SnapTrade");
    current = { ...snapshot(), job: { state: "completed", runId: "run-2" },
      latestRun: { ...snapshot().latestRun!, id: "run-2", finishedAt: "2026-09-14T15:03:16Z" } };
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(screen.getByRole("status")).toHaveTextContent("Waiting for SnapTrade’s initial data");
    expect(screen.getByRole("button", { name: "Sync now" })).toBeEnabled();
    expect(sessionStorage.getItem("portfolytics-pending-sync")).toBeNull();
    expect(router.refresh).toHaveBeenCalled();
  });

  it("shows auth failures and paused retries without promising another automatic sync", async () => {
    const failed = { ...snapshot(), automatic: false, connection: { id: "connection-1", status: "BROKEN" },
      latestRun: { ...snapshot().latestRun!, status: "FAILED", errors: 1 } };
    vi.stubGlobal("fetch", vi.fn(async () => response(failed)));
    await act(async () => { render(<SnapTradeSyncPanel />); });
    expect(screen.getByRole("status")).toHaveTextContent("connection needs attention");
    expect(screen.getByText(/Automatic sync is paused after an authentication rejection/)).toBeInTheDocument();
    expect(screen.queryByText(/retries automatically/)).not.toBeInTheDocument();
  });

  it("releases failed job tracking so a later scheduled success is visible", async () => {
    sessionStorage.setItem("portfolytics-pending-sync", "sync-connection-1-manual-100");
    let current: SnapTradeSyncStatus = { ...snapshot(), job: { state: "failed", runId: "run-1" },
      latestRun: { ...snapshot().latestRun!, status: "FAILED", errors: 1 } };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => response({ ...current,
      job: url.includes("jobId=") ? current.job : null })));
    await act(async () => { render(<SnapTradeSyncPanel />); });
    expect(sessionStorage.getItem("portfolytics-pending-sync")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Last sync failed");
    current = { ...snapshot(), intervalMinutes: 360,
      provider: { ...snapshot().provider!, transactionsPending: 0 },
      latestRun: { ...snapshot().latestRun!, id: "run-2", inserted: 2, finishedAt: "2026-09-14T15:03:16Z" } };
    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
    expect(screen.getByRole("status")).toHaveTextContent("Last sync completed");
    expect(screen.getByText(/Automatic syncs run about every six hours/)).toBeInTheDocument();
  });

  it("warns when polling fails and cancels an in-flight request on unmount", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new Error("offline")));
    let view: ReturnType<typeof render>;
    await act(async () => { view = render(<SnapTradeSyncPanel />); });
    expect(screen.getByRole("alert")).toHaveTextContent("Live status is temporarily unavailable");
    let signal: AbortSignal | undefined;
    vi.mocked(fetch).mockImplementation((_url, init) => {
      signal = init?.signal as AbortSignal;
      return new Promise(() => {});
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    view!.unmount();
    expect(signal?.aborted).toBe(true);
  });
});
