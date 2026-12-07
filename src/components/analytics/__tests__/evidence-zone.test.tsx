// @vitest-environment jsdom
/**
 * The zone the evidence strip names beside live times (review finding C): the zone the displayed
 * build's marks were formatted in (`query.timeZone`), carried by the analytics shell, never the
 * user's current setting, which may have changed since that build. Synthetic values only.
 */
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnalyticsShell } from "@/components/analytics/shell/AnalyticsShell";
import { EvidenceStrip } from "@/components/analytics/shared/EvidenceStrip";
import { PRICE_REFRESH_STORAGE_KEY, forgetPriceOperation } from "@/components/analytics/shared/UpdateNow";
import { liveQuotePositions } from "@/components/analytics/shared/evidence";
import { demoFilters, demoLiveQuery, demoLiveTrust } from "@/lib/analytics/fixtures/demo";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams()
}));
vi.mock("@/components/Nav", () => ({ Nav: () => <nav aria-label="Primary" /> }));
vi.mock("@/lib/env", () => ({ env: { MARKET_DATA_ENABLED: true } }));

beforeEach(() => {
  // The page-open refresh ran moments ago in this tab: nothing is requested.
  window.sessionStorage.setItem(PRICE_REFRESH_STORAGE_KEY, String(Date.now()));
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("no request expected"))));
});
afterEach(() => {
  forgetPriceOperation();
  cleanup();
  window.sessionStorage.clear();
  vi.unstubAllGlobals();
});

describe("the strip's live heading under the analytics shell", () => {
  it("names the zone the build's times were formatted in after the user changed their setting", async () => {
    // The build (and so its marks, 15:42) is in Europe/London; the setting now says America/New_York.
    const query = { ...demoLiveQuery("live"), timeZone: "Europe/London" };
    const filters = { ...demoFilters, settings: { ...demoFilters.settings, timeZone: "America/New_York" } };
    const trust = demoLiveTrust("live");
    let container: HTMLElement | undefined;
    await act(async () => {
      container = render(
        <AnalyticsShell user={{ email: "dev@example.test", baseCurrency: "GBP" }} title="Overview" filters={filters} query={query} valuation={trust.valuation} showControls={false}>
          <EvidenceStrip trust={trust} />
        </AnalyticsShell>
      ).container;
    });
    const details = container!.querySelector("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    expect(
      screen.getByText(`Prices at 20 Nov 2026, 15:42: live quotes for ${liveQuotePositions(trust).length} holdings, closing prices for the rest (times in Europe/London)`)
    ).toBeInTheDocument();
    expect(screen.queryByText(/America\/New_York/)).not.toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled();
  });
});
