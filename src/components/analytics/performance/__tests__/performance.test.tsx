// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { demoFilters, demoPerformance, demoTrust } from "@/lib/analytics/fixtures/demo";
import type { PerformanceData } from "@/lib/analytics/types";
import { PerformanceView } from "@/components/analytics/performance/PerformanceView";
import { PerformanceSelectionProvider, usePerformanceSelection } from "@/components/analytics/performance/selection";
import { PeriodTable } from "@/components/analytics/performance/PeriodTable";
import { DecisionMap } from "@/components/analytics/performance/DecisionMap";
import { recoveryText } from "@/components/analytics/performance/Drawdown";
import { accountStartNote } from "@/components/analytics/performance/ByAccount";
import { partialYearsNote, yearTick } from "@/components/analytics/performance/CalendarYears";
import { defaultBand } from "@/components/analytics/performance/logic";
import { formatGbp, formatPp, formatReturn } from "@/lib/ui/format";
import {
  demoPerformanceAllErrors,
  demoPerformanceBenchmarkPartial,
  demoPerformanceBenchmarkUnavailable,
  demoPerformanceNoBenchmark,
  demoPerformanceShortWindow
} from "./state-fixtures";

const push = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/performance",
  // Read the live URL so page-local parameters set before render are honoured.
  useSearchParams: () => new URLSearchParams(window.location.search)
}));
vi.mock("@/components/SnapTradeSyncPanel", () => ({ SnapTradeSyncPanel: () => null }));

beforeEach(() => window.history.replaceState(null, "", "/performance"));
afterEach(() => cleanup());

/** Formatted figures can contain no-break spaces; match them as the DOM normaliser does. */
const txt = (s: string) => s.replace(/\s/g, " ");
const names = Object.fromEntries(demoFilters.accounts.map((a) => [a.id, a.name]));
const view = (data: PerformanceData) =>
  render(<PerformanceView data={data} filters={demoFilters} trust={demoTrust} trustError={null} accountNames={names} linkQuery="period=ALL" snapTrade={false} />);

describe("Performance page", () => {
  it("renders every section in design order with in-page links to the four anchors", () => {
    view(demoPerformance);
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "Portfolio vs shadow",
      "Timing effect",
      "Benchmark difference",
      "IRR by calendar year",
      "Return history",
      "Monthly returns",
      "Period detail",
      "Contributions",
      "Drawdown",
      "Where returns came from",
      "Decision map",
      "By account"
    ]);
    const nav = screen.getByRole("navigation", { name: "On this page" });
    const hrefs = within(nav).getAllByRole("link").map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual(["#calendar", "#history", "#periods", "#sources"]);
    for (const href of hrefs) expect(document.getElementById(href!.slice(1))).not.toBeNull();
  });

  it("leads with the portfolio IRR, the shadow IRR and the difference in pp", () => {
    view(demoPerformance);
    const duel = demoPerformance.benchmarkDuel!;
    const lead = screen.getByRole("region", { name: "Return against the shadow portfolio" });
    expect(within(lead).getByText("Shadow IRR")).toBeInTheDocument();
    expect(within(lead).getByText("Portfolio minus shadow")).toBeInTheDocument();
    expect(within(lead).queryByText(/^Comparison from/)).toBeNull();
    expect(within(lead).getByText("Your deposits and withdrawals, invested in FTSE All-World on the same dates.")).toBeInTheDocument();
    expect(within(lead).getByText(formatReturn(duel.shadowIrr))).toBeInTheDocument();
    expect(within(lead).getByText(txt(formatPp(duel.irrGap)))).toBeInTheDocument();
    expect(screen.getByText(formatGbp(duel.aheadBy, { signed: true }))).toBeInTheDocument();
    expect(screen.getByText(/Ahead of FTSE All-World/)).toBeInTheDocument();
  });

  it("marks partial calendar years with an asterisk, dates them in one line, and uses the same mark in Period detail", () => {
    const years = demoPerformance.calendarYears;
    const partial = years.filter((y) => y.partial);
    expect(partial.length).toBeGreaterThan(0);
    expect(yearTick(partial[0])).toBe(`${partial[0].year}*`);
    expect(yearTick(years.find((y) => !y.partial)!)).not.toMatch(/\*/);
    expect(partialYearsNote([{ year: 2020, partial: true, start: "2020-08-17", end: "2020-12-31" }, { year: 2021, partial: false, start: "2021-01-01", end: "2021-12-31" }])).toBe(
      "* Partial year: 2020 (17 Aug – 31 Dec)"
    );
    view(demoPerformance);
    expect(screen.getByText(partialYearsNote(years)!)).toBeInTheDocument();
    const periods = screen.getByRole("region", { name: "Period detail" });
    expect(within(periods).getAllByText(", partial year")).toHaveLength(demoPerformance.periodTable.filter((r) => r.partial).length);
  });

  it("renders the heatmap as a native table with year row headers, month column headers and labelled cell buttons", () => {
    view(demoPerformance);
    const region = screen.getByRole("region", { name: "Monthly IRR returns, in per cent" });
    const table = within(region).getByRole("table");
    expect(within(table).getAllByRole("columnheader")).toHaveLength(13);
    expect(within(table).getAllByRole("rowheader").map((th) => th.textContent)).toEqual(["2020", "2021", "2022", "2023", "2024", "2025", "2026"]);
    const buttons = within(table).getAllByRole("button");
    expect(buttons).toHaveLength(demoPerformance.monthly.length);
    // One tab stop for the whole grid (roving tabindex), on the latest month.
    expect(buttons.filter((b) => b.tabIndex === 0)).toHaveLength(1);
    expect(screen.getByRole("button", { name: /^Nov 2026, money-weighted return .*partial month/ })).toHaveAttribute("tabindex", "0");
    const outside = 7 * 12 - demoPerformance.monthly.length;
    expect(within(table).getAllByText("Outside the selected period")).toHaveLength(outside);
  });

  it("expands a year inline, most recent month first, and keeps the expansion in the URL", () => {
    view(demoPerformance);
    const toggle = screen.getByRole("button", { name: /^2024\s*,\s*show months$/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: /^2024\s*,\s*months shown$/ })).toHaveAttribute("aria-expanded", "true");
    const periods = screen.getByRole("region", { name: "Period detail" });
    const headers = within(periods).getAllByRole("rowheader").map((th) => (th.textContent ?? "").replace("▶", ""));
    const at = headers.findIndex((h) => h.startsWith("2024"));
    expect(headers[at + 1]).toMatch(/^Dec 2024/);
    expect(headers[at + 12]).toMatch(/^Jan 2024/);
    expect(window.location.search).toBe("?years=2024");
  });

  it("opens a period's exact figures inline, in pennies, without leaving the table", () => {
    view(demoPerformance);
    const row = demoPerformance.periodTable.find((r) => r.start.startsWith("2025"))!;
    const button = screen.getByRole("button", { name: "Exact figures for 2025" });
    // A 44px cell of its own, apart from the year expander in the row header.
    expect(button.closest("th")).toBeNull();
    expect(button.closest("td")).not.toBeNull();
    expect(button).toHaveClass("h-11", "w-11");
    expect(button).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    const detail = document.getElementById(button.getAttribute("aria-controls")!)!;
    expect(detail.tagName).toBe("TR");
    expect(detail).toHaveTextContent(txt(formatGbp(row.closing, { decimals: 2 })));
    expect(detail).toHaveTextContent(txt(formatGbp(`-${row.withdrawals}`, { decimals: 2 })));
    expect(detail).toHaveTextContent("Cash amounts are the sum of the months");
  });

  it("selecting a heatmap cell expands its year and focuses the month row", () => {
    view(demoPerformance);
    fireEvent.click(screen.getByRole("button", { name: /^Mar 2022, money-weighted return/ }));
    expect(screen.getByRole("button", { name: /^2022\s*,\s*months shown$/ })).toHaveAttribute("aria-expanded", "true");
    expect(document.activeElement?.tagName).toBe("TH");
    expect(document.activeElement).toHaveTextContent(/^Mar 2022/);
    expect(document.activeElement?.closest("tr")).toHaveClass("bg-wash");
  });

  it("shows withdrawals and fees with minus signs and undefined returns with their reason", () => {
    view(demoPerformanceShortWindow);
    const periods = screen.getByRole("region", { name: "Period detail" });
    expect(within(periods).getAllByText("No return: The cash flows never change sign, so no rate solves them.").length).toBeGreaterThan(0);
    view(demoPerformance);
    const row2025 = screen.getAllByRole("button", { name: /^2025\s*,\s*show months$/ })[0].closest("tr")!;
    const withdrawals = demoPerformance.periodTable.find((r) => r.start.startsWith("2025"))!.withdrawals;
    expect(within(row2025).getByText(formatGbp(`-${withdrawals}`))).toBeInTheDocument();
  });

  it("isolates every failed section and keeps navigation and the rest of the page", () => {
    view(demoPerformanceAllErrors);
    for (const name of [
      "portfolio returns",
      "the timing effect",
      "the shadow comparison",
      "the benchmark difference",
      "calendar-year returns",
      "return history",
      "monthly returns",
      "period detail",
      "contributions",
      "drawdown",
      "sources of return",
      "the decision map",
      "returns by account"
    ]) {
      expect(screen.getByText(`Couldn’t load ${name}`)).toBeInTheDocument();
    }
    expect(screen.getAllByText(/Last successful result 19 Nov 2026, 06:00 UTC/).length).toBeGreaterThan(5);
    expect(screen.getByRole("navigation", { name: "On this page" })).toBeInTheDocument();
  });

  it("still leads with the IRR from the shadow comparison when only the timing section fails", () => {
    view({ ...demoPerformance, errors: [{ section: "timing", message: "Timing failed.", lastSuccessfulAt: null }] });
    expect(screen.getByText("Couldn’t load the timing effect")).toBeInTheDocument();
    expect(screen.queryByText("Couldn’t load portfolio returns")).toBeNull();
    const lead = screen.getByRole("region", { name: "Return against the shadow portfolio" });
    expect(lead).toHaveTextContent(formatReturn(demoPerformance.benchmarkDuel!.actualIrr).replace("≈", ""));
  });

  it("keeps the timing call-out and the other sections when only one section fails", () => {
    view({ ...demoPerformance, errors: [{ section: "monthly", message: "Monthly returns failed.", lastSuccessfulAt: null }] });
    expect(screen.getByText("Couldn’t load monthly returns")).toBeInTheDocument();
    expect(screen.getByText("No earlier result is available.")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Monthly IRR returns, in per cent" })).toBeNull();
    expect(screen.getByRole("region", { name: "Period detail" })).toBeInTheDocument();
    expect(screen.getByText(txt(formatPp(demoPerformance.timing.effect)))).toBeInTheDocument();
  });
});

describe("benchmark states", () => {
  it("with no benchmark selected, asks for one and drops the shadow shapes", () => {
    view(demoPerformanceNoBenchmark);
    expect(screen.getByRole("heading", { level: 2, name: "Portfolio vs shadow" }).closest("section")).toHaveTextContent("No benchmark selected");
    expect(screen.getByText(/Choose a benchmark beside the shadow chart/)).toBeInTheDocument();
    expect(screen.queryByText("Shadow IRR · diamond")).toBeNull();
  });

  it("with coverage unavailable, hides only the shadow figures and keeps the portfolio", () => {
    view(demoPerformanceBenchmarkUnavailable);
    const lead = screen.getByRole("region", { name: "Return against the shadow portfolio" });
    const rows = within(lead).getAllByRole("definition").map((dd) => dd.textContent);
    expect(rows).toEqual(["—", "—"]);
    expect(lead).toHaveTextContent(formatReturn(demoPerformance.timing.irr).replace("≈", ""));
    expect(screen.getByText("No FTSE All-World history for these dates")).toBeInTheDocument();
    expect(screen.getAllByText(/VWRP.L quotes start on 4 Jan 2027/).length).toBeGreaterThan(0);
    expect(screen.getByText(/the portfolio result is unchanged/)).toBeInTheDocument();
  });

  it("with partial coverage, dates the comparison and reports clamped withdrawals", () => {
    view(demoPerformanceBenchmarkPartial);
    expect(screen.getByText(/Compared from 2 Mar 2021/)).toBeInTheDocument();
    expect(screen.getByText(/1 withdrawal was larger than the shadow’s value/)).toBeInTheDocument();
  });

  it("with partial coverage, keeps the full-period hero and groups the matched rates and their gap", () => {
    view(demoPerformanceBenchmarkPartial);
    const duel = demoPerformanceBenchmarkPartial.benchmarkDuel!;
    const lead = screen.getByRole("region", { name: "Return against the shadow portfolio" });
    // The hero is still the full-period portfolio IRR.
    expect(lead).toHaveTextContent(formatReturn(demoPerformance.timing.irr).replace("≈", ""));
    expect(within(lead).getByText("Comparison from 2 Mar 2021")).toBeInTheDocument();
    const terms = within(lead).getAllByRole("term").map((dt) => dt.textContent);
    const values = within(lead).getAllByRole("definition").map((dd) => (dd.textContent ?? "").replace(/\s/g, " "));
    expect(terms).toEqual(["Portfolio IRR", "Shadow IRR", "Portfolio minus shadow"]);
    expect(values).toEqual([formatReturn(duel.matchedIrr), formatReturn(duel.shadowIrr), txt(formatPp(duel.irrGap))]);
    // The displayed gap is reproducible from the two displayed rates, to rounding.
    const pct = (s: string) => Number(s.replace("≈", "").replace("−", "-").replace(/[^\d.+-]/g, ""));
    expect(Math.abs(pct(values[0]) - pct(values[1]) - pct(values[2]))).toBeLessThanOrEqual(0.011);
    expect(duel.matchedIrr!.value).not.toBe(duel.actualIrr.value);
  });
});

describe("short window and first events", () => {
  it("keeps the single rows and points and explains what cannot be measured yet", () => {
    view(demoPerformanceShortWindow);
    // Timing is suppressed when the IRR is undefined.
    expect(screen.getByText("The timing effect needs both returns on the same dates.")).toBeInTheDocument();
    // Rolling 12 months needs a full year.
    expect(screen.getByText("Not a full year yet")).toBeInTheDocument();
    // Contributions default to months for a short window; known zeros stay £0.
    expect(screen.getByRole("button", { name: "Month" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(/every bucket is £0/)).toBeInTheDocument();
    // No fall below a previous high.
    expect(screen.getByText("No fall below a previous high in this window.")).toBeInTheDocument();
    expect(recoveryText(null)).toBe("—");
    // One holding, one row; the account IRR is undefined with its reason.
    const sources = screen.getByRole("region", { name: "Largest contributions" });
    expect(within(sources).getAllByRole("row")).toHaveLength(2);
    const accounts = screen.getByRole("region", { name: "Returns by account" });
    expect(within(accounts).getByText("The cash flows never change sign, so no rate solves them.")).toBeInTheDocument();
    expect(screen.getByText("Showing one account.")).toBeInTheDocument();
  });

  it("dates accounts that start after the window and reports recovery as days or ongoing", () => {
    const later = demoPerformance.byAccount.find((a) => a.accountId === "demo-acc-ibkr-gia")!;
    expect(accountStartNote(later, demoPerformance.query.period.start)).toBe("From 1 Mar 2022");
    expect(accountStartNote(demoPerformance.byAccount[0], demoPerformance.query.period.start)).toBeNull();
    expect(recoveryText({ depth: -0.3, peak: "2021-11-30", trough: "2022-11-05", recovered: "2023-11-13", daysToRecover: 713 })).toBe("713 days");
    expect(recoveryText({ depth: -0.3, peak: "2021-11-30", trough: "2022-11-05", recovered: null, daysToRecover: null })).toBe("Ongoing");
  });
});

describe("where returns came from", () => {
  it("the compact preview leads with IRR and Contribution, then its components", () => {
    view(demoPerformance);
    const preview = screen.getByRole("region", { name: "Largest contributions" });
    expect(within(preview).getAllByRole("columnheader").map((th) => th.textContent)).toEqual(["Holding", "IRR", "Contribution", "Realised", "Unrealised Δ", "Income"]);
  });

  it("shows the top five, then the full register ending with the remainder and a total equal to the period gain", () => {
    view(demoPerformance);
    const top = screen.getByRole("region", { name: "Largest contributions" });
    expect(within(top).getAllByRole("row")).toHaveLength(6);
    const summary = screen.getByText(`All ${demoPerformance.holdings.length} positions`);
    fireEvent.click(summary);
    const register = screen.getByRole("region", { name: "All positions and the cash remainder" });
    const a = demoPerformance.attribution;
    const totalRow = within(register).getByText("Period gain").closest("tr")!;
    expect(totalRow).toHaveTextContent(formatGbp(a.total, { signed: true }));
    const feesRow = within(register).getByText("Account fees").closest("tr")!;
    expect(feesRow).toHaveTextContent(formatGbp(`-${a.accountFees}`, { signed: true }));
    expect(within(register).queryByText("Unexplained difference")).toBeNull();
    // Every position plus header, five remainder lines and the total.
    expect(within(register).getAllByRole("row")).toHaveLength(1 + demoPerformance.holdings.length + 5 + 1);
  });

  it("surfaces an attribution that does not close instead of hiding it", () => {
    view({ ...demoPerformance, attribution: { ...demoPerformance.attribution, total: "999999.99" } });
    fireEvent.click(screen.getByText(`All ${demoPerformance.holdings.length} positions`));
    expect(screen.getByText("Unexplained difference")).toBeInTheDocument();
  });
});

describe("decision map", () => {
  it("defaults to positions held a year or more and lists them in the table alternative", () => {
    render(<DecisionMap holdings={demoPerformance.holdings} linkQuery="" error={null} />);
    expect(screen.getByRole("button", { name: "1Y or more" })).toHaveAttribute("aria-pressed", "true");
    const annual = demoPerformance.holdings.filter((h) => h.irr.value !== null && h.irr.annualised);
    fireEvent.click(screen.getByText("View figures"));
    const table = screen.getByRole("region", { name: "Positions held a year or more" });
    expect(within(table).getAllByRole("row")).toHaveLength(annual.length + 1);
    expect(screen.getByText(/1 more position under Under 1Y/)).toBeInTheDocument();
  });

  it("shows period returns under a year from the page-local parameter, never mixed with annual rates", () => {
    window.history.replaceState(null, "", "/performance?map=period");
    render(<DecisionMap holdings={demoPerformance.holdings} linkQuery="" error={null} />);
    expect(screen.getByRole("button", { name: "Under 1Y" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByText("View figures"));
    const table = screen.getByRole("region", { name: "Positions held under a year" });
    expect(within(table).getAllByRole("row")).toHaveLength(2);
    expect(within(table).getByRole("columnheader", { name: "Period return" })).toBeInTheDocument();
  });

  it("opens on Under 1Y when no position was held a year in the window", () => {
    expect(defaultBand(demoPerformanceShortWindow.holdings)).toBe("period");
    expect(defaultBand(demoPerformance.holdings)).toBe("annual");
    render(<DecisionMap holdings={demoPerformanceShortWindow.holdings} linkQuery="" error={null} />);
    expect(screen.getByRole("button", { name: "Under 1Y" })).toHaveAttribute("aria-pressed", "true");
  });

  it("lists undefined IRRs as not plotted, with their reason", () => {
    const rows = demoPerformance.holdings.map((h, i) => (i === 0 ? { ...h, irr: { ...h.irr, value: null, status: "NO_ROOT" as const } } : h));
    render(<DecisionMap holdings={rows} linkQuery="" error={null} />);
    expect(screen.getByText("Not plotted: no IRR")).toBeInTheDocument();
    expect(screen.getByText(/No rate solves these cash flows/)).toBeInTheDocument();
  });
});

describe("cross-selection from the calendar-year bars", () => {
  function BarStandIn({ year }: { year: string }) {
    const { select } = usePerformanceSelection();
    return (
      <button type="button" onClick={() => select({ year })}>
        Select {year}
      </button>
    );
  }

  it("expands and focuses the year row the bar selects, without collapsing an open year", () => {
    const rows = demoPerformance.periodTable;
    render(
      <PerformanceSelectionProvider rows={rows}>
        <BarStandIn year="2023" />
        <PeriodTable rows={rows} error={null} />
      </PerformanceSelectionProvider>
    );
    act(() => fireEvent.click(screen.getByRole("button", { name: "Select 2023" })));
    const toggle = screen.getByRole("button", { name: /^2023\s*,\s*months shown$/ });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(document.activeElement).toBe(toggle.closest("th"));
    act(() => fireEvent.click(screen.getByRole("button", { name: "Select 2023" })));
    expect(screen.getByRole("button", { name: /^2023\s*,\s*months shown$/ })).toBeInTheDocument();
  });

  it("restores expansion from the URL", () => {
    window.history.replaceState(null, "", "/performance?years=2021");
    render(
      <PerformanceSelectionProvider rows={demoPerformance.periodTable}>
        <PeriodTable rows={demoPerformance.periodTable} error={null} />
      </PerformanceSelectionProvider>
    );
    expect(screen.getByRole("button", { name: /^2021\s*,\s*months shown$/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^2022\s*,\s*show months$/ })).toBeInTheDocument();
  });
});
