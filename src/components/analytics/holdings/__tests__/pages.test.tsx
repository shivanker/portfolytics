// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { demoFilters, demoHoldingDetailFor, demoHoldingsFor, demoTrust } from "@/lib/analytics/fixtures/demo";
import type { HoldingDetail, HoldingsData } from "@/lib/analytics/types";
import { holdingsEmptyScope, holdingsNotBuilt } from "./state-fixtures";

const services = vi.hoisted(() => ({
  getHoldings: vi.fn(),
  getHoldingDetail: vi.fn(),
  getTrustSummary: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error("NEXT_HTTP_ERROR_FALLBACK;404");
  })
}));

vi.mock("next/navigation", () => ({
  notFound: services.notFound,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/holdings",
  useSearchParams: () => new URLSearchParams()
}));

vi.mock("@/lib/analytics/services", () => ({
  AnalyticsNotImplementedError: class extends Error {},
  getAnalyticsFilters: async () => demoFilters,
  getHoldings: services.getHoldings,
  getHoldingDetail: services.getHoldingDetail,
  getTrustSummary: services.getTrustSummary,
  // Demo instrument ids are their own tokens.
  resolveInstrumentToken: async (_vault: unknown, token: string) => (demoHoldingDetailFor(token) ? token : null)
}));

vi.mock("@/components/analytics/shell/server-context", async () => {
  const { parseAnalyticsSearchParams } = await import("@/lib/analytics/search-params");
  const { pickGlobalParams } = await import("@/components/analytics/shell/url-state");
  return {
    loadAnalyticsContext: async (record: Promise<Record<string, string>>) => {
      const params = new URLSearchParams(await record);
      return {
        user: { id: "user-1" },
        vault: "vault-of-user-1",
        identity: { email: "dev@example.test", baseCurrency: "GBP" },
        params,
        input: parseAnalyticsSearchParams(Object.fromEntries(params)),
        linkQuery: pickGlobalParams(params).toString(),
        demo: true
      };
    },
    accountNames: (filters: typeof demoFilters) => Object.fromEntries(filters.accounts.map((a) => [a.id, a.name])),
    allAccountsHref: (path: string) => `${path}?all`,
    loadLedgerHoldings: async () => ({ holdings: [], hasTransactions: true }),
    pageHref: (path: string, q: string) => (q ? `${path}?${q}` : path)
  };
});

vi.mock("@/components/analytics/shell/AnalyticsShell", () => ({
  AnalyticsShell: ({ title, subtitle, toolbarExtra, children }: { title: ReactNode; subtitle?: ReactNode; toolbarExtra?: ReactNode; children: ReactNode }) => (
    <div>
      <h1>{title}</h1>
      <p data-testid="subtitle">{subtitle}</p>
      {toolbarExtra}
      {children}
    </div>
  )
}));
vi.mock("@/components/analytics/shared/ValuationStates", () => ({
  NotBuiltState: () => <p>Valuation is being built</p>,
  EmptyScopeState: ({ allAccountsHref }: { allAccountsHref: string }) => <a href={allAccountsHref}>No accounts match</a>,
  BeforeInceptionState: () => <p>Before inception</p>
}));
vi.mock("@/components/analytics/holdings/HoldingsView", () => ({
  HoldingsView: ({ data }: { data: HoldingsData }) => <p>Register {data.status} with {data.rows.length} rows</p>
}));
vi.mock("@/components/analytics/holdings/HoldingDetailView", () => ({
  HoldingDetailView: ({ detail, outsideScopeAccount }: { detail: HoldingDetail; outsideScopeAccount?: string | null }) => (
    <p>
      Detail {detail.instrument.id} filter {detail.accountFilter ?? "none"} outside {outsideScopeAccount ?? "none"}
    </p>
  )
}));
vi.mock("@/components/analytics/holdings/DetailControls", () => ({
  AccountFilter: ({ accounts, selected }: { accounts: HoldingDetail["accounts"]; selected: string | null }) => (
    <p>
      Filter over {accounts.length} accounts, selected {selected ?? "all"}
    </p>
  ),
  DetailBreadcrumb: () => null
}));

import HoldingsPage from "@/app/holdings/page";
import HoldingDetailPage from "@/app/holdings/[instrumentToken]/page";

beforeEach(() => {
  services.getHoldings.mockReset();
  services.getHoldingDetail.mockReset();
  services.getTrustSummary.mockReset().mockResolvedValue(demoTrust);
  services.getHoldingDetail.mockImplementation(async (_user: string, p: { instrumentId: string; accountId?: string }) => demoHoldingDetailFor(p.instrumentId, p.accountId));
  services.notFound.mockClear();
});
afterEach(() => cleanup());

const detailPage = (instrumentToken: string, search: Record<string, string> = {}) =>
  HoldingDetailPage({ params: Promise.resolve({ instrumentToken }), searchParams: Promise.resolve(search) });

describe("Holdings route", () => {
  it("asks the service for the status tab in the URL", async () => {
    services.getHoldings.mockImplementation(async (_u: string, q: { status: HoldingsData["status"] }) => demoHoldingsFor(q.status));
    render(await HoldingsPage({ searchParams: Promise.resolve({ status: "closed", period: "1Y" }) }));
    expect(services.getHoldings).toHaveBeenCalledWith("vault-of-user-1", expect.objectContaining({ status: "CLOSED", period: "1Y" }));
    expect(screen.getByText(`Register CLOSED with ${demoHoldingsFor("CLOSED").rows.length} rows`)).toBeInTheDocument();
  });

  it("shows the not-built state before the first valuation", async () => {
    services.getHoldings.mockResolvedValue(holdingsNotBuilt);
    render(await HoldingsPage({ searchParams: Promise.resolve({}) }));
    expect(screen.getByText("Valuation is being built")).toBeInTheDocument();
  });

  it("shows the empty-scope state for a selection matching no account, never widening it", async () => {
    services.getHoldings.mockResolvedValue(holdingsEmptyScope);
    render(await HoldingsPage({ searchParams: Promise.resolve({ accounts: "someone-else" }) }));
    expect(screen.getByRole("link", { name: "No accounts match" })).toHaveAttribute("href", "/holdings?all");
  });

  it("keeps the register when the evidence fails", async () => {
    services.getHoldings.mockResolvedValue(demoHoldingsFor("OPEN"));
    services.getTrustSummary.mockRejectedValue(new Error("boom"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    render(await HoldingsPage({ searchParams: Promise.resolve({}) }));
    expect(screen.getByText(/^Register OPEN/)).toBeInTheDocument();
    error.mockRestore();
  });
});

describe("Holding detail route", () => {
  it("responds 404 when the service does not know the instrument", async () => {
    await expect(detailPage("no-such-instrument")).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    expect(services.notFound).toHaveBeenCalledTimes(1);
  });

  it("responds 404 when the narrowed call returns nothing for an account that held it", async () => {
    services.getHoldingDetail.mockImplementation(async (_u: string, p: { instrumentId: string; accountId?: string }) =>
      p.accountId ? null : demoHoldingDetailFor(p.instrumentId)
    );
    await expect(detailPage("demo-ins-nvda", { account: "demo-acc-t212-isa" })).rejects.toThrow("404");
  });

  it("narrows to the row's account and offers the instrument's other accounts", async () => {
    render(await detailPage("demo-ins-vuag", { account: "demo-acc-ibkr-gia" }));
    expect(services.getHoldingDetail).toHaveBeenCalledWith("vault-of-user-1", expect.objectContaining({ instrumentId: "demo-ins-vuag", accountId: "demo-acc-ibkr-gia" }));
    expect(screen.getByText("Detail demo-ins-vuag filter demo-acc-ibkr-gia outside none")).toBeInTheDocument();
    expect(screen.getByText("Filter over 2 accounts, selected demo-acc-ibkr-gia")).toBeInTheDocument();
    expect(screen.getByTestId("subtitle")).toHaveTextContent("17 Aug 2020 – 20 Nov 2026 · VUAG · IBKR GIA");
  });

  it("shows every account in scope when the account filter is outside it", async () => {
    render(await detailPage("demo-ins-vuag", { account: "demo-acc-pension" }));
    expect(screen.getByText("Detail demo-ins-vuag filter none outside Workplace pension")).toBeInTheDocument();
    expect(screen.getByTestId("subtitle")).toHaveTextContent("VUAG · 2 accounts");
  });

  it("decodes the instrument id from the path", async () => {
    await expect(detailPage("demo%2Dins%2Dnvda")).resolves.toBeTruthy();
    expect(services.getHoldingDetail).toHaveBeenCalledWith("vault-of-user-1", expect.objectContaining({ instrumentId: "demo-ins-nvda" }));
  });
});
