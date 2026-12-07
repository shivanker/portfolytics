// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTO_UPDATE_STORAGE_KEY,
  AUTO_UPDATE_THROTTLE_MS,
  AutoValuationUpdates,
  claimAutoUpdate,
  PRICE_REFRESH_STORAGE_KEY,
  shouldAutoUpdate,
  UPDATE_POLL_MS,
  forgetPriceOperation
} from "@/components/analytics/shared/UpdateNow";
import { NotBuiltState, UpdatingNotice } from "@/components/analytics/shared/ValuationStates";
import type { TrustSummary } from "@/lib/analytics/types";

const nav = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: nav.refresh, push: vi.fn(), replace: vi.fn() }) }));

/** Synthetic valuation states. */
type V = TrustSummary["valuation"];
const stale: V = { state: "STALE", runId: "run-1", builtAt: "2026-11-20T05:00:00.000Z", valuationDate: "2026-11-20", latestPriceDate: "2026-11-19" };
const notBuilt: V = { state: "NOT_BUILT", runId: null, builtAt: null, valuationDate: null, latestPriceDate: null };
const rebuilt: V = { state: "CURRENT", runId: "run-2", builtAt: "2026-11-21T05:00:00.000Z", valuationDate: "2026-11-21", latestPriceDate: "2026-11-20" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** As the analytics shell renders its content: automatic updates on (off for demo data). */
const Shell = ({ children, enabled = true }: { children: ReactNode; enabled?: boolean }) => <AutoValuationUpdates enabled={enabled}>{children}</AutoValuationUpdates>;
const recomputeCalls = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.filter(([url]) => url === "/api/analytics/recompute");
/** Mounts the notice and lets its effects and the mocked request settle. */
async function mount(node: ReactNode) {
  let view: ReturnType<typeof render> | undefined;
  await act(async () => {
    view = render(node);
  });
  return view!;
}

beforeEach(() => {
  vi.useFakeTimers();
  nav.refresh.mockReset();
  window.sessionStorage.clear();
  // These cases are about the rebuild: the tab refreshed its prices just now, so the page-open
  // price refresh (WP30, `price-refresh.test.tsx`) is throttled and settles at once.
  window.sessionStorage.setItem(PRICE_REFRESH_STORAGE_KEY, String(Date.now()));
});
afterEach(() => {
  // The tab's price refresh lives in page memory; each test is a fresh page load.
  forgetPriceOperation();
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("automatic update rules", () => {
  it("starts only for an out-of-date or unbuilt valuation", () => {
    expect(shouldAutoUpdate({ state: "STALE" })).toBe(true);
    expect(shouldAutoUpdate({ state: "NOT_BUILT" })).toBe(true);
    expect(shouldAutoUpdate({ state: "FAILED" })).toBe(false);
    expect(shouldAutoUpdate({ state: "UPDATING" })).toBe(false);
    expect(shouldAutoUpdate({ state: "CURRENT" })).toBe(false);
    expect(shouldAutoUpdate(null)).toBe(false);
  });

  it("claims one automatic update per tab per throttle window", () => {
    const t = 1_800_000_000_000;
    expect(claimAutoUpdate(t)).toBe(true);
    expect(window.sessionStorage.getItem(AUTO_UPDATE_STORAGE_KEY)).toBe(String(t));
    expect(claimAutoUpdate(t + 1_000)).toBe(false);
    expect(claimAutoUpdate(t + AUTO_UPDATE_THROTTLE_MS - 1)).toBe(false);
    expect(claimAutoUpdate(t + AUTO_UPDATE_THROTTLE_MS)).toBe(true);
    // A stamp from the future (a clock change) does not hold updates off.
    window.sessionStorage.setItem(AUTO_UPDATE_STORAGE_KEY, String(t + 10 * AUTO_UPDATE_THROTTLE_MS));
    expect(claimAutoUpdate(t)).toBe(true);
    window.sessionStorage.setItem(AUTO_UPDATE_STORAGE_KEY, "not a number");
    expect(claimAutoUpdate(t)).toBe(true);
  });

  it("still allows the page load's one attempt when sessionStorage is blocked", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(claimAutoUpdate()).toBe(true);
    expect(claimAutoUpdate()).toBe(true);
  });
});

describe("the stale notice updates by itself", () => {
  it("starts one unforced update when the page opens, says so, and refreshes when it is stored", async () => {
    let answer!: (response: Response) => void;
    const fetchMock = vi.fn().mockReturnValueOnce(new Promise<Response>((resolve) => (answer = resolve)));
    vi.stubGlobal("fetch", fetchMock);
    await mount(
      <Shell>
        <UpdatingNotice valuation={stale} />
      </Shell>
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/analytics/recompute");
    expect(init).toMatchObject({ method: "POST", headers: { "Content-Type": "application/json" } });
    expect(JSON.parse(String(init.body))).toEqual({ force: false });
    // While it runs: what is happening and which date the figures run to, and no button.
    const status = screen.getByText(/Updating valuations to include newer prices and ledger activity/);
    expect(status).toHaveAttribute("role", "status");
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(status).toHaveTextContent("the figures below run to 20 Nov 2026");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    await act(async () => answer(json({ result: { status: "BUILT", runId: "run-2" }, valuation: rebuilt })));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(window.sessionStorage.getItem(AUTO_UPDATE_STORAGE_KEY)).not.toBeNull();
  });

  it("does not start again on the same page when the build leaves the valuation out of date", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({ result: { status: "BUILT", runId: "run-2" }, valuation: { ...stale, runId: "run-2" } }));
    vi.stubGlobal("fetch", fetchMock);
    const view = await mount(
      <Shell>
        <UpdatingNotice valuation={stale} />
      </Shell>
    );
    expect(recomputeCalls(fetchMock)).toHaveLength(1);
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    // The refresh brings a newer build that is out of date again (prices arrived meanwhile),
    // and the throttle has run out: still no second automatic request on this page.
    vi.setSystemTime(Date.now() + AUTO_UPDATE_THROTTLE_MS * 2);
    await act(async () =>
      view.rerender(
        <Shell>
          <UpdatingNotice valuation={{ ...stale, runId: "run-2", builtAt: "2026-11-21T05:00:00.000Z" }} />
        </Shell>
      )
    );
    await act(async () => vi.advanceTimersByTimeAsync(UPDATE_POLL_MS * 4));
    expect(recomputeCalls(fetchMock)).toHaveLength(1);
    // The manual button is offered again instead.
    expect(screen.getByRole("button", { name: "Update now" })).toBeEnabled();
    expect(screen.getByText(/These valuations run to 20 Nov 2026/)).toBeInTheDocument();
  });

  it("honours the per-tab throttle: a page opened just after an automatic attempt offers the button instead", async () => {
    window.sessionStorage.setItem(AUTO_UPDATE_STORAGE_KEY, String(Date.now() - 30_000));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await mount(
      <Shell>
        <UpdatingNotice valuation={stale} />
      </Shell>
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByText(/Newer ledger activity or prices are not included yet/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Update now" })).toBeEnabled();
  });

  it("throttles the next page in the same tab once an automatic attempt ran", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({ error: "Something went wrong" }, 500));
    vi.stubGlobal("fetch", fetchMock);
    await mount(
      <Shell>
        <UpdatingNotice valuation={stale} />
      </Shell>
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    cleanup();
    // Navigating to another analytics page a minute later.
    vi.setSystemTime(Date.now() + 60_000);
    await mount(
      <Shell>
        <UpdatingNotice valuation={stale} />
      </Shell>
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    cleanup();
    // Once the window has passed, a newly opened page tries again.
    vi.setSystemTime(Date.now() + AUTO_UPDATE_THROTTLE_MS);
    await mount(
      <Shell>
        <UpdatingNotice valuation={stale} />
      </Shell>
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("tries once per page load when sessionStorage is blocked", async () => {
    vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    const fetchMock = vi.fn().mockResolvedValue(json({ result: { status: "BUILT", runId: "run-2" }, valuation: rebuilt }));
    vi.stubGlobal("fetch", fetchMock);
    const view = await mount(
      <Shell>
        <UpdatingNotice valuation={stale} />
      </Shell>
    );
    // Without storage the page load's one price refresh goes ahead too, before the rebuild.
    const refreshCalls = () => fetchMock.mock.calls.filter(([url]) => url === "/api/market-data/refresh");
    expect(refreshCalls()).toHaveLength(1);
    expect(recomputeCalls(fetchMock)).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () =>
      view.rerender(
        <Shell>
          <UpdatingNotice valuation={{ ...stale, runId: "run-2" }} />
        </Shell>
      )
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("follows a build that was already running (BUSY) until its run is active", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ result: { status: "BUSY" }, valuation: { ...stale, state: "UPDATING" } }))
      .mockResolvedValueOnce(json({ ...stale, state: "UPDATING" }))
      .mockResolvedValueOnce(json(rebuilt));
    vi.stubGlobal("fetch", fetchMock);
    await mount(
      <Shell>
        <UpdatingNotice valuation={stale} />
      </Shell>
    );
    expect(screen.getByText(/Updating valuations to include newer prices/)).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    await act(async () => vi.advanceTimersByTimeAsync(UPDATE_POLL_MS));
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/analytics/status", expect.anything());
    expect(nav.refresh).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(UPDATE_POLL_MS));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(recomputeCalls(fetchMock)).toHaveLength(1);
  });

  it("falls back to the manual button with the failure text when the automatic update fails, and the retry is forced", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ error: "Something went wrong" }, 500))
      .mockResolvedValueOnce(json({ result: { status: "BUILT", runId: "run-2" }, valuation: rebuilt }));
    vi.stubGlobal("fetch", fetchMock);
    await mount(
      <Shell>
        <UpdatingNotice valuation={stale} />
      </Shell>
    );
    expect(nav.refresh).not.toHaveBeenCalled();
    expect(screen.getByText("The update failed. The figures shown are from the previous build.")).toBeInTheDocument();
    expect(screen.getByText(/These valuations run to 20 Nov 2026/)).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Try again" })));
    const [, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(init).toEqual({ method: "POST", cache: "no-store" });
    expect(nav.refresh).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a failed build", { ...stale, state: "FAILED" as const }, "Try again|Update now"],
    ["a build already running", { ...stale, state: "UPDATING" as const }, null],
    ["a current valuation", rebuilt, null]
  ])("does not start for %s", async (_name, valuation, button) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await mount(
      <Shell>
        <UpdatingNotice valuation={valuation} />
      </Shell>
    );
    expect(fetchMock).not.toHaveBeenCalled();
    if (button) expect(screen.getByRole("button", { name: new RegExp(button) })).toBeInTheDocument();
    else expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(window.sessionStorage.getItem(AUTO_UPDATE_STORAGE_KEY)).toBeNull();
  });

  it("does not start for demo data or outside the analytics shell", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await mount(
      <Shell enabled={false}>
        <UpdatingNotice valuation={stale} />
      </Shell>
    );
    cleanup();
    await mount(<UpdatingNotice valuation={stale} />);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Update now" })).toBeInTheDocument();
  });
});

describe("the not-built state builds by itself", () => {
  it("starts one unforced build when the ledger has transactions", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({ result: { status: "BUILT", runId: "run-2" }, valuation: rebuilt }));
    vi.stubGlobal("fetch", fetchMock);
    let answer!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (answer = resolve)));
    await mount(
      <Shell>
        <NotBuiltState holdings={[]} hasTransactions valuation={notBuilt} />
      </Shell>
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body))).toEqual({ force: false });
    expect(screen.getByText(/Building the valuation from your ledger/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Build valuation" })).not.toBeInTheDocument();
    await act(async () => answer(json({ result: { status: "BUILT", runId: "run-2" }, valuation: rebuilt })));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
  });

  it("does not start for an empty ledger, while unavailable, after a failed build, or while a build runs", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const cases: ReactNode[] = [
      <NotBuiltState key="empty" holdings={[]} hasTransactions={false} valuation={notBuilt} />,
      <NotBuiltState key="unavailable" holdings={[]} hasTransactions valuation={null} unavailable />,
      <NotBuiltState key="unknown" holdings={[]} hasTransactions valuation={null} />,
      <NotBuiltState key="failed" holdings={[]} hasTransactions valuation={{ ...notBuilt, state: "FAILED" }} />,
      <NotBuiltState key="updating" holdings={[]} hasTransactions valuation={{ ...notBuilt, state: "UPDATING" }} />
    ];
    for (const node of cases) {
      await mount(<Shell>{node}</Shell>);
      cleanup();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("offers Build valuation when the automatic build fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json({ error: "Unauthorized" }, 401)));
    await mount(
      <Shell>
        <NotBuiltState holdings={[]} hasTransactions valuation={notBuilt} />
      </Shell>
    );
    expect(screen.getByText(/Sign in again/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
  });
});
