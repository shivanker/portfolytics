// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OverviewView } from "@/components/analytics/overview/OverviewView";
import { shadowVerdict } from "@/components/analytics/overview/ShadowCard";
import { instrumentTypeItems } from "@/components/analytics/overview/MoversAndAllocation";
import { NotBuiltState, EmptyScopeState, BeforeInceptionState } from "@/components/analytics/shared/ValuationStates";
import { demoFilters, demoOverview, demoOverviewEmptyScope, demoOverviewNotBuilt } from "@/lib/analytics/fixtures/demo";
import type { OverviewData } from "@/lib/analytics/types";
import { formatGbp, formatPp, formatReturn } from "@/lib/ui/format";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams()
}));

afterEach(() => cleanup());

const links = { linkQuery: "", performance: "/performance", holdings: "/holdings", diversification: "/diversification" };
const names = Object.fromEntries(demoFilters.accounts.map((a) => [a.id, a.name]));
const view = (data: OverviewData) => render(<OverviewView data={data} filters={demoFilters} accountNames={names} links={links} />);

describe("Overview", () => {
  it("renders every section from the demo DTO with ordered headings", () => {
    view(demoOverview);
    const h2s = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(h2s).toEqual(["Portfolio growth", "What changed", "The shadow portfolio", "Top movers", "Allocation at a glance"]);
    const h = demoOverview.headline;
    const summary = screen.getByRole("region", { name: "Summary" });
    expect(within(summary).getByText(formatGbp(h.value))).toBeInTheDocument();
    expect(within(summary).getByText(formatGbp(h.periodGain, { signed: true }))).toBeInTheDocument();
    expect(within(summary).getByText(formatGbp(h.netInvested))).toBeInTheDocument();
    expect(within(summary).getByRole("link", { name: /compare in Performance/ })).toHaveAttribute("href", "/performance");
    expect(screen.getByText(formatReturn(h.twr))).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Growth chart mode" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Value" })).toHaveAttribute("aria-pressed", "true");
  });

  it("explains the timing effect where it is read: its formula, the sentence, and words for pp", () => {
    view(demoOverview);
    const lead = screen.getByRole("region", { name: "Return and growth" });
    const effect = demoOverview.headline.timing.effect!;
    expect(within(lead).getByText("Timing effect (IRR − TWR)")).toBeInTheDocument();
    expect(within(lead).getByText(effect < 0 ? "More of your money was invested during weaker stretches." : "More of your money was invested during stronger stretches.")).toBeInTheDocument();
    expect(within(lead).getByText(/percentage points, IRR minus TWR, both annualised$/)).toHaveClass("sr-only");
  });

  it("shows two gainers and two detractors, linking to holding detail", () => {
    view(demoOverview);
    const list = screen.getByRole("list", { name: "Largest additions to and deductions from gain" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(4);
    expect(within(rows[0]).getByRole("link")).toHaveAttribute("href", `/holdings/${demoOverview.movers.top[0].instrumentId}`);
    expect(rows[3]).toHaveTextContent(demoOverview.movers.bottom[1].name);
  });

  it("states a missing group instead of filling it with the other sign", () => {
    view({ ...demoOverview, movers: { top: demoOverview.movers.top, bottom: [] } });
    expect(screen.getByText("No deductions this period")).toBeInTheDocument();
  });

  it("isolates a failed section and keeps the rest", () => {
    view({ ...demoOverview, errors: [{ section: "waterfall", message: "The bridge could not be computed.", lastSuccessfulAt: "2026-11-19T06:00:00.000Z" }] });
    expect(screen.getByText("Couldn’t load what changed")).toBeInTheDocument();
    expect(screen.getByText(/Last successful result 19 Nov 2026, 06:00 UTC/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "The shadow portfolio" })).toBeInTheDocument();
  });

  it("reports benchmark coverage gaps without touching portfolio figures", () => {
    const b = demoOverview.headline.benchmark!;
    view({
      ...demoOverview,
      headline: { ...demoOverview.headline, benchmark: { ...b, coverage: { ...b.coverage, status: "UNAVAILABLE", reason: "STARTS_AFTER_PERIOD_START", firstQuoteDate: "2021-01-04" }, shadowValue: null, aheadBy: null, irrGap: null } }
    });
    // Both the summary strip and the shadow card say so; neither shows a £0 difference.
    expect(screen.getAllByText("No FTSE All-World history for these dates")).toHaveLength(2);
    expect(screen.getByText(/quotes start on 4 Jan 2021/)).toBeInTheDocument();
    expect(screen.getByText(formatGbp(demoOverview.headline.value))).toBeInTheDocument();
  });

  it("names the shadow's rates and, with partial coverage, groups the matched rates under the comparison date", () => {
    const b = demoOverview.headline.benchmark!;
    view(demoOverview);
    expect(screen.getByText("Your deposits and withdrawals, invested in FTSE All-World on the same dates.")).toBeInTheDocument();
    expect(screen.getByText("Portfolio minus shadow")).toBeInTheDocument();
    expect(screen.getByText("Shadow IRR")).toBeInTheDocument();
    expect(screen.queryByText(/^Comparison from/)).toBeNull();
    cleanup();

    const matched = { ...demoOverview.headline.irr, value: 0.1523, window: { start: "2021-03-02", end: "2026-11-20", days: 2090 } };
    view({
      ...demoOverview,
      headline: {
        ...demoOverview.headline,
        benchmark: {
          ...b,
          coverage: { ...b.coverage, status: "PARTIAL", reason: "STARTS_AFTER_PERIOD_START", firstQuoteDate: "2021-03-01", coverageStart: "2021-03-02" },
          matchedIrr: matched,
          matchedNetFlows: "250000.00",
          irrGap: 0.1523 - b.irr.value!
        }
      }
    });
    expect(screen.getByText("Comparison from 2 Mar 2021")).toBeInTheDocument();
    const group = screen.getByText("Comparison from 2 Mar 2021").parentElement!;
    expect(within(group).getByText(formatReturn(matched))).toBeInTheDocument();
    expect(within(group).getByText(formatReturn(b.irr))).toBeInTheDocument();
    expect(within(group).getByText(formatPp(0.1523 - b.irr.value!).replace(/\s/g, " "))).toBeInTheDocument();
  });

  it("words the shadow verdict from the displayed difference", () => {
    expect(shadowVerdict("182117.87")).toBe("Ahead of");
    expect(shadowVerdict("-3")).toBe("Behind");
    expect(shadowVerdict("0.40")).toBe("Level with");
    expect(shadowVerdict(null)).toBeNull();
  });

  it("labels each instrument type with whole pounds and its weight in a fully valued portfolio", () => {
    view(demoOverview);
    const list = screen.getByRole("list", { name: "Allocation by instrument type" });
    for (const slice of demoOverview.instrumentTypes.filter((s) => s.weight > 0)) {
      expect(within(list).getByText(formatGbp(slice.value))).toBeInTheDocument();
    }
  });

  it("switches the glance to unknown weights when the total is incomplete", () => {
    const items = instrumentTypeItems(demoOverview.instrumentTypes, false);
    expect(items.every((i) => i.weight === null)).toBe(true);
    expect(instrumentTypeItems(demoOverview.instrumentTypes, true).every((i) => i.weight !== null)).toBe(true);
  });
});

describe("page states", () => {
  it("the not-built fixture has no run and empty computed sections", () => {
    expect(demoOverviewNotBuilt.query.run).toBeNull();
    expect(demoOverviewNotBuilt.growth.points).toHaveLength(0);
    expect(demoOverviewNotBuilt.trust.valuation.state).toBe("NOT_BUILT");
    expect(demoOverviewEmptyScope.query.scope.empty).toBe(true);
    expect(demoOverviewEmptyScope.query.accountIds).toEqual([]);
  });

  it("not built: offers to build, and keeps the ledger-only holdings table", () => {
    const { rerender } = render(
      <NotBuiltState
        hasTransactions
        valuation={demoOverviewNotBuilt.trust.valuation}
        holdings={[{ accountId: "a", accountName: "Trading 212 ISA", instrumentId: "i", instrumentName: "NVIDIA", symbol: "NVDA", quantity: "2008.811000", bookCost: "26859.12", averageCost: "13.37", costCurrency: "GBP" }]}
      />
    );
    expect(screen.getByRole("heading", { name: "Valuation not built yet" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Build valuation" })).toBeInTheDocument();
    rerender(<NotBuiltState hasTransactions valuation={{ ...demoOverviewNotBuilt.trust.valuation, state: "UPDATING" }} holdings={[]} />);
    expect(screen.getByRole("heading", { name: "Valuation is being built" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Build valuation" })).not.toBeInTheDocument();
    rerender(
      <NotBuiltState
        hasTransactions
        valuation={demoOverviewNotBuilt.trust.valuation}
        holdings={[{ accountId: "a", accountName: "Trading 212 ISA", instrumentId: "i", instrumentName: "NVIDIA", symbol: "NVDA", quantity: "2008.811000", bookCost: "26859.12", averageCost: "13.37", costCurrency: "GBP" }]}
      />
    );
    const table = screen.getByRole("region", { name: "Ledger-derived holdings" });
    expect(within(table).getByText("NVIDIA")).toBeInTheDocument();
    expect(within(table).getByText("2,008.811")).toBeInTheDocument();
    expect(within(table).getByText("£26,859.12")).toBeInTheDocument();
  });

  it("a new ledger shows the import action and no broker connection", () => {
    render(<NotBuiltState hasTransactions={false} valuation={null} holdings={[]} />);
    expect(screen.getByText("Add transactions to see your portfolio")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Import transactions" })).toHaveAttribute("href", "/imports");
    expect(screen.queryByRole("link", { name: /Connect a broker/ })).not.toBeInTheDocument();
  });

  it("empty scope and before-inception states offer a way out with dates", () => {
    render(<EmptyScopeState allAccountsHref="/?period=1Y" />);
    expect(screen.getByRole("link", { name: "Show all accounts" })).toHaveAttribute("href", "/?period=1Y");
    cleanup();
    render(<BeforeInceptionState period={{ requestedStart: "2019-01-01", end: "2019-12-31" }} inception="2020-08-17" />);
    expect(screen.getByText(/1 Jan 2019 – 31 Dec 2019 ends before your first transaction on 17 Aug 2020/)).toBeInTheDocument();
  });
});
