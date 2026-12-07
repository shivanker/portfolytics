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

  it("tells a followed build that ended out of date apart from the update being done", () => {
    // A different run is stored, but the valuation still does not match its inputs: the build read
    // them before this update's reason, so the update is still owed.
    expect(updateStep(stale, { state: "STALE", runId: "run-2", builtAt: "2026-11-21T05:00:00.000Z" }, true)).toBe("stale");
    expect(updateStep(stale, { ...stale, builtAt: "2026-11-21T05:00:00.000Z" }, true)).toBe("stale");
    expect(updateStep(stale, { ...stale }, true)).toBe("waiting");
  });

  it("explains a failed request", () => {
    expect(requestFailureText(401)).toMatch(/Sign in again/);
    expect(requestFailureText(500)).toBe("The update failed. The figures shown are from the previous build.");
    expect(requestFailureText(504)).toMatch(/took too long/);
    expect(requestFailureText(400)).toBe("The update could not be started. Try again.");
  });
});

describe("Update now button", () => {
  it("renders nothing while the valuation is current", () => {
    const { container } = render(<UpdateNowButton valuation={{ ...stale, state: "CURRENT" }} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("posts the recompute, which builds inline, then refreshes without polling", async () => {
    const built: V = { ...stale, state: "CURRENT", runId: "run-2", builtAt: "2026-11-21T05:00:00.000Z" };
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ result: { status: "BUILT", runId: "run-2" }, valuation: built }));
    vi.stubGlobal("fetch", fetchMock);
    render(<UpdateNowButton valuation={stale} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Update now" })));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/analytics/recompute", expect.objectContaining({ method: "POST" }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status")).toHaveTextContent("Valuation updated.");
    await act(async () => vi.advanceTimersByTimeAsync(UPDATE_POLL_MS * 2));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("follows the status until the new run is active when another build was already running", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ result: { status: "BUSY" }, valuation: { ...stale, state: "UPDATING" } }))
      .mockResolvedValueOnce(json({ ...stale, state: "UPDATING" }))
      .mockResolvedValueOnce(json({ ...stale, state: "CURRENT", runId: "run-2", builtAt: "2026-11-21T05:00:00.000Z" }));
    vi.stubGlobal("fetch", fetchMock);
    render(<UpdateNowButton valuation={stale} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Update now" })));
    expect(fetchMock).toHaveBeenNthCalledWith(1, "/api/analytics/recompute", expect.objectContaining({ method: "POST" }));
    expect(screen.getByRole("button", { name: "Updating…" })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent(/already building the valuation/);
    await act(async () => vi.advanceTimersByTimeAsync(UPDATE_POLL_MS));
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/analytics/status", expect.anything());
    expect(screen.getByRole("status")).toHaveTextContent(/already building the valuation/);
    await act(async () => vi.advanceTimersByTimeAsync(UPDATE_POLL_MS));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status")).toHaveTextContent("Valuation updated.");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("retries once, unforced, when the build it followed ends out of date, and is done only after that", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ result: { status: "BUSY" }, valuation: { ...stale, state: "UPDATING" } }))
      .mockResolvedValueOnce(json({ ...stale, runId: "run-2", builtAt: "2026-11-21T05:00:00.000Z" }))
      .mockResolvedValueOnce(json({ result: { status: "BUILT", runId: "run-3" } }));
    vi.stubGlobal("fetch", fetchMock);
    render(<UpdateNowButton valuation={stale} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Update now" })));
    await act(async () => vi.advanceTimersByTimeAsync(UPDATE_POLL_MS));
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenNthCalledWith(3, "/api/analytics/recompute", expect.objectContaining({ body: JSON.stringify({ force: false }) }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status")).toHaveTextContent("Valuation updated.");
    await act(async () => vi.advanceTimersByTimeAsync(UPDATE_POLL_MS * 5));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("says why when the inline build fails, and offers to try again", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json({ error: "Something went wrong" }, 500)));
    render(<UpdateNowButton valuation={stale} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Update now" })));
    expect(screen.getByRole("status")).toHaveTextContent("The update failed. The figures shown are from the previous build.");
    expect(nav.refresh).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
  });

  it("reports a build it was following that fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(json({ result: { status: "BUSY" }, valuation: { ...stale, state: "UPDATING" } }))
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
