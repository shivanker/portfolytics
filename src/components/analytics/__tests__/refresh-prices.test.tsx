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
import {
  AUTO_UPDATE_STORAGE_KEY,
  AutoValuationUpdates,
  PREPARE_ON_OPEN_MAX_MS,
  PRICE_REFRESH_STORAGE_KEY,
  PRICE_REFRESH_WAIT_MS,
  UPDATE_POLL_MS,
  UpdateNowButton,
  forgetPriceOperation
} from "@/components/analytics/shared/UpdateNow";
import { UpdatingNotice } from "@/components/analytics/shared/UpdatingNotice";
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

/** The same page with its automatic-update consumer (`UpdatingNotice`), as the analytics pages render it. */
function PageWithNotice({ valuation = current }: { valuation?: V }) {
  return (
    <AutoValuationUpdates enabled>
      <PageFactsProvider marketData timeZone="Europe/London">
        <UpdatingNotice valuation={valuation} />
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
  /** Answers the newest pending request to `url` (another tab's older one stays pending). */
  const answerNewest = async (url: string, response: Response) => {
    const index = pending.map((entry) => entry.url).lastIndexOf(url);
    if (index < 0) throw new Error(`no pending request to ${url}`);
    const [entry] = pending.splice(index, 1);
    await act(async () => entry.resolve(response));
  };
  const fail = async (url: string) => {
    const entry = take(url);
    await act(async () => entry.reject(new TypeError("Failed to fetch")));
  };
  return { fetchMock, answer, answerNewest, fail, pending };
}

const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const refreshButton = () => screen.getByRole("button", { name: "Refresh prices" });
const press = (button: HTMLElement) => act(async () => void fireEvent.click(button));
const stripText = () => document.querySelector("[data-evidence-strip] summary")?.textContent ?? "";
const announced = () => document.querySelector("[data-evidence-strip] [role='status']")?.textContent ?? "";

beforeEach(() => {
  vi.useFakeTimers();
  nav.refresh.mockReset();
  window.sessionStorage.clear();
  // The page-open refresh ran moments ago in this tab, so only presses reach the route.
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
    // The request may have stored prices before it failed: one unforced rebuild runs first, and it
    // built nothing (the stored valuation is the one shown), so the page is not refreshed.
    expect(screen.getByRole("button", { name: "Updating figures…" })).toBeDisabled();
    await answer("/api/analytics/recompute", json({ result: { status: "SKIPPED_UNCHANGED", runId: "run-1" } }));
    const retry = screen.getByRole("button", { name: "Couldn't refresh prices. Try again." });
    expect(retry).toBeEnabled();
    expect(retry).toHaveClass("text-loss-ink");
    expect(announced()).toBe("Couldn't refresh prices. Try again.");
    await press(retry);
    await answer("/api/market-data/refresh", json({ error: "x" }, 500));
    await answer("/api/analytics/recompute", json({ result: { status: "SKIPPED_UNCHANGED", runId: "run-1" } }));
    expect(screen.getByRole("button", { name: "Couldn't refresh prices. Try again." })).toBeEnabled();
    await press(screen.getByRole("button", { name: "Couldn't refresh prices. Try again." }));
    // The route's own FAILED answer says nothing was stored and the valuation matches: no rebuild.
    await answer("/api/market-data/refresh", refreshAnswer({ status: "FAILED" }));
    expect(screen.getByRole("button", { name: "Couldn't refresh prices. Try again." })).toBeEnabled();
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(2);
    expect(nav.refresh).not.toHaveBeenCalled();
  });

  it("is disabled for two minutes when the provider is busy (the route's RATE_LIMITED or an HTTP 429)", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page />);
    await press(refreshButton());
    // Refused before anything was stored: nothing to rebuild or show.
    await answer("/api/market-data/refresh", refreshAnswer({ status: "RATE_LIMITED" }));
    const busy = screen.getByRole("button", { name: "The price provider is busy. Try again in a few minutes." });
    expect(busy).toBeDisabled();
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(0);
    expect(nav.refresh).not.toHaveBeenCalled();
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

describe("a press beside the page-open flow", () => {
  const rebuilt: V = { ...current, runId: "run-2", builtAt: "2026-12-04T15:43:00.000Z" };

  it("waits for the page's own refresh past its display deadline, lets its owed rebuild run alone, then rebuilds on a press without the page's ticket", async () => {
    window.sessionStorage.clear();
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    const view = await mount(<PageWithNotice />);
    expect(refreshButton()).toBeDisabled();
    expect(stripText()).toContain("updating");
    // At the deadline the strip stops saying "updating", but the request is still followed and its
    // answer still decides whether a rebuild is owed: a press would race it, so it stays disabled.
    await advance(PRICE_REFRESH_WAIT_MS);
    expect(stripText()).not.toContain("updating");
    expect(refreshButton()).toBeDisabled();
    await answer("/api/market-data/refresh", refreshAnswer({ status: "COMPLETE", listingsUpdated: 2, instrumentsPending: 0, valuationStale: true }));
    // The answer owed one rebuild; the page's consumer took the ticket and runs it, alone.
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
    expect(refreshButton()).toBeDisabled();
    await answer("/api/analytics/recompute", json({ result: { status: "BUILT", runId: "run-2" } }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    await act(async () => view.rerender(<PageWithNotice valuation={rebuilt} />));
    expect(refreshButton()).toBeEnabled();
    // The ticket is spent, yet a press is the user's request: its stale answer still rebuilds once.
    await press(refreshButton());
    await answer("/api/market-data/refresh", refreshAnswer({ status: "UPDATED", quotesChanged: 2, valuationStale: true }));
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(2);
    await answer("/api/analytics/recompute", json({ result: { status: "BUILT", runId: "run-3" } }));
    expect(nav.refresh).toHaveBeenCalledTimes(2);
    expect(announced()).toBe("Prices refreshed");
  });

  it("takes the page's ticket when it rebuilds, so no automatic rebuild follows, with browser storage throwing", async () => {
    vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => {
      throw new Error("storage blocked");
    });
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    const view = await mount(<PageWithNotice />);
    // With storage blocked the page-open refresh runs unthrottled; it owes nothing here.
    expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({ trigger: "open" });
    await answer("/api/market-data/refresh", refreshAnswer({ status: "COMPLETE", listingsUpdated: 0, instrumentsPending: 0 }));
    expect(refreshButton()).toBeEnabled();
    await press(refreshButton());
    await answer("/api/market-data/refresh", refreshAnswer({ status: "UPDATED", closesStored: 1, valuationStale: true }));
    await answer("/api/analytics/recompute", json({ result: { status: "BUILT", runId: "run-2" } }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(announced()).toBe("Prices refreshed");
    // Even if the refreshed page shows an out-of-date valuation (storage cannot throttle here),
    // the page load's one automatic rebuild was taken by the press: no second build starts.
    await act(async () => view.rerender(<PageWithNotice valuation={{ ...stale, runId: "run-2" }} />));
    await advance(UPDATE_POLL_MS);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
  });

  it("follows its own request past every page deadline and says it is refreshing until the answer comes", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<PageWithNotice />);
    await press(refreshButton());
    await advance(PRICE_REFRESH_WAIT_MS + PREPARE_ON_OPEN_MAX_MS);
    const working = screen.getByRole("button", { name: "Refreshing prices…" });
    expect(working).toBeDisabled();
    expect(working).toHaveAttribute("aria-busy", "true");
    expect(callsTo(fetchMock, "/api/market-data/refresh")).toHaveLength(1);
    await answer("/api/market-data/refresh", refreshAnswer({ status: "UPDATED", quotesChanged: 1 }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(refreshButton()).toBeEnabled();
    expect(announced()).toBe("Prices refreshed");
  });

  it("leaves its answer to the page navigated to when the user moves on before it comes", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    const first = await mount(<PageWithNotice />);
    await press(refreshButton());
    first.unmount();
    // The page navigated to follows the press's refresh (even with the tab's throttle record gone)
    // instead of starting one, and its own Refresh waits for it.
    window.sessionStorage.clear();
    await mount(<PageWithNotice />);
    expect(callsTo(fetchMock, "/api/market-data/refresh")).toHaveLength(1);
    expect(refreshButton()).toBeDisabled();
    await answer("/api/market-data/refresh", refreshAnswer({ status: "UPDATED", quotesChanged: 2, valuationStale: true }));
    const rebuilds = callsTo(fetchMock, "/api/analytics/recompute");
    expect(rebuilds).toHaveLength(1);
    expect(JSON.parse(String((rebuilds[0][1] as RequestInit).body))).toEqual({ force: false });
    await answer("/api/analytics/recompute", json({ result: { status: "BUILT", runId: "run-2" } }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
  });

  it("answers for its own refresh while it stays: a page opened afterwards starts its own", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    const first = await mount(<PageWithNotice />);
    await press(refreshButton());
    await answer("/api/market-data/refresh", refreshAnswer({ valuationStale: true }));
    await answer("/api/analytics/recompute", json({ result: { status: "BUILT", runId: "run-2" } }));
    first.unmount();
    window.sessionStorage.clear();
    await mount(<PageWithNotice />);
    expect(callsTo(fetchMock, "/api/market-data/refresh")).toHaveLength(2);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
  });
});

describe("a press whose rebuild meets a build already running (review finding A)", () => {
  /** The build tab A started before this press's prices were stored: it ends out of date. */
  const olderBuild: V = { ...current, state: "STALE", runId: "run-2", builtAt: "2026-12-04T15:43:00.000Z" };
  const bodyOf = (call: unknown[]) => JSON.parse(String((call[1] as RequestInit).body)) as unknown;

  it("in two tabs: a build that read its inputs before the press's prices is not the press's rebuild; one unforced retry follows it, and only that build announces", async () => {
    const { fetchMock, answer, answerNewest } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    // Tab A: a forced update, which takes the build lease and reads its inputs now.
    await mount(<UpdateNowButton valuation={stale} />);
    await press(screen.getByRole("button", { name: "Update now" }));
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
    // Tab B: a press stores new prices, so its valuation is stale; its rebuild meets A's lease.
    await mount(<Page />);
    await press(refreshButton());
    await answer("/api/market-data/refresh", refreshAnswer({ status: "UPDATED", quotesChanged: 2, valuationStale: true }));
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(2);
    await answerNewest("/api/analytics/recompute", json({ result: { status: "BUSY" } }));
    expect(screen.getByRole("button", { name: "Updating figures…" })).toBeDisabled();
    await advance(UPDATE_POLL_MS);
    await answer("/api/analytics/status", json({ ...current, state: "UPDATING" }));
    // A's build is stored (A's tab refreshes); it did not read B's prices, so the valuation is stale.
    await answer("/api/analytics/recompute", json({ result: { status: "BUILT", runId: "run-2" } }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    await advance(UPDATE_POLL_MS);
    await answer("/api/analytics/status", json(olderBuild));
    // B owes its rebuild still: one unforced request, now that A's lease has ended. Nothing is announced yet.
    const recomputes = callsTo(fetchMock, "/api/analytics/recompute");
    expect(recomputes).toHaveLength(3);
    expect(bodyOf(recomputes[2])).toEqual({ force: false });
    expect(screen.getByRole("button", { name: "Updating figures…" })).toBeDisabled();
    expect(announced()).not.toBe("Prices refreshed");
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    await answer("/api/analytics/recompute", json({ result: { status: "BUILT", runId: "run-3" } }));
    expect(nav.refresh).toHaveBeenCalledTimes(2);
    expect(refreshButton()).toBeEnabled();
    expect(announced()).toBe("Prices refreshed");
  });

  it("follows a second BUSY once, and takes the build it followed as final: no third request", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page />);
    await press(refreshButton());
    await answer("/api/market-data/refresh", refreshAnswer({ status: "UPDATED", quotesChanged: 1, valuationStale: true }));
    await answer("/api/analytics/recompute", json({ result: { status: "BUSY" } }));
    await advance(UPDATE_POLL_MS);
    await answer("/api/analytics/status", json(olderBuild));
    await answer("/api/analytics/recompute", json({ result: { status: "BUSY" } }));
    expect(nav.refresh).not.toHaveBeenCalled();
    await advance(UPDATE_POLL_MS);
    await answer("/api/analytics/status", json({ ...current, state: "UPDATING" }));
    await advance(UPDATE_POLL_MS);
    // This build took its lease after the first had ended, so it read the press's prices, even if
    // something else has made the valuation out of date again since.
    await answer("/api/analytics/status", json({ ...current, state: "STALE", runId: "run-3", builtAt: "2026-12-04T15:50:00.000Z" }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(announced()).toBe("Prices refreshed");
    await advance(UPDATE_POLL_MS * 10);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(2);
    expect(callsTo(fetchMock, "/api/analytics/status")).toHaveLength(3);
  });

  it("refreshes and announces at once when the build it followed ends current", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page />);
    await press(refreshButton());
    await answer("/api/market-data/refresh", refreshAnswer({ status: "UPDATED", quotesChanged: 1, valuationStale: true }));
    await answer("/api/analytics/recompute", json({ result: { status: "BUSY" } }));
    await advance(UPDATE_POLL_MS);
    await answer("/api/analytics/status", json({ ...olderBuild, state: "CURRENT" }));
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
    expect(announced()).toBe("Prices refreshed");
  });

  it("reports a failed retry as a failed rebuild, refreshing the page so the strip shows it", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page />);
    await press(refreshButton());
    await answer("/api/market-data/refresh", refreshAnswer({ status: "UPDATED", quotesChanged: 1, valuationStale: true }));
    await answer("/api/analytics/recompute", json({ result: { status: "BUSY" } }));
    await advance(UPDATE_POLL_MS);
    await answer("/api/analytics/status", json(olderBuild));
    await answer("/api/analytics/recompute", json({ error: "x" }, 500));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(refreshButton()).toBeEnabled();
    expect(announced()).not.toBe("Prices refreshed");
  });
});

describe("a refresh the provider refused part-way (review finding B)", () => {
  /** The first request stored quotes and a rate; a later one was answered 429. */
  const partly = { status: "RATE_LIMITED", quotesChanged: 2, ratesChanged: 1, closesStored: 0, valuationStale: true };

  it("rebuilds what the earlier requests stored, refreshes the page, and still says the provider is busy", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page />);
    await press(refreshButton());
    await answer("/api/market-data/refresh", refreshAnswer(partly));
    expect(screen.getByRole("button", { name: "Updating figures…" })).toBeDisabled();
    const recomputes = callsTo(fetchMock, "/api/analytics/recompute");
    expect(recomputes).toHaveLength(1);
    expect(JSON.parse(String((recomputes[0][1] as RequestInit).body))).toEqual({ force: false });
    await answer("/api/analytics/recompute", json({ result: { status: "BUILT", runId: "run-2" } }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    const busy = screen.getByRole("button", { name: "The price provider is busy. Try again in a few minutes." });
    expect(busy).toBeDisabled();
    expect(announced()).toBe("The price provider is busy. Try again in a few minutes.");
    await advance(REFRESH_RATE_LIMITED_MS);
    expect(refreshButton()).toBeEnabled();
  });

  it("refreshes the page without a rebuild when what it stored left the valuation matching", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page />);
    await press(refreshButton());
    await answer("/api/market-data/refresh", refreshAnswer({ status: "RATE_LIMITED", closesStored: 1 }));
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(0);
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "The price provider is busy. Try again in a few minutes." })).toBeDisabled();
  });

  it("leaves the rebuild to the page navigated to when the user moves on before the answer", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    const first = await mount(<PageWithNotice />);
    await press(refreshButton());
    first.unmount();
    window.sessionStorage.clear();
    await mount(<PageWithNotice />);
    expect(callsTo(fetchMock, "/api/market-data/refresh")).toHaveLength(1);
    await answer("/api/market-data/refresh", refreshAnswer(partly));
    const rebuilds = callsTo(fetchMock, "/api/analytics/recompute");
    expect(rebuilds).toHaveLength(1);
    expect(JSON.parse(String((rebuilds[0][1] as RequestInit).body))).toEqual({ force: false });
    await answer("/api/analytics/recompute", json({ result: { status: "BUILT", runId: "run-2" } }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
  });
});

describe("a press whose refresh ends without an answer (second review, finding B)", () => {
  it.each([
    ["answers 500", (d: ReturnType<typeof deferredFetch>) => d.answer("/api/market-data/refresh", json({ error: "Something went wrong" }, 500))],
    ["rejects", (d: ReturnType<typeof deferredFetch>) => d.fail("/api/market-data/refresh")]
  ])("rebuilds once, unforced, when the refresh %s, refreshes the page for what it built, and then says it couldn't refresh", async (_name, end) => {
    const d = deferredFetch();
    vi.stubGlobal("fetch", d.fetchMock);
    await mount(<Page />);
    await press(refreshButton());
    await end(d);
    const recomputes = callsTo(d.fetchMock, "/api/analytics/recompute");
    expect(recomputes).toHaveLength(1);
    expect(JSON.parse(String((recomputes[0][1] as RequestInit).body))).toEqual({ force: false });
    expect(screen.getByRole("button", { name: "Updating figures…" })).toBeDisabled();
    expect(nav.refresh).not.toHaveBeenCalled();
    await d.answer("/api/analytics/recompute", json({ result: { status: "BUILT", runId: "run-2" } }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Couldn't refresh prices. Try again." })).toBeEnabled();
    expect(announced()).toBe("Couldn't refresh prices. Try again.");
  });

  it("follows a build already running for it, as for a stale answer", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page />);
    await press(refreshButton());
    await answer("/api/market-data/refresh", json({ error: "timeout" }, 504));
    await answer("/api/analytics/recompute", json({ result: { status: "BUSY" } }));
    await advance(UPDATE_POLL_MS);
    await answer("/api/analytics/status", json({ ...current, runId: "run-2", builtAt: "2026-12-04T15:43:00.000Z" }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Couldn't refresh prices. Try again." })).toBeEnabled();
  });

  it("rebuilds nothing when the route refused the request itself (a status below 500)", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page />);
    await press(refreshButton());
    await answer("/api/market-data/refresh", json({ error: "Unauthorized" }, 401));
    expect(screen.getByRole("button", { name: "Couldn't refresh prices. Try again." })).toBeEnabled();
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(0);
  });

  it.each([
    ["answers 500", (d: ReturnType<typeof deferredFetch>) => d.answer("/api/market-data/refresh", json({ error: "Something went wrong" }, 500))],
    ["rejects", (d: ReturnType<typeof deferredFetch>) => d.fail("/api/market-data/refresh")]
  ])("leaves the rebuild to the page navigated to when the refresh %s after the user moved on", async (_name, end) => {
    const d = deferredFetch();
    vi.stubGlobal("fetch", d.fetchMock);
    const first = await mount(<PageWithNotice />);
    await press(refreshButton());
    first.unmount();
    await mount(<PageWithNotice />);
    await end(d);
    const rebuilds = callsTo(d.fetchMock, "/api/analytics/recompute");
    expect(rebuilds).toHaveLength(1);
    expect(JSON.parse(String((rebuilds[0][1] as RequestInit).body))).toEqual({ force: false });
    // It built nothing the page does not show: no page refresh.
    await d.answer("/api/analytics/recompute", json({ result: { status: "SKIPPED_UNCHANGED", runId: "run-1" } }));
    expect(nav.refresh).not.toHaveBeenCalled();
    expect(refreshButton()).toBeEnabled();
  });
});

describe("leaving a page while a press's rebuild is followed (second review, finding A)", () => {
  /** A build another tab started before the press's prices were stored: it ends out of date. */
  const olderBuild: V = { ...current, state: "STALE", runId: "run-2", builtAt: "2026-12-04T15:43:00.000Z" };

  it("hands the rebuild to the page navigated to, which runs it in spite of the two-minute throttle, once", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    // Another automatic update ran in this tab a moment ago: the two-minute throttle holds.
    window.sessionStorage.setItem(AUTO_UPDATE_STORAGE_KEY, String(Date.now()));
    const first = await mount(<PageWithNotice />);
    await press(refreshButton());
    await answer("/api/market-data/refresh", refreshAnswer({ status: "UPDATED", quotesChanged: 2, valuationStale: true }));
    await answer("/api/analytics/recompute", json({ result: { status: "BUSY" } }));
    expect(screen.getByRole("button", { name: "Updating figures…" })).toBeDisabled();
    // The user moves on during the follow: the page navigated to shows the build that ended stale.
    first.unmount();
    const second = await mount(<PageWithNotice valuation={olderBuild} />);
    // It follows the press's rebuild, so neither its automatic update nor its Refresh starts yet.
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
    expect(refreshButton()).toBeDisabled();
    await advance(UPDATE_POLL_MS);
    // The press's follow ends with its control, and hands the rebuild over: one unforced request.
    expect(callsTo(fetchMock, "/api/analytics/status")).toHaveLength(0);
    const recomputes = callsTo(fetchMock, "/api/analytics/recompute");
    expect(recomputes).toHaveLength(2);
    expect(JSON.parse(String((recomputes[1][1] as RequestInit).body))).toEqual({ force: false });
    await answer("/api/analytics/recompute", json({ result: { status: "BUILT", runId: "run-3" } }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    // Consumed once: neither this page nor the next starts another.
    await act(async () => second.rerender(<PageWithNotice valuation={{ ...olderBuild, runId: "run-4" }} />));
    second.unmount();
    await mount(<PageWithNotice valuation={olderBuild} />);
    await advance(UPDATE_POLL_MS * 3);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(2);
  });

  it("owes nothing to the next page once the press's rebuild has finished", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    window.sessionStorage.setItem(AUTO_UPDATE_STORAGE_KEY, String(Date.now()));
    const first = await mount(<PageWithNotice />);
    await press(refreshButton());
    await answer("/api/market-data/refresh", refreshAnswer({ status: "UPDATED", quotesChanged: 2, valuationStale: true }));
    await answer("/api/analytics/recompute", json({ result: { status: "BUSY" } }));
    await advance(UPDATE_POLL_MS);
    await answer("/api/analytics/status", json({ ...current, runId: "run-2", builtAt: "2026-12-04T15:43:00.000Z" }));
    expect(announced()).toBe("Prices refreshed");
    first.unmount();
    await mount(<PageWithNotice valuation={stale} />);
    await advance(UPDATE_POLL_MS);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
    expect(refreshButton()).toBeEnabled();
  });
});
