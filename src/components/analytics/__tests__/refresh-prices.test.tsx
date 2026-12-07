// @vitest-environment jsdom
/**
 * The evidence strip's Refresh control (WP31): where it shows, its place outside the summary, and
 * every state, with the refresh and recompute routes mocked. Synthetic values only.
 */
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EvidenceStrip } from "@/components/analytics/shared/EvidenceStrip";
import { PageFactsProvider } from "@/components/analytics/shared/PageFacts";
import { REFRESH_RATE_LIMITED_MS, REFRESH_UP_TO_DATE_MS } from "@/components/analytics/shared/RefreshPricesButton";
import { AutoValuationUpdates, PRICE_REFRESH_STORAGE_KEY, UPDATE_POLL_MS } from "@/components/analytics/shared/UpdateNow";
import { demoTrust } from "@/lib/analytics/fixtures/demo";
import type { TrustSummary } from "@/lib/analytics/types";

const nav = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: nav.refresh, push: vi.fn(), replace: vi.fn() }) }));

type V = TrustSummary["valuation"];
const current: V = { state: "CURRENT", runId: "run-1", builtAt: "2026-12-04T05:00:00.000Z", valuationDate: "2026-12-04", latestPriceDate: "2026-12-03" };
const stale: V = { ...current, state: "STALE" };
const trustOf = (valuation: V): TrustSummary => ({ ...demoTrust, valuation });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const refreshAnswer = (overrides: Record<string, unknown> = {}) =>
  json({ status: "NOTHING_NEW", closesStored: 0, quotesChanged: 0, ratesChanged: 0, valuationStale: false, ...overrides });
const callsTo = (fetchMock: ReturnType<typeof vi.fn>, url: string) => fetchMock.mock.calls.filter(([called]) => called === url);

/** A page as the analytics shell renders it, with the page-open refresh already done in this tab. */
function Page({ valuation = current, enabled = true, marketData = true }: { valuation?: V; enabled?: boolean; marketData?: boolean }) {
  return (
    <AutoValuationUpdates enabled={enabled}>
      <PageFactsProvider marketData={marketData} timeZone="Europe/London">
        <EvidenceStrip trust={trustOf(valuation)} />
      </PageFactsProvider>
    </AutoValuationUpdates>
  );
}

async function mount(node: ReactNode) {
  let view: ReturnType<typeof render> | undefined;
  await act(async () => {
    view = render(node);
  });
  return view!;
}

/** A fetch mock whose answers the test releases one by one, per URL. */
function deferredFetch() {
  const pending: Array<{ url: string; resolve: (response: Response) => void; reject: (error: unknown) => void }> = [];
  const fetchMock = vi.fn((url: string) => new Promise<Response>((resolve, reject) => pending.push({ url, resolve, reject })));
  const take = (url: string) => {
    const index = pending.findIndex((entry) => entry.url === url);
    if (index < 0) throw new Error(`no pending request to ${url}`);
    return pending.splice(index, 1)[0];
  };
  const answer = async (url: string, response: Response) => {
    const entry = take(url);
    await act(async () => entry.resolve(response));
  };
  const fail = async (url: string) => {
    const entry = take(url);
    await act(async () => entry.reject(new TypeError("Failed to fetch")));
  };
  return { fetchMock, answer, fail, pending };
}

const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const refreshButton = () => screen.getByRole("button", { name: "Refresh prices" });
const press = (button: HTMLElement) => act(async () => void fireEvent.click(button));
const announced = () => document.querySelector("[data-evidence-strip] [role='status']")?.textContent ?? "";

beforeEach(() => {
  vi.useFakeTimers();
  nav.refresh.mockReset();
  window.sessionStorage.clear();
  // The page-open refresh ran moments ago in this tab, so only presses reach the route.
  window.sessionStorage.setItem(PRICE_REFRESH_STORAGE_KEY, String(Date.now()));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("where the control shows", () => {
  it("sits at the end of the strip, outside the summary, and replaces the expanded Update now", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const { container } = await mount(<Page valuation={stale} />);
    const button = refreshButton();
    expect(button).toHaveTextContent("↻Refresh");
    expect(button.closest("summary")).toBeNull();
    expect(button.closest("details")).toBeNull();
    const strip = container.querySelector("[data-evidence-strip]")!;
    expect(strip.contains(button)).toBe(true);
    // The bed is a flex row that wraps; on phones the control takes its own line, aligned left.
    expect(strip).toHaveClass("flex", "flex-wrap");
    expect(button.parentElement).toHaveClass("ml-auto", "max-sm:ml-0", "max-sm:basis-full");
    const details = container.querySelector("details")!;
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event("toggle"));
    });
    expect(screen.queryByRole("button", { name: "Update now" })).not.toBeInTheDocument();
  });

  it("is absent on demo data and with market data off, where the strip keeps Update now", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const { unmount } = await mount(<Page valuation={stale} enabled={false} />);
    expect(screen.queryByRole("button", { name: "Refresh prices" })).not.toBeInTheDocument();
    unmount();
    const off = await mount(<Page valuation={stale} marketData={false} />);
    expect(screen.queryByRole("button", { name: "Refresh prices" })).not.toBeInTheDocument();
    const details = off.container.querySelector("details")!;
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event("toggle"));
    });
    expect(screen.getByRole("button", { name: "Update now" })).toBeInTheDocument();
  });

  it("is absent outside the analytics shell", async () => {
    vi.stubGlobal("fetch", vi.fn());
    await mount(
      <PageFactsProvider marketData timeZone={null}>
        <EvidenceStrip trust={trustOf(current)} />
      </PageFactsProvider>
    );
    expect(screen.queryByRole("button", { name: "Refresh prices" })).not.toBeInTheDocument();
  });

  it("is disabled while the page's own refresh runs, which now names its trigger", async () => {
    window.sessionStorage.clear();
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page />);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/market-data/refresh");
    expect(JSON.parse(String(init.body))).toEqual({ trigger: "open" });
    expect(refreshButton()).toBeDisabled();
    await answer("/api/market-data/refresh", refreshAnswer({ status: "COMPLETE", listingsUpdated: 0, instrumentsPending: 0 }));
    expect(refreshButton()).toBeEnabled();
  });
});

describe("a press", () => {
  it("asks with trigger 'manual' and, when nothing is new, says the prices are up to date for 5 s", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page />);
    await press(refreshButton());
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/market-data/refresh");
    expect(init).toMatchObject({ method: "POST", cache: "no-store" });
    expect(JSON.parse(String(init.body))).toEqual({ trigger: "manual" });
    const working = screen.getByRole("button", { name: "Refreshing prices…" });
    expect(working).toBeDisabled();
    expect(working).toHaveAttribute("aria-busy", "true");
    expect(announced()).toBe("Refreshing prices…");
    await answer("/api/market-data/refresh", refreshAnswer());
    expect(screen.getByRole("button", { name: "Prices are up to date" })).toBeEnabled();
    expect(announced()).toBe("Prices are up to date");
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(0);
    expect(nav.refresh).not.toHaveBeenCalled();
    await advance(REFRESH_UP_TO_DATE_MS);
    expect(refreshButton()).toBeEnabled();
    expect(announced()).toBe("");
  });

  it("rebuilds once, unforced, when the valuation is stale, then refreshes the page and announces it", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page />);
    await press(refreshButton());
    await answer("/api/market-data/refresh", refreshAnswer({ status: "UPDATED", quotesChanged: 3, ratesChanged: 1, valuationStale: true }));
    const updating = screen.getByRole("button", { name: "Updating figures…" });
    expect(updating).toBeDisabled();
    expect(updating).toHaveAttribute("aria-busy", "true");
    const [, init] = callsTo(fetchMock, "/api/analytics/recompute")[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ force: false });
    await answer("/api/analytics/recompute", json({ result: { status: "BUILT", runId: "run-2" } }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(refreshButton()).toBeEnabled();
    expect(announced()).toBe("Prices refreshed");
  });

  it("rebuilds when the valuation is stale for another reason, though nothing new came in", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page valuation={stale} />);
    await press(refreshButton());
    await answer("/api/market-data/refresh", refreshAnswer({ valuationStale: true }));
    await answer("/api/analytics/recompute", json({ result: { status: "SKIPPED_UNCHANGED" } }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
  });

  it("refreshes the page without a rebuild when prices changed and the valuation still matches", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page />);
    await press(refreshButton());
    await answer("/api/market-data/refresh", refreshAnswer({ status: "UPDATED", closesStored: 2 }));
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(0);
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(announced()).toBe("Prices refreshed");
  });

  it("follows a build already running until it is stored", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page />);
    await press(refreshButton());
    await answer("/api/market-data/refresh", refreshAnswer({ status: "UPDATED", quotesChanged: 1, valuationStale: true }));
    await answer("/api/analytics/recompute", json({ result: { status: "BUSY" } }));
    expect(screen.getByRole("button", { name: "Updating figures…" })).toBeDisabled();
    await advance(UPDATE_POLL_MS);
    await answer("/api/analytics/status", json({ ...current, state: "UPDATING" }));
    expect(nav.refresh).not.toHaveBeenCalled();
    await advance(UPDATE_POLL_MS);
    await answer("/api/analytics/status", json({ ...current, runId: "run-2", builtAt: "2026-12-04T15:43:00.000Z" }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(announced()).toBe("Prices refreshed");
  });

  it("returns to idle after a failed rebuild, refreshing the page so the strip shows the failure", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page />);
    await press(refreshButton());
    await answer("/api/market-data/refresh", refreshAnswer({ status: "UPDATED", quotesChanged: 1, valuationStale: true }));
    await answer("/api/analytics/recompute", json({ error: "x" }, 500));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(refreshButton()).toBeEnabled();
    expect(screen.queryByText(/Couldn't refresh prices/)).not.toBeInTheDocument();
  });

  it("says it couldn't refresh when the request fails, the route errs, or the refresh failed, and retries on a press", async () => {
    const { fetchMock, answer, fail } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page />);
    await press(refreshButton());
    await fail("/api/market-data/refresh");
    const retry = screen.getByRole("button", { name: "Couldn't refresh prices. Try again." });
    expect(retry).toBeEnabled();
    expect(retry).toHaveClass("text-loss-ink");
    expect(announced()).toBe("Couldn't refresh prices. Try again.");
    await press(retry);
    await answer("/api/market-data/refresh", json({ error: "x" }, 500));
    expect(screen.getByRole("button", { name: "Couldn't refresh prices. Try again." })).toBeEnabled();
    await press(screen.getByRole("button", { name: "Couldn't refresh prices. Try again." }));
    await answer("/api/market-data/refresh", refreshAnswer({ status: "FAILED" }));
    expect(screen.getByRole("button", { name: "Couldn't refresh prices. Try again." })).toBeEnabled();
    expect(nav.refresh).not.toHaveBeenCalled();
  });

  it("is disabled for two minutes when the provider is busy (the route's RATE_LIMITED or an HTTP 429)", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page />);
    await press(refreshButton());
    await answer("/api/market-data/refresh", refreshAnswer({ status: "RATE_LIMITED", valuationStale: true }));
    const busy = screen.getByRole("button", { name: "The price provider is busy. Try again in a few minutes." });
    expect(busy).toBeDisabled();
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(0);
    await advance(REFRESH_RATE_LIMITED_MS - 1);
    expect(busy).toBeDisabled();
    await advance(1);
    await press(refreshButton());
    await answer("/api/market-data/refresh", json({ error: "busy" }, 429));
    expect(screen.getByRole("button", { name: "The price provider is busy. Try again in a few minutes." })).toBeDisabled();
  });

  it("starts no second request while one is running, and nothing after the page goes away", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    const { unmount } = await mount(<Page />);
    await press(refreshButton());
    await press(screen.getByRole("button", { name: "Refreshing prices…" }));
    expect(callsTo(fetchMock, "/api/market-data/refresh")).toHaveLength(1);
    unmount();
    await answer("/api/market-data/refresh", refreshAnswer({ status: "UPDATED", quotesChanged: 1, valuationStale: true }));
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(0);
    expect(nav.refresh).not.toHaveBeenCalled();
  });

  it("never asks on a timer", async () => {
    const fetchMock = vi.fn(async () => refreshAnswer());
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page />);
    await advance(60 * 60_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
