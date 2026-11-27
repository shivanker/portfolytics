// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canUpdateNow, requestFailureText, UpdateNowButton, updateStep, UPDATE_POLL_MS } from "@/components/analytics/shared/UpdateNow";
import { UpdatingNotice } from "@/components/analytics/shared/ValuationStates";
import { EvidenceStrip } from "@/components/analytics/shared/EvidenceStrip";
import { demoTrust } from "@/lib/analytics/fixtures/demo";
import type { TrustSummary } from "@/lib/analytics/types";

const nav = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: nav.refresh, push: vi.fn(), replace: vi.fn() }) }));
vi.mock("@/components/SnapTradeSyncPanel", () => ({ SnapTradeSyncPanel: () => null }));

type V = TrustSummary["valuation"];
const stale: V = { state: "STALE", runId: "run-1", builtAt: "2026-11-20T05:00:00.000Z", valuationDate: "2026-11-20", latestPriceDate: "2026-11-19" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(() => {
  vi.useFakeTimers();
  nav.refresh.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("update now rules", () => {
  it("is offered only when the valuation is missing, out of date or failed", () => {
    expect(canUpdateNow(null)).toBe(true);
    expect(canUpdateNow({ state: "NOT_BUILT" })).toBe(true);
    expect(canUpdateNow({ state: "STALE" })).toBe(true);
    expect(canUpdateNow({ state: "FAILED" })).toBe(true);
    expect(canUpdateNow({ state: "CURRENT" })).toBe(false);
    expect(canUpdateNow({ state: "UPDATING" })).toBe(false);
  });

  it("is done when a new run is active, failed when a build fails after the request", () => {
    expect(updateStep(stale, { ...stale, state: "UPDATING" }, true)).toBe("waiting");
    expect(updateStep(stale, { state: "CURRENT", runId: "run-2", builtAt: "2026-11-21T05:00:00.000Z" }, true)).toBe("done");
    expect(updateStep(stale, { ...stale }, false)).toBe("waiting");
    expect(updateStep(stale, { ...stale, state: "FAILED" }, false)).toBe("failed");
    // An earlier failure is not this update's failure until a build has been seen running.
    const failed = { ...stale, state: "FAILED" as const };
    expect(updateStep(failed, failed, false)).toBe("waiting");
    expect(updateStep(failed, failed, true)).toBe("failed");
    expect(updateStep(null, { state: "CURRENT", runId: "run-1", builtAt: "2026-11-21T05:00:00.000Z" }, false)).toBe("done");
  });

  it("explains a refused request", () => {
    expect(requestFailureText(503)).toMatch(/job queue is unavailable/);
    expect(requestFailureText(401)).toMatch(/Sign in again/);
    expect(requestFailureText(500)).toBe("The update could not be started. Try again.");
  });
});

describe("Update now button", () => {
  it("renders nothing while the valuation is current", () => {
    const { container } = render(<UpdateNowButton valuation={{ ...stale, state: "CURRENT" }} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("posts the recompute, follows the status until the new run is active, then refreshes", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ jobId: "valuation-x" }, 202))
      .mockResolvedValueOnce(json({ ...stale, state: "UPDATING" }))
      .mockResolvedValueOnce(json({ ...stale, state: "CURRENT", runId: "run-2", builtAt: "2026-11-21T05:00:00.000Z" }));
    vi.stubGlobal("fetch", fetchMock);
    render(<UpdateNowButton valuation={stale} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Update now" })));
    expect(fetchMock).toHaveBeenNthCalledWith(1, "/api/analytics/recompute", expect.objectContaining({ method: "POST" }));
    expect(screen.getByRole("button", { name: "Updating…" })).toBeDisabled();
    await act(async () => vi.advanceTimersByTimeAsync(UPDATE_POLL_MS));
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/analytics/status", expect.anything());
    expect(screen.getByRole("status")).toHaveTextContent(/Building the valuation/);
    await act(async () => vi.advanceTimersByTimeAsync(UPDATE_POLL_MS));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status")).toHaveTextContent("Valuation updated.");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("says why when the request is refused, and offers to try again", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json({ error: "Something went wrong" }, 503)));
    render(<UpdateNowButton valuation={stale} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Update now" })));
    expect(screen.getByRole("status")).toHaveTextContent(/job queue is unavailable/);
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
  });

  it("reports a build that fails after the request", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(json({ jobId: "valuation-x" }, 202))
        .mockResolvedValueOnce(json({ ...stale, state: "UPDATING" }))
        .mockResolvedValueOnce(json({ ...stale, state: "FAILED" }))
    );
    render(<UpdateNowButton valuation={stale} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Update now" })));
    await act(async () => vi.advanceTimersByTimeAsync(UPDATE_POLL_MS * 2));
    expect(screen.getByRole("status")).toHaveTextContent("The update failed. The figures shown are from the previous build.");
    expect(nav.refresh).not.toHaveBeenCalled();
  });

  it("appears in the stale notice but not while a build is already running", () => {
    render(<UpdatingNotice valuation={stale} />);
    expect(screen.getByRole("button", { name: "Update now" })).toBeInTheDocument();
    cleanup();
    render(<UpdatingNotice valuation={{ ...stale, state: "UPDATING" }} />);
    expect(screen.queryByRole("button", { name: "Update now" })).not.toBeInTheDocument();
  });

  it("is in the expanded evidence strip when the valuation is out of date, and kept out of the way when current", () => {
    const expand = (container: HTMLElement) => {
      const details = container.querySelector("details")!;
      details.open = true;
      fireEvent(details, new Event("toggle"));
    };
    const first = render(<EvidenceStrip trust={{ ...demoTrust, valuation: stale }} />);
    expect(screen.queryByRole("button", { name: "Update now" })).not.toBeInTheDocument();
    expand(first.container);
    expect(screen.getByRole("button", { name: "Update now" })).toBeInTheDocument();
    cleanup();
    const second = render(<EvidenceStrip trust={{ ...demoTrust, valuation: { ...stale, state: "CURRENT" } }} />);
    expand(second.container);
    expect(screen.queryByRole("button", { name: "Update now" })).not.toBeInTheDocument();
  });
});
