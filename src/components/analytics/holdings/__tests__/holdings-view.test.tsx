// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { demoClosedHoldingDetail, demoFilters, demoHoldingDetail, demoHoldingDetailFor, demoHoldingsFor, demoTrust } from "@/lib/analytics/fixtures/demo";
import type { HoldingsData } from "@/lib/analytics/types";
import { HoldingsView } from "@/components/analytics/holdings/HoldingsView";
import { HoldingDetailView } from "@/components/analytics/holdings/HoldingDetailView";
import { formatGbp, formatReturn } from "@/lib/ui/format";
import { holdingsWithGaps, unpricedDetail, unpricedRow, undefinedIrrRow } from "./state-fixtures";

const nav = vi.hoisted(() => ({ params: new URLSearchParams(), push: vi.fn(), replace: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push, replace: nav.replace, refresh: vi.fn() }),
  usePathname: () => "/holdings",
  useSearchParams: () => nav.params
}));

beforeEach(() => {
  nav.params = new URLSearchParams();
  nav.push.mockReset();
  nav.replace.mockReset();
});
afterEach(() => cleanup());

const names = Object.fromEntries(demoFilters.accounts.map((a) => [a.id, a.name]));
const view = (data: HoldingsData, linkQuery = "period=1Y") => render(<HoldingsView data={data} trust={demoTrust} linkQuery={linkQuery} />);
const table = () => within(screen.getByRole("region", { name: "Positions table" })).getByRole("table");
const bodyRows = () => within(table()).getAllByRole("row").slice(1);

describe("Holdings page", () => {
  it("shows the whole-scope summary and the open register sorted by value, with tab counts", () => {
    const data = demoHoldingsFor("OPEN");
    view(data);
    const summary = screen.getByRole("region", { name: "Register summary" });
    expect(within(summary).getByText(formatGbp(data.summary.totalValue))).toBeInTheDocument();
    expect(within(summary).getByText(formatGbp(data.summary.securitiesValue))).toBeInTheDocument();
    expect(within(summary).getByText(`${data.summary.openCount} open positions`)).toBeInTheDocument();
    expect(within(summary).getByText(formatReturn(data.summary.irr))).toBeInTheDocument();
    const tabs = screen.getByRole("group", { name: "Position status at the period end" });
    expect(within(tabs).getByRole("button", { name: `Open ${data.summary.openCount}` })).toHaveAttribute("aria-pressed", "true");
    expect(within(tabs).getByRole("button", { name: `Closed ${data.summary.closedCount}` })).toBeInTheDocument();
    expect(within(tabs).getByRole("button", { name: `All ${data.summary.openCount + data.summary.closedCount}` })).toBeInTheDocument();
    expect(bodyRows()).toHaveLength(data.rows.length);
    expect(within(bodyRows()[0]).getByRole("rowheader")).toHaveTextContent(data.rows[0].name);
    expect(screen.getByRole("columnheader", { name: /Value/ })).toHaveAttribute("aria-sort", "descending");
  });

  it("links each row to its detail, keeping the global parameters and naming the row's account", () => {
    view(demoHoldingsFor("OPEN"));
    const nvda = screen.getByRole("link", { name: "NVIDIA, Trading 212 ISA" });
    expect(nvda).toHaveAttribute("href", "/holdings/demo-ins-nvda?period=1Y&account=demo-acc-t212-isa");
    // The same instrument in two accounts gives two distinguishable links.
    expect(screen.getByRole("link", { name: "Vanguard S&P 500, IBKR GIA" })).toHaveAttribute("href", expect.stringContaining("account=demo-acc-ibkr-gia"));
  });

  it("on phones, budgets the identity, account and IRR columns first so the first return needs no swipe", () => {
    view(demoHoldingsFor("OPEN"));
    // The phone widths (128 / 106 / 100 px) live in globals.css under .phone-register; the
    // order they rely on is identity, account, then holding IRR, with account still sortable.
    expect(table()).toHaveClass("phone-register", "pin-first");
    const headers = within(table()).getAllByRole("columnheader").map((th) => (th.textContent ?? "").replace(/[↑↓]/g, ""));
    expect(headers.slice(0, 3)).toEqual(["Holding", "Account", "Holding IRR"]);
    expect(within(table()).getAllByRole("columnheader")[1]).toHaveAttribute("aria-sort");
    // Long names may wrap to three lines on a phone (two on desktop).
    expect(screen.getByRole("link", { name: "NVIDIA, Trading 212 ISA" })).toHaveClass("max-sm:line-clamp-3", "line-clamp-2");
  });

  it("clamps a long holding name to two lines on desktop and keeps the full name for pointer and assistive technology", () => {
    const data = demoHoldingsFor("OPEN");
    const long = "Example Global Investors (IE) Public Limited Company - Example MSCI World Information Technology Screened UCITS ETF";
    view({ ...data, rows: data.rows.map((r, i) => (i === 0 ? { ...r, name: long } : r)) });
    const link = screen.getByRole("link", { name: `${long}, ${data.rows[0].accountName}` });
    expect(link).toHaveAttribute("title", long);
    expect(link).toHaveTextContent(long);
    expect(link.className).toMatch(/\bline-clamp-2\b/);
    expect(link.className).toMatch(/max-w-\[280px\]/);
  });

  it("presents closed rows with zero quantity, value and weight and dashes for averages and percentages", () => {
    nav.params = new URLSearchParams("status=closed&cols=valuation");
    const closed = demoHoldingsFor("CLOSED");
    view(closed);
    const tesla = bodyRows().find((r) => r.textContent?.includes("Tesla"))!;
    const cells = within(tesla).getAllByRole("cell").map((c) => c.textContent);
    // Account, Quantity, Last price, Quote date, Value, Weight, Average cost, Holding IRR
    expect(cells[1]).toBe("0");
    expect(cells[2]).toContain("Last trade");
    expect(cells[4]).toBe("£0");
    expect(cells[5]).toBe("0.0%");
    expect(cells[6]).toBe("—");
    expect(cells[7]).toContain("annualised");
    expect(within(tesla).getByRole("rowheader")).toHaveTextContent("TSLA · Stock · Closed");
  });

  it("shows an unpriced position's value and weight as unknown, and an undefined IRR with its reason", () => {
    view(holdingsWithGaps);
    const unpriced = bodyRows().find((r) => r.textContent?.includes(unpricedRow.name))!;
    const cells = within(unpriced).getAllByRole("cell");
    expect(cells[2]).toHaveTextContent("—No price");
    expect(cells[3]).toHaveTextContent("—");
    expect(cells[4]).toHaveTextContent("—");
    // Unknowns sort last under the default value sort.
    expect(bodyRows().at(-1)).toBe(unpriced);
    const short = bodyRows().find((r) => r.textContent?.includes(undefinedIrrRow.name))!;
    expect(within(short).getAllByRole("cell")[1]).toHaveTextContent("—Too short");
    expect(within(short).getByText("Not enough history in this window to establish a rate.")).toBeInTheDocument();
  });

  it("marks estimated prices", () => {
    view(demoHoldingsFor("OPEN"));
    const wgef = bodyRows().find((r) => r.textContent?.includes("Workplace Global Equity Fund"))!;
    expect(within(wgef).getByText("Estimated")).toBeInTheDocument();
    expect(within(wgef).getByText(/^≈£/)).toBeInTheDocument();
  });

  it("filters by name or symbol, reports the count, and offers to clear a search with no match", () => {
    const replace = vi.spyOn(window.history, "replaceState");
    view(demoHoldingsFor("OPEN"));
    const search = screen.getByRole("searchbox", { name: "Find a holding by name or symbol" });
    fireEvent.change(search, { target: { value: "vanguard" } });
    expect(bodyRows()).toHaveLength(4);
    expect(screen.getByRole("status", { name: "" })).toHaveTextContent("Showing 4 of 22 positions");
    // Review 2, finding 7: the search stays out of the URL (it used to be written as ?q=).
    expect(replace.mock.calls.some((call) => String(call[2] ?? "").includes("vanguard"))).toBe(false);
    expect(window.sessionStorage.getItem("portfolytics:holdings-search")).toBe("vanguard");
    fireEvent.change(search, { target: { value: "no such thing" } });
    expect(screen.queryByRole("region", { name: "Positions table" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(bodyRows()).toHaveLength(22);
    replace.mockRestore();
  });

  // Review 2, finding 7: the search box wrote what the user typed into the query string, which the
  // next navigation (a status tab, a reload) carried to the server.
  it("keeps the search out of every URL: typing, a status tab, and the way back from a holding", () => {
    window.sessionStorage.clear();
    const replace = vi.spyOn(window.history, "replaceState");
    const data = demoHoldingsFor("OPEN");
    const { unmount } = view(data);
    fireEvent.change(screen.getByRole("searchbox", { name: "Find a holding by name or symbol" }), { target: { value: "vanguard" } });
    fireEvent.click(within(screen.getByRole("group", { name: "Position status at the period end" })).getByRole("button", { name: `Closed ${data.summary.closedCount}` }));
    const urls = [...replace.mock.calls.map((call) => String(call[2] ?? "")), ...nav.push.mock.calls.map((call) => String(call[0])), ...nav.replace.mock.calls.map((call) => String(call[0]))];
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) expect(url).not.toContain("vanguard");
    expect(window.sessionStorage.getItem("portfolytics:holdings-register") ?? "").not.toContain("vanguard");
    unmount();
    // Coming back (a new mount in the same tab) restores the search from session storage.
    view(demoHoldingsFor("OPEN"));
    expect(screen.getByRole("searchbox", { name: "Find a holding by name or symbol" })).toHaveValue("vanguard");
    expect(bodyRows()).toHaveLength(4);
    replace.mockRestore();
    window.sessionStorage.clear();
  });

  it("removes a search parameter an older link carries from the address bar", () => {
    const replace = vi.spyOn(window.history, "replaceState");
    nav.params = new URLSearchParams("q=nvidia&period=1Y");
    view(demoHoldingsFor("OPEN"));
    expect(replace).toHaveBeenCalledWith(null, "", "/holdings?period=1Y");
    expect(screen.getByRole("searchbox", { name: "Find a holding by name or symbol" })).toHaveValue("");
    replace.mockRestore();
  });

  it("sorts on a header click into the URL and renders the sort from the URL", () => {
    const replace = vi.spyOn(window.history, "replaceState");
    const { unmount } = view(demoHoldingsFor("OPEN"));
    fireEvent.click(within(screen.getByRole("columnheader", { name: /Holding IRR/ })).getByRole("button"));
    expect(replace).toHaveBeenLastCalledWith(null, "", "/holdings?sort=irr&dir=desc");
    unmount();
    nav.params = new URLSearchParams("sort=irr&dir=asc");
    view(demoHoldingsFor("OPEN"));
    expect(screen.getByRole("columnheader", { name: /Holding IRR/ })).toHaveAttribute("aria-sort", "ascending");
    const firstIrr = within(bodyRows()[0]).getAllByRole("cell")[1].textContent;
    expect(firstIrr).toMatch(/^−/);
    replace.mockRestore();
  });

  it("switches column sets and groups from the URL", () => {
    nav.params = new URLSearchParams("cols=valuation&group=account");
    view(demoHoldingsFor("OPEN"));
    const headers = within(table())
      .getAllByRole("columnheader")
      .filter((h) => h.getAttribute("scope") === "col")
      .map((h) => h.textContent?.replace(/[↑↓]/g, "").trim());
    expect(headers).toEqual(["Holding", "Account", "Quantity", "Last price", "Quote date", "Value", "Weight", "Average cost", "Holding IRR"]);
    expect(screen.getByRole("columnheader", { name: /Last price/ }).querySelector("button")).toHaveAttribute("title", expect.stringContaining("GBP equivalent"));
    const groupHeaders = within(table())
      .getAllByRole("columnheader")
      .filter((h) => h.getAttribute("scope") === "colgroup")
      .map((h) => h.textContent);
    const count = (name: string) => demoHoldingsFor("OPEN").rows.filter((r) => r.accountName === name).length;
    const expected = ["IBKR GIA", "Schwab equity comp", "Trading 212 ISA", "Workplace pension"].map((n) => `${n} · ${count(n)} position${count(n) === 1 ? "" : "s"}`);
    expect(groupHeaders).toEqual(expected);
  });

  it("navigates for a status tab, keeping the other local state", () => {
    nav.params = new URLSearchParams("period=1Y&sort=name&dir=asc");
    view(demoHoldingsFor("OPEN"));
    fireEvent.click(screen.getByRole("button", { name: /^Closed/ }));
    expect(nav.replace).toHaveBeenCalledWith("/holdings?period=1Y&status=closed&sort=name&dir=asc", { scroll: false });
  });

  it("isolates a failed table and keeps the summary", () => {
    view({ ...demoHoldingsFor("OPEN"), errors: [{ section: "rows", message: "Positions could not be read.", lastSuccessfulAt: null }] });
    expect(screen.getByText("Couldn’t load positions")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Register summary" })).toBeInTheDocument();
  });

  it("states an empty tab", () => {
    view({ ...demoHoldingsFor("CLOSED"), rows: [] });
    expect(screen.getByText("No positions were closed by the end of this period.")).toBeInTheDocument();
  });

  it("distinguishes cash without an exchange rate from a zero balance", () => {
    const data = demoHoldingsFor("OPEN");
    view({ ...data, summary: { ...data.summary, cash: data.summary.cash.map((c) => (c.currency === "USD" ? { ...c, value: null, fxMissing: true } : c)) } });
    expect(screen.getByText(/Incomplete: 2 balances without an exchange rate/)).toBeInTheDocument();
  });
});

describe("Holding detail", () => {
  const detailView = (detail = demoHoldingDetail) => render(<HoldingDetailView detail={detail} trust={demoTrust} accountNames={names} />);

  it("leads with the holding IRR, status and contribution, then the snapshot", () => {
    detailView();
    const s = demoHoldingDetail.summary;
    expect(screen.getByText(formatReturn(s.irr))).toBeInTheDocument();
    expect(screen.getByText("Open")).toBeInTheDocument();
    expect(screen.getByText(formatGbp(s.periodContribution, { signed: true }))).toBeInTheDocument();
    const snapshot = screen.getByRole("region", { name: "Position snapshot" });
    expect(within(snapshot).getByText(formatGbp(s.value))).toBeInTheDocument();
    expect(within(snapshot).getByText("591.249922 shares")).toBeInTheDocument();
    expect(within(snapshot).getByText("US$150.00")).toBeInTheDocument();
    expect(within(snapshot).getByText("As at 19 Nov 2026")).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["Price and trades", "Position size", "Cost and value", "Transactions"]);
    // The visible subtitle is short; the full conversion is in the accessible description.
    expect(screen.getByText("USD per share · split-adjusted.")).toBeInTheDocument();
    expect(screen.getByText(/Earlier prices are divided by later splits to match today.s shares \(10-for-1 split on 10 Jun 2024\)/)).toHaveClass("sr-only");
    expect(screen.getByText(/Includes the 10-for-1 split on 10 Jun 2024/)).toBeInTheDocument();
  });

  it("lists every IRR cash flow in the inspector", () => {
    detailView();
    fireEvent.click(screen.getByRole("button", { name: "Cash flows behind the holding IRR" }));
    const list = screen.getByRole("list", { name: "Cash flows behind the holding IRR" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(demoHoldingDetail.irrFlows.length);
    expect(within(list).getAllByRole("listitem").at(-1)).toHaveTextContent(`20 Nov 2026 · Closing value${formatGbp(demoHoldingDetail.summary.value, { signed: true, decimals: 2 })}`);
  });

  it("shows transactions newest first with signed quantities and an expandable full-precision detail", () => {
    detailView();
    const tx = screen.getByRole("region", { name: "Transactions for this holding" });
    const rows = within(tx).getAllByRole("row").slice(1);
    expect(rows[0]).toHaveTextContent("20 Sept 2026");
    const sell = rows.find((r) => r.textContent?.includes("Sell"))!;
    expect(sell).toHaveTextContent("−65.694435");
    expect(sell).toHaveTextContent("US$124.38");
    expect(sell).toHaveTextContent("+£6,436.22");
    expect(rows.find((r) => r.textContent?.includes("Split"))).toHaveTextContent("£0.00");
    const replace = vi.spyOn(window.history, "replaceState");
    fireEvent.click(within(sell).getByRole("button"));
    expect(replace).toHaveBeenCalledWith(null, "", "/holdings?tx=demo-tx-00883");
    replace.mockRestore();
  });

  it("on phones, leads the transactions with date, activity and net cash; from 641px keeps the design order", () => {
    detailView(demoHoldingDetail);
    const tx = screen.getByRole("region", { name: "Transactions for this holding" });
    const headers = within(tx).getAllByRole("columnheader");
    const has = (th: HTMLElement, cls: string) => th.className.split(/\s+/).includes(cls);
    // Phones hide "max-sm:hidden" cells; wider screens hide "sm:hidden" cells (display:none, so order matches what is seen).
    expect(headers.filter((th) => !has(th, "max-sm:hidden")).map((th) => th.textContent)).toEqual(["Date", "Activity", "Net cash (GBP)", "Quantity", "Trade price"]);
    expect(headers.filter((th) => !has(th, "sm:hidden")).map((th) => th.textContent)).toEqual(["Date", "Activity", "Quantity", "Trade price", "Net cash (GBP)"]);
    const row = within(tx).getAllByRole("row")[1];
    const cells = within(row).getAllByRole("cell");
    expect(cells.map((td) => has(td, "sm:hidden"))).toEqual(headers.slice(1).map((th) => has(th, "sm:hidden")));
    expect(cells.map((td) => has(td, "max-sm:hidden"))).toEqual(headers.slice(1).map((th) => has(th, "max-sm:hidden")));
  });

  it("shows a dash for quantity and trade price on events that do not change the position, keeping the raw values labelled in the detail", () => {
    const template = demoHoldingDetail.transactions[0];
    const dividend = { ...template, id: "syn-div-1", date: "2026-11-01", type: "DIVIDEND" as const, quantity: "40", price: "0.25", amount: "10", currency: "USD", fees: "0", amountBase: "7.90", feesBase: "0.00", externalId: "syn-ext-div" };
    const interest = { ...template, id: "syn-int-1", date: "2026-10-31", type: "INTEREST" as const, quantity: "3", price: "1.5", amount: "4.5", currency: "GBP", fees: "0", amountBase: "4.50", feesBase: "0.00", externalId: null };
    nav.params = new URLSearchParams("tx=syn-div-1");
    detailView({ ...demoHoldingDetail, transactions: [dividend, interest, ...demoHoldingDetail.transactions] });
    const tx = screen.getByRole("region", { name: "Transactions for this holding" });
    const rows = within(tx).getAllByRole("row").slice(1);
    const dividendRow = rows.find((r) => within(r).queryAllByText("Dividend").length > 0)!;
    // In the DOM: Activity and Net cash for phones, then Activity, Quantity, Trade price, Net cash.
    const cells = within(dividendRow).getAllByRole("cell");
    expect(cells[1]).toHaveTextContent("+£7.90");
    expect(cells[3]).toHaveTextContent(/^—$/);
    expect(cells[4]).toHaveTextContent(/^—$/);
    expect(cells[5]).toHaveTextContent("+£7.90");
    const interestRow = rows.find((r) => within(r).queryAllByText("Interest").length > 0)!;
    expect(within(interestRow).getAllByRole("cell")[3]).toHaveTextContent(/^—$/);
    expect(within(interestRow).getAllByRole("cell")[4]).toHaveTextContent(/^—$/);
    // A buy still shows its signed quantity and execution price.
    expect(rows.find((r) => r.textContent?.includes("Sell"))).toHaveTextContent("US$124.38");
    // The expanded dividend names what the raw fields are.
    expect(screen.getByText("Shares entitled")).toBeInTheDocument();
    expect(screen.getByText("Dividend per share")).toBeInTheDocument();
    expect(screen.getByText("US$0.25")).toBeInTheDocument();
    expect(screen.queryByText("Execution price")).not.toBeInTheDocument();
  });

  it("renders the expanded event from the URL with its ID, source reference and links to it and the register", () => {
    nav.params = new URLSearchParams("tx=demo-tx-00883");
    detailView();
    expect(screen.getByText("demo-tx-00883")).toBeInTheDocument();
    expect(screen.getByText("ext-883")).toBeInTheDocument();
    expect(screen.getByText("US$124.384")).toBeInTheDocument();
    expect(screen.getByText(/US\$12\.26 \(£9\.67\), included in the amount/)).toBeInTheDocument();
    // Scoped to this holding (and its one account, the only one that held it).
    const accounts = demoHoldingDetail.accounts;
    // By the instrument token (demo ids are their own tokens), never the catalogue id.
    const expected = accounts.length === 1 ? `/transactions?instrument=demo-ins-nvda&accountId=${accounts[0].id}` : "/transactions?instrument=demo-ins-nvda";
    // The event link finds this exact row, however old; the plain filtered register stays one click away.
    expect(screen.getByRole("link", { name: "Open this event in Transactions ↗" })).toHaveAttribute("href", `${expected}&event=demo-tx-00883`);
    expect(screen.getByRole("link", { name: "All transactions for this holding ↗" })).toHaveAttribute("href", expected);
  });

  it("shows a closed position's exit, proceeds and closed IRR, with zero value and book cost", () => {
    detailView(demoClosedHoldingDetail);
    const s = demoClosedHoldingDetail.summary;
    expect(screen.getByText("Closed")).toBeInTheDocument();
    expect(screen.getByText("Exited")).toBeInTheDocument();
    expect(screen.getByText(formatGbp(s.proceeds))).toBeInTheDocument();
    expect(screen.getByText(new RegExp(formatReturn(s.irr, { approx: false })), { selector: "p" })).toHaveTextContent(/^≈/);
    const snapshot = screen.getByRole("region", { name: "Position snapshot" });
    expect(within(snapshot).getByText("Closed 20 May 2022")).toBeInTheDocument();
    expect(within(snapshot).getByText("Exit price")).toBeInTheDocument();
    expect(within(snapshot).getByText("Interpolated between trades · 20 May 2022")).toBeInTheDocument();
    expect(screen.getByText(/Last price 27 Jun 2022; no quotes after that date/)).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Valuation issues for this holding" })).getByText("No market listing found")).toBeInTheDocument();
  });

  it("shows a position with no usable price as unknown and an undefined IRR with its reason", () => {
    detailView(unpricedDetail);
    const snapshot = screen.getByRole("region", { name: "Position snapshot" });
    expect(within(snapshot).getByText("No usable price")).toBeInTheDocument();
    expect(within(snapshot).getByText("Unknown without a price")).toBeInTheDocument();
    expect(screen.getByText("No rate solves these cash flows.")).toBeInTheDocument();
  });

  it("adds the account column when the instrument spans several accounts", () => {
    detailView(demoHoldingDetailFor("demo-ins-vuag")!);
    const tx = screen.getByRole("region", { name: "Transactions for this holding" });
    expect(within(tx).getByRole("columnheader", { name: "Account" })).toBeInTheDocument();
    expect(screen.getByText(/^2 accounts · newest first/)).toBeInTheDocument();
  });

  it("isolates failed sections", () => {
    detailView({ ...demoHoldingDetail, errors: [{ section: "positionSeries", message: "Positions failed.", lastSuccessfulAt: null }] });
    expect(screen.getByText("Couldn’t load position size")).toBeInTheDocument();
    expect(screen.getByText("Couldn’t load cost and value")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Price and trades" })).toBeInTheDocument();
  });

  it("states an empty window and keeps the closing position", () => {
    detailView({ ...demoHoldingDetail, transactions: [], trades: [], priceSeries: [] });
    expect(screen.getByText(/No transactions for this holding in the selected period. The 591.249922 shares held/)).toBeInTheDocument();
    expect(screen.getByText(/No quotes for this instrument in the selected period/)).toBeInTheDocument();
  });
});
