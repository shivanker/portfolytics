// @vitest-environment jsdom
/**
 * The page-open price refresh (WP30): an analytics page first refreshes its prices, then starts at
 * most one automatic rebuild, and the evidence strip says "updating" meanwhile. Synthetic values.
 */
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EvidenceStrip } from "@/components/analytics/shared/EvidenceStrip";
import { evidenceSummary } from "@/components/analytics/shared/evidence";
import {
  AUTO_UPDATE_STORAGE_KEY,
  AutoValuationUpdates,
  claimPriceRefresh,
  PREPARE_ON_OPEN_MAX_MS,
  PREPARE_ON_OPEN_MAX_STEPS,
  PRICE_REFRESH_STORAGE_KEY,
  PRICE_REFRESH_THROTTLE_MS,
  PRICE_REFRESH_WAIT_MS,
  UPDATE_POLL_MS,
  forgetPriceOperation
} from "@/components/analytics/shared/UpdateNow";
import { UpdatingNotice } from "@/components/analytics/shared/ValuationStates";
import { demoTrust } from "@/lib/analytics/fixtures/demo";
import type { TrustSummary } from "@/lib/analytics/types";

const nav = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: nav.refresh, push: vi.fn(), replace: vi.fn() }) }));

type V = TrustSummary["valuation"];
const current: V = { state: "CURRENT", runId: "run-1", builtAt: "2026-12-04T05:00:00.000Z", valuationDate: "2026-12-04", latestPriceDate: "2026-12-03" };
const stale: V = { ...current, state: "STALE" };
const failed: V = { ...current, state: "FAILED" };
const rebuilt: V = { state: "CURRENT", runId: "run-2", builtAt: "2026-12-04T22:00:00.000Z", valuationDate: "2026-12-04", latestPriceDate: "2026-12-04" };
const trustOf = (valuation: V): TrustSummary => ({ ...demoTrust, valuation, coverage: { ...demoTrust.coverage, asOf: "2026-12-03", marketShare: 1, unpricedCount: 0, missingFxCurrencies: [] } });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const refreshAnswer = (overrides: Record<string, unknown> = {}) => json({ status: "COMPLETE", listingsUpdated: 0, instrumentsPending: 0, valuationStale: false, ...overrides });
const callsTo = (fetchMock: ReturnType<typeof vi.fn>, url: string) => fetchMock.mock.calls.filter(([called]) => called === url);

/** A page as the analytics shell renders it: the notice above the figures and the strip. */
function Page({ valuation, enabled = true }: { valuation: V; enabled?: boolean }) {
  return (
    <AutoValuationUpdates enabled={enabled}>
      <UpdatingNotice valuation={valuation} />
      <EvidenceStrip trust={trustOf(valuation)} />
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
  const pending: Array<{ url: string; resolve: (response: Response) => void }> = [];
  const fetchMock = vi.fn((url: string) => new Promise<Response>((resolve) => pending.push({ url, resolve })));
  const answer = async (url: string, response: Response) => {
    const index = pending.findIndex((entry) => entry.url === url);
    if (index < 0) throw new Error(`no pending request to ${url}`);
    const [entry] = pending.splice(index, 1);
    await act(async () => entry.resolve(response));
  };
  return { fetchMock, answer, pending };
}

/** Advances the fake clock inside `act`, letting the page's promises settle. */
const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

/** The collapsed strip's price-date item (the expanded text below it keeps the plain date). */
const priceText = () => screen.getByText(/^Prices at .*market-priced$/);

beforeEach(() => {
  vi.useFakeTimers();
  nav.refresh.mockReset();
  window.sessionStorage.clear();
});
afterEach(() => {
  // The tab's price refresh lives in page memory; each test is a fresh page load.
  forgetPriceOperation();
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the strip's price date", () => {
  it("says 'updating' after the date while the page refreshes, and nothing else changes", () => {
    const trust = trustOf(current);
    expect(evidenceSummary(trust)[0].text).toBe("Prices at 3 Dec 2026 · 100.0% market-priced");
    expect(evidenceSummary(trust, { updating: true })[0].text).toBe("Prices at 3 Dec 2026 · updating · 100.0% market-priced");
    const undated: TrustSummary = { ...trust, coverage: { ...trust.coverage, asOf: null } };
    expect(evidenceSummary(undated, { updating: true })[0].text).toBe("Prices updating · 100.0% market-priced");
    expect(evidenceSummary(trust, { updating: true }).slice(1)).toEqual(evidenceSummary(trust).slice(1));
  });
});

describe("the page-open price refresh", () => {
  it("refreshes the prices once, says so in the strip, and builds nothing when the valuation still matches", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page valuation={current} />);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/market-data/refresh");
    expect(init).toMatchObject({ method: "POST", cache: "no-store" });
    expect(priceText()).toHaveTextContent("Prices at 3 Dec 2026 · updating · 100.0% market-priced");
    expect(priceText()).toHaveAttribute("aria-busy", "true");
    await answer("/api/market-data/refresh", refreshAnswer());
    expect(priceText()).toHaveTextContent("Prices at 3 Dec 2026 · 100.0% market-priced");
    expect(priceText()).not.toHaveAttribute("aria-busy");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(nav.refresh).not.toHaveBeenCalled();
    // No banner, no button: the page was and stays current.
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(window.sessionStorage.getItem(PRICE_REFRESH_STORAGE_KEY)).not.toBeNull();
  });

  it("rebuilds once, unforced, when the refresh says the valuation no longer matches, and stays 'updating' until the new build is shown", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    const view = await mount(<Page valuation={current} />);
    await answer("/api/market-data/refresh", refreshAnswer({ listingsUpdated: 3, valuationStale: true }));
    const recomputes = callsTo(fetchMock, "/api/analytics/recompute");
    expect(recomputes).toHaveLength(1);
    expect(JSON.parse(String((recomputes[0][1] as RequestInit).body))).toEqual({ force: false });
    expect(priceText()).toHaveTextContent("· updating ·");
    await answer("/api/analytics/recompute", json({ result: { status: "BUILT", runId: "run-2" }, valuation: rebuilt }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    // Until the refreshed page arrives the old date still says it is being updated.
    expect(priceText()).toHaveTextContent("· updating ·");
    await act(async () => view.rerender(<Page valuation={rebuilt} />));
    expect(priceText()).toHaveTextContent("Prices at 3 Dec 2026 · 100.0% market-priced");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("holds a stale page's automatic rebuild until the prices are in, then starts exactly one", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page valuation={stale} />);
    expect(callsTo(fetchMock, "/api/market-data/refresh")).toHaveLength(1);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(0);
    await answer("/api/market-data/refresh", refreshAnswer({ listingsUpdated: 1, valuationStale: true }));
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
    await answer("/api/analytics/recompute", json({ result: { status: "BUILT", runId: "run-2" }, valuation: rebuilt }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("leaves the figures and shows no error when the refresh answers without a change or is refused; a stale page still rebuilds", async () => {
    for (const failure of [() => Promise.resolve(json({ error: "Unauthorized" }, 401)), () => Promise.resolve(json({ status: "PARTIAL", valuationStale: false }, 200))]) {
      window.sessionStorage.clear();
      nav.refresh.mockReset();
      const fetchMock = vi.fn((url: string) => (url === "/api/market-data/refresh" ? failure() : Promise.resolve(json({ result: { status: "BUILT", runId: "run-2" }, valuation: rebuilt }))));
      vi.stubGlobal("fetch", fetchMock);
      const view = await mount(<Page valuation={current} />);
      expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(0);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.queryByText(/The update (failed|could not)|could not be finished/)).not.toBeInTheDocument();
      expect(priceText()).toHaveTextContent("Prices at 3 Dec 2026 · 100.0% market-priced");
      view.unmount();

      window.sessionStorage.clear();
      await mount(<Page valuation={stale} />);
      expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
      cleanup();
    }
  });

  it("refreshes at most once per tab in the throttle window, and the rebuild rules then apply alone", async () => {
    const t = Date.now();
    expect(claimPriceRefresh(t)).toBe(true);
    expect(claimPriceRefresh(t + PRICE_REFRESH_THROTTLE_MS - 1)).toBe(false);
    expect(claimPriceRefresh(t + PRICE_REFRESH_THROTTLE_MS)).toBe(true);

    window.sessionStorage.setItem(PRICE_REFRESH_STORAGE_KEY, String(Date.now()));
    const fetchMock = vi.fn().mockResolvedValue(json({ result: { status: "BUILT", runId: "run-2" }, valuation: rebuilt }));
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page valuation={current} />);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(priceText()).not.toHaveTextContent("updating");
    cleanup();
    await mount(<Page valuation={stale} />);
    expect(callsTo(fetchMock, "/api/market-data/refresh")).toHaveLength(0);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
  });

  it("sends nothing on demo data", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page valuation={stale} enabled={false} />);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(priceText()).not.toHaveTextContent("updating");
  });

  it("never starts a rebuild after a failed build, whatever the refresh says", async () => {
    const fetchMock = vi.fn().mockResolvedValue(refreshAnswer({ listingsUpdated: 2, valuationStale: true }));
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page valuation={failed} />);
    expect(callsTo(fetchMock, "/api/market-data/refresh")).toHaveLength(1);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Update now" })).toBeInTheDocument();
  });
});

describe("instruments still without a listing", () => {
  it("drives prepare steps until done; prepare's own rebuild refreshes the page and no second rebuild starts", async () => {
    const prepare = [json({ status: "WORKING", valuation: null }), json({ status: "DONE", valuation: { status: "BUILT", runId: "run-2" } })];
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/market-data/refresh") return Promise.resolve(refreshAnswer({ instrumentsPending: 2, valuationStale: true }));
      if (url === "/api/market-data/prepare") return Promise.resolve(prepare.shift()!);
      return Promise.resolve(json({ result: { status: "SKIPPED_UNCHANGED" }, valuation: rebuilt }));
    });
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page valuation={current} />);
    expect(callsTo(fetchMock, "/api/market-data/prepare")).toHaveLength(2);
    expect((callsTo(fetchMock, "/api/market-data/prepare")[0][1] as RequestInit).method).toBe("POST");
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(0);
  });

  it("stops after a bounded number of steps and then asks for one unforced rebuild", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/market-data/refresh") return Promise.resolve(refreshAnswer({ instrumentsPending: 5, valuationStale: false }));
      if (url === "/api/market-data/prepare") return Promise.resolve(json({ status: "WORKING", valuation: null }));
      return Promise.resolve(json({ result: { status: "BUILT", runId: "run-2" }, valuation: rebuilt }));
    });
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page valuation={current} />);
    expect(callsTo(fetchMock, "/api/market-data/prepare")).toHaveLength(PREPARE_ON_OPEN_MAX_STEPS);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
  });

  it.each([
    ["answers 500", () => Promise.resolve(json({ error: "x" }, 500))],
    ["answers 504", () => Promise.resolve(json({ error: "x" }, 504))],
    ["fails in transit", () => Promise.reject(new TypeError("Failed to fetch"))]
  ])("stops at a failed step that %s without an error on the page, and owes one unforced rebuild (its writes may have landed)", async (_name, failure) => {
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/market-data/refresh") return Promise.resolve(refreshAnswer({ instrumentsPending: 1, valuationStale: false }));
      if (url === "/api/market-data/prepare") return failure();
      return Promise.resolve(json({ result: { status: "SKIPPED_UNCHANGED" }, valuation: current }));
    });
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page valuation={current} />);
    expect(callsTo(fetchMock, "/api/market-data/prepare")).toHaveLength(1);
    const rebuilds = callsTo(fetchMock, "/api/analytics/recompute");
    expect(rebuilds).toHaveLength(1);
    expect(JSON.parse(String((rebuilds[0][1] as RequestInit).body))).toEqual({ force: false });
    expect(screen.queryByText(/The update (failed|could not)|could not be finished/)).not.toBeInTheDocument();
  });
});

describe("what the review found (WP30)", () => {
  it("rebuilds a page that opened stale when the refresh finds it stale, even right after another automatic update", async () => {
    // Another page in this tab started an automatic update a moment ago: the two-minute throttle holds.
    window.sessionStorage.setItem(AUTO_UPDATE_STORAGE_KEY, String(Date.now()));
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page valuation={stale} />);
    await answer("/api/market-data/refresh", refreshAnswer({ listingsUpdated: 2, valuationStale: true }));
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
    expect(JSON.parse(String((callsTo(fetchMock, "/api/analytics/recompute")[0][1] as RequestInit).body))).toEqual({ force: false });
  });

  it("keeps the throttle when the refresh changed nothing", async () => {
    window.sessionStorage.setItem(AUTO_UPDATE_STORAGE_KEY, String(Date.now()));
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page valuation={stale} />);
    await answer("/api/market-data/refresh", refreshAnswer({ valuationStale: false }));
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(0);
  });

  it("starts one rebuild between two automatic consumers on one page", async () => {
    window.sessionStorage.setItem(AUTO_UPDATE_STORAGE_KEY, String(Date.now()));
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(
      <AutoValuationUpdates enabled>
        <UpdatingNotice valuation={stale} />
        <UpdatingNotice valuation={stale} />
      </AutoValuationUpdates>
    );
    await answer("/api/market-data/refresh", refreshAnswer({ valuationStale: true }));
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
  });

  it("starts no rebuild on a stale page when a prepare step built the valuation", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/market-data/refresh") return Promise.resolve(refreshAnswer({ instrumentsPending: 1, valuationStale: true }));
      if (url === "/api/market-data/prepare") return Promise.resolve(json({ status: "DONE", valuation: { status: "BUILT", runId: "run-2" } }));
      return Promise.resolve(json({ result: { status: "BUILT", runId: "run-3" }, valuation: rebuilt }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const view = await mount(<Page valuation={stale} />);
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    // The refreshed props have not arrived: the page still shows STALE, and still starts nothing.
    await advance(10_000);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(0);
    await act(async () => view.rerender(<Page valuation={rebuilt} />));
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(0);
  });

  it("stops showing a slow refresh at its deadline, and applies its answer when it comes (second reading)", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page valuation={current} />);
    await advance(PRICE_REFRESH_WAIT_MS - 1);
    expect(priceText()).toHaveTextContent("· updating ·");
    await advance(1);
    // The page no longer shows it as running, and the request is still followed (not aborted).
    expect(priceText()).not.toHaveTextContent("· updating ·");
    expect(((fetchMock.mock.calls[0] as unknown[])[1] as RequestInit | undefined)?.signal ?? null).toBeNull();
    await advance(30_000);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(0);
    // It answers after the deadline having stored new closes: one rebuild follows.
    await answer("/api/market-data/refresh", refreshAnswer({ listingsUpdated: 2, valuationStale: true }));
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
  });

  it("starts a stale page's rebuild only when a slow refresh has answered, and only once", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page valuation={stale} />);
    await advance(PRICE_REFRESH_WAIT_MS);
    expect(priceText()).not.toHaveTextContent("· updating ·");
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(0);
    await answer("/api/market-data/refresh", refreshAnswer({ listingsUpdated: 1, valuationStale: true }));
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
  });

  it("stops showing prepare steps at the deadline, starts no further step, and rebuilds once after the step in flight finishes", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page valuation={stale} />);
    await answer("/api/market-data/refresh", refreshAnswer({ instrumentsPending: 3 }));
    await advance(80_000);
    await answer("/api/market-data/prepare", json({ status: "WORKING", valuation: null }));
    expect(callsTo(fetchMock, "/api/market-data/prepare")).toHaveLength(2);
    await advance(PREPARE_ON_OPEN_MAX_MS - 80_000 - 1);
    expect(priceText()).toHaveTextContent("· updating ·");
    await advance(1);
    // At the deadline the page stops showing it, but the step in flight is still followed.
    expect(priceText()).not.toHaveTextContent("· updating ·");
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(0);
    await advance(20_000);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(0);
    // It finishes having stored prices and with work left: no third step, and exactly one rebuild.
    await answer("/api/market-data/prepare", json({ status: "WORKING", valuation: null }));
    expect(callsTo(fetchMock, "/api/market-data/prepare")).toHaveLength(2);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
    await advance(60_000);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
  });

  it("starts one rebuild between two consumers under StrictMode when browser storage throws", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    for (const [valuation, valuationStale] of [
      [current, true],
      [stale, false]
    ] as const) {
      const { fetchMock, answer } = deferredFetch();
      vi.stubGlobal("fetch", fetchMock);
      const view = await mount(
        <StrictMode>
          <AutoValuationUpdates enabled>
            <UpdatingNotice valuation={valuation} />
            <UpdatingNotice valuation={valuation} />
          </AutoValuationUpdates>
        </StrictMode>
      );
      expect(callsTo(fetchMock, "/api/market-data/refresh")).toHaveLength(1);
      await answer("/api/market-data/refresh", refreshAnswer({ valuationStale }));
      expect([valuation.state, callsTo(fetchMock, "/api/analytics/recompute").length]).toEqual([valuation.state, 1]);
      view.unmount();
      // Each iteration is a fresh page load: the first left its rebuild unanswered.
      forgetPriceOperation();
    }
  });
});

describe("the page-open refresh across client navigation (third reading)", () => {
  it("is followed by the page navigated to, which shows it running and applies its answer once", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    const first = await mount(<Page valuation={current} />);
    expect(callsTo(fetchMock, "/api/market-data/refresh")).toHaveLength(1);
    // The user moves to another analytics page before the refresh answers; the tab's throttle is
    // spent, and the new page's server render ran before the refresh stored anything.
    first.unmount();
    await mount(<Page valuation={current} />);
    expect(callsTo(fetchMock, "/api/market-data/refresh")).toHaveLength(1);
    expect(priceText()).toHaveTextContent("· updating ·");
    await answer("/api/market-data/refresh", refreshAnswer({ listingsUpdated: 2, valuationStale: true }));
    const rebuilds = callsTo(fetchMock, "/api/analytics/recompute");
    expect(rebuilds).toHaveLength(1);
    expect(JSON.parse(String((rebuilds[0][1] as RequestInit).body))).toEqual({ force: false });
  });

  it("keeps an answer that came while no page ran the flow for the next page that does, and applies it once", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    const first = await mount(<Page valuation={current} />);
    first.unmount();
    // Answered while the user is on a page without the flow (the Transactions register, say).
    await answer("/api/market-data/refresh", refreshAnswer({ listingsUpdated: 1, valuationStale: true }));
    const second = await mount(<Page valuation={current} />);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
    await answer("/api/analytics/recompute", json({ result: { status: "BUILT", runId: "run-2" }, valuation: rebuilt }));
    second.unmount();
    await mount(<Page valuation={current} />);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
    expect(callsTo(fetchMock, "/api/market-data/refresh")).toHaveLength(1);
  });

  it("refreshes the page navigated to, and starts no rebuild, when the prepare step it follows built", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    const first = await mount(<Page valuation={stale} />);
    await answer("/api/market-data/refresh", refreshAnswer({ instrumentsPending: 1, valuationStale: true }));
    expect(callsTo(fetchMock, "/api/market-data/prepare")).toHaveLength(1);
    first.unmount();
    await mount(<Page valuation={stale} />);
    await answer("/api/market-data/prepare", json({ status: "DONE", valuation: { status: "BUILT", runId: "run-2" } }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    await advance(10_000);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(0);
  });

  it("follows the refresh with browser storage throwing, starting no second refresh", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    const first = await mount(<Page valuation={current} />);
    first.unmount();
    await mount(<Page valuation={current} />);
    expect(callsTo(fetchMock, "/api/market-data/refresh")).toHaveLength(1);
    await answer("/api/market-data/refresh", refreshAnswer({ valuationStale: true }));
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
  });

  it("forgets an answer no page applied once the tab's throttle has passed: the next page refreshes by itself", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    const first = await mount(<Page valuation={current} />);
    first.unmount();
    await answer("/api/market-data/refresh", refreshAnswer({ listingsUpdated: 1, valuationStale: true }));
    await advance(PRICE_REFRESH_THROTTLE_MS);
    await mount(<Page valuation={current} />);
    expect(callsTo(fetchMock, "/api/market-data/refresh")).toHaveLength(2);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(0);
    await answer("/api/market-data/refresh", refreshAnswer({ valuationStale: true }));
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
  });
});

describe("the rebuild a page-open refresh owes, beside a build already running (review finding A)", () => {
  /** A build another tab started before this page's refresh stored its prices: it ends out of date. */
  const olderBuild: V = { ...current, state: "STALE", runId: "run-2", builtAt: "2026-12-04T21:00:00.000Z" };
  const bodies = (fetchMock: ReturnType<typeof vi.fn>) => callsTo(fetchMock, "/api/analytics/recompute").map(([, init]) => JSON.parse(String((init as RequestInit).body)) as unknown);

  it("is still owed when the build it followed ends stale: one unforced retry, and 'updating' until that build is shown", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    const view = await mount(<Page valuation={current} />);
    await answer("/api/market-data/refresh", refreshAnswer({ listingsUpdated: 2, valuationStale: true }));
    await answer("/api/analytics/recompute", json({ result: { status: "BUSY" } }));
    await advance(UPDATE_POLL_MS);
    await answer("/api/analytics/status", json({ ...current, state: "UPDATING" }));
    await advance(UPDATE_POLL_MS);
    await answer("/api/analytics/status", json(olderBuild));
    // The other tab's build is stored but did not read this refresh's prices: no refresh yet.
    expect(nav.refresh).not.toHaveBeenCalled();
    expect(bodies(fetchMock)).toEqual([{ force: false }, { force: false }]);
    expect(priceText()).toHaveTextContent("· updating ·");
    await answer("/api/analytics/recompute", json({ result: { status: "BUILT", runId: "run-3" } }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(priceText()).toHaveTextContent("· updating ·");
    await act(async () => view.rerender(<Page valuation={{ ...rebuilt, runId: "run-3" }} />));
    expect(priceText()).toHaveTextContent("Prices at 3 Dec 2026 · 100.0% market-priced");
    await advance(UPDATE_POLL_MS * 10);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(2);
  });

  it("follows a second BUSY once and then stops, whatever state that build ends in", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page valuation={stale} />);
    await answer("/api/market-data/refresh", refreshAnswer({ listingsUpdated: 1, valuationStale: true }));
    await answer("/api/analytics/recompute", json({ result: { status: "BUSY" } }));
    await advance(UPDATE_POLL_MS);
    await answer("/api/analytics/status", json(olderBuild));
    await answer("/api/analytics/recompute", json({ result: { status: "BUSY" } }));
    await advance(UPDATE_POLL_MS);
    await answer("/api/analytics/status", json({ ...olderBuild, runId: "run-3", builtAt: "2026-12-04T21:05:00.000Z" }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    await advance(UPDATE_POLL_MS * 10);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(2);
    expect(callsTo(fetchMock, "/api/analytics/status")).toHaveLength(2);
  });

  it("is done at once when the build it followed ends current", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page valuation={current} />);
    await answer("/api/market-data/refresh", refreshAnswer({ listingsUpdated: 2, valuationStale: true }));
    await answer("/api/analytics/recompute", json({ result: { status: "BUSY" } }));
    await advance(UPDATE_POLL_MS);
    await answer("/api/analytics/status", json(rebuilt));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
  });
});

describe("a page-open refresh the provider refused part-way (review finding B)", () => {
  it("rebuilds once, unforced, for what its earlier requests stored", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page valuation={current} />);
    await answer("/api/market-data/refresh", refreshAnswer({ status: "RATE_LIMITED", quotesChanged: 2, ratesChanged: 1, listingsUpdated: 0, valuationStale: true }));
    const recomputes = callsTo(fetchMock, "/api/analytics/recompute");
    expect(recomputes).toHaveLength(1);
    expect(JSON.parse(String((recomputes[0][1] as RequestInit).body))).toEqual({ force: false });
    await answer("/api/analytics/recompute", json({ result: { status: "BUILT", runId: "run-2" }, valuation: rebuilt }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
  });
});

describe("a page-open refresh that ends without an answer (second review, finding B)", () => {
  const failures = [
    ["answers 500", () => json({ error: "Something went wrong" }, 500)],
    ["answers 504", () => json({ error: "timeout" }, 504)],
    ["answers 200 with an unreadable body", () => new Response("not json", { status: 200 })]
  ] as const;

  it.each(failures)("owes one unforced rebuild when it %s: an earlier batch may have stored prices", async (_name, failure) => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page valuation={current} />);
    await answer("/api/market-data/refresh", failure());
    const recomputes = callsTo(fetchMock, "/api/analytics/recompute");
    expect(recomputes).toHaveLength(1);
    expect(JSON.parse(String((recomputes[0][1] as RequestInit).body))).toEqual({ force: false });
    expect(priceText()).toHaveTextContent("· updating ·");
    await answer("/api/analytics/recompute", json({ result: { status: "BUILT", runId: "run-2" }, valuation: rebuilt }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/The update (failed|could not)|could not be finished/)).not.toBeInTheDocument();
  });

  it("owes one unforced rebuild when the request rejects, and refreshes nothing when the rebuild built nothing", async () => {
    const fetchMock = vi.fn((url: string) =>
      url === "/api/market-data/refresh" ? Promise.reject(new TypeError("Failed to fetch")) : Promise.resolve(json({ result: { status: "SKIPPED_UNCHANGED", runId: "run-1" }, valuation: current }))
    );
    vi.stubGlobal("fetch", fetchMock);
    await mount(<Page valuation={current} />);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
    // The stored valuation is the one the page shows, and it matches: nothing to show.
    expect(nav.refresh).not.toHaveBeenCalled();
    expect(priceText()).toHaveTextContent("Prices at 3 Dec 2026 · 100.0% market-priced");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("is applied by the page navigated to when the refresh fails after the user moved on", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    const first = await mount(<Page valuation={current} />);
    first.unmount();
    await mount(<Page valuation={current} />);
    expect(callsTo(fetchMock, "/api/market-data/refresh")).toHaveLength(1);
    await answer("/api/market-data/refresh", json({ error: "Something went wrong" }, 500));
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
    await answer("/api/analytics/recompute", json({ result: { status: "SKIPPED_UNCHANGED", runId: "run-1" }, valuation: current }));
    expect(nav.refresh).not.toHaveBeenCalled();
  });
});

describe("leaving a page while the rebuild a refresh owes is followed (second review, finding A)", () => {
  /** A build another tab started before this page's refresh stored its prices: it ends out of date. */
  const olderBuild: V = { ...current, state: "STALE", runId: "run-2", builtAt: "2026-12-04T21:00:00.000Z" };
  const updating: V = { ...current, state: "UPDATING" };

  it("hands the rebuild to the page navigated to, which runs it in spite of the two-minute throttle, once", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    const first = await mount(<Page valuation={current} />);
    await answer("/api/market-data/refresh", refreshAnswer({ listingsUpdated: 2, valuationStale: true }));
    await answer("/api/analytics/recompute", json({ result: { status: "BUSY" } }));
    // The automatic update was recorded, so the tab's throttle now holds for two minutes.
    expect(window.sessionStorage.getItem(AUTO_UPDATE_STORAGE_KEY)).not.toBeNull();
    // The user moves on while the other tab's build runs; the page's follow ends with it.
    first.unmount();
    const second = await mount(<Page valuation={updating} />);
    await advance(UPDATE_POLL_MS * 3);
    // No second price refresh (its throttle holds), no follow from the page that went, and nothing
    // starts while the other build still runs.
    expect(callsTo(fetchMock, "/api/market-data/refresh")).toHaveLength(1);
    expect(callsTo(fetchMock, "/api/analytics/status")).toHaveLength(0);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
    // That build ends without this refresh's prices; the poller shows it: the owed rebuild runs.
    await act(async () => second.rerender(<Page valuation={olderBuild} />));
    const recomputes = callsTo(fetchMock, "/api/analytics/recompute");
    expect(recomputes).toHaveLength(2);
    expect(JSON.parse(String((recomputes[1][1] as RequestInit).body))).toEqual({ force: false });
    await answer("/api/analytics/recompute", json({ result: { status: "BUILT", runId: "run-3" } }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    // Consumed once: neither this page nor the next starts another.
    await act(async () => second.rerender(<Page valuation={{ ...olderBuild, runId: "run-4" }} />));
    second.unmount();
    await mount(<Page valuation={olderBuild} />);
    await advance(UPDATE_POLL_MS * 3);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(2);
  });

  it("hands it back when the page goes while the rebuild's own request is in flight, with browser storage throwing", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    const first = await mount(<Page valuation={current} />);
    await answer("/api/market-data/refresh", refreshAnswer({ listingsUpdated: 2, valuationStale: true }));
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
    first.unmount();
    await mount(<Page valuation={olderBuild} />);
    // The page navigated to takes the rebuild instead of refreshing prices again.
    expect(callsTo(fetchMock, "/api/market-data/refresh")).toHaveLength(1);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(2);
  });

  it("owes nothing to the next page once the rebuild has finished", async () => {
    const { fetchMock, answer } = deferredFetch();
    vi.stubGlobal("fetch", fetchMock);
    const first = await mount(<Page valuation={current} />);
    await answer("/api/market-data/refresh", refreshAnswer({ listingsUpdated: 2, valuationStale: true }));
    await answer("/api/analytics/recompute", json({ result: { status: "BUSY" } }));
    await advance(UPDATE_POLL_MS);
    await answer("/api/analytics/status", json(rebuilt));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    first.unmount();
    await mount(<Page valuation={stale} />);
    await advance(UPDATE_POLL_MS);
    // The throttles hold, and nothing was handed back.
    expect(callsTo(fetchMock, "/api/market-data/refresh")).toHaveLength(1);
    expect(callsTo(fetchMock, "/api/analytics/recompute")).toHaveLength(1);
  });
});
