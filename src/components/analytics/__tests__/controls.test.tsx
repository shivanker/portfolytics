// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountScopeControl } from "@/components/analytics/shell/AccountScopeControl";
import { PeriodControl } from "@/components/analytics/shell/PeriodControl";
import { BenchmarkPicker } from "@/components/analytics/shell/BenchmarkPicker";
import { LedgerMenu } from "@/components/nav/LedgerMenu";
import { demoFilters, demoQuery } from "@/lib/analytics/fixtures/demo";
import type { ResolvedQuery } from "@/lib/analytics/types";

const router = { push: vi.fn(), replace: vi.fn(), refresh: vi.fn() };
const nav = { pathname: "/", search: new URLSearchParams() };
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => nav.pathname,
  useSearchParams: () => nav.search
}));

beforeEach(() => {
  router.push.mockReset();
  router.replace.mockReset();
  nav.pathname = "/";
  nav.search = new URLSearchParams();
});
afterEach(() => cleanup());

const accounts = demoFilters.accounts;
const allIds = accounts.map((a) => a.id).sort();

function openScope() {
  fireEvent.click(screen.getByRole("button", { name: /Account scope/ }));
  return screen.getByRole("dialog", { name: "Account scope" });
}

describe("account scope control", () => {
  it("edits a draft and applies it in one navigation, keeping the period", () => {
    nav.search = new URLSearchParams("period=1Y&growth=gain");
    render(<AccountScopeControl accounts={accounts} query={demoQuery} />);
    expect(screen.getByRole("button", { name: /Account scope/ })).toHaveTextContent("All accounts");
    const dialog = openScope();
    const boxes = within(dialog).getAllByRole("checkbox");
    expect(boxes).toHaveLength(accounts.length);
    boxes.forEach((box) => expect(box).toBeChecked());
    fireEvent.click(within(dialog).getByLabelText(/Workplace pension/));
    fireEvent.click(within(dialog).getByLabelText(/Freetrade GIA/));
    expect(router.push).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply scope" }));
    const expected = allIds.filter((id) => id !== "demo-acc-pension" && id !== "demo-acc-freetrade-gia").join("%2C");
    expect(router.push).toHaveBeenCalledWith(`/?growth=gain&accounts=${expected}&period=1Y`, { scroll: false });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("disables Apply for an empty selection and explains why", () => {
    render(<AccountScopeControl accounts={accounts} query={demoQuery} />);
    const dialog = openScope();
    fireEvent.click(within(dialog).getByRole("button", { name: "Clear" }));
    expect(within(dialog).getByRole("button", { name: "Apply scope" })).toBeDisabled();
    expect(within(dialog).getByRole("status")).toHaveTextContent("Select at least one account");
    fireEvent.click(within(dialog).getByRole("button", { name: "Select all" }));
    expect(within(dialog).getByRole("button", { name: "Apply scope" })).toBeEnabled();
  });

  it("discards the draft on Escape and on an outside click, returning focus to the trigger", () => {
    render(<AccountScopeControl accounts={accounts} query={demoQuery} />);
    let dialog = openScope();
    fireEvent.click(within(dialog).getByRole("button", { name: "Clear" }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Account scope/ })).toHaveFocus();
    dialog = openScope();
    within(dialog).getAllByRole("checkbox").forEach((box) => expect(box).toBeChecked());
    fireEvent.click(within(dialog).getAllByRole("checkbox")[0]);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    dialog = openScope();
    within(dialog).getAllByRole("checkbox").forEach((box) => expect(box).toBeChecked());
    expect(router.push).not.toHaveBeenCalled();
  });

  it("maps a full selection back to all accounts (no accounts parameter)", () => {
    nav.search = new URLSearchParams("accounts=demo-acc-ibkr-gia&period=3Y");
    const one: ResolvedQuery = { ...demoQuery, accountIds: ["demo-acc-ibkr-gia"], scope: { kind: "accounts", value: null, empty: false }, scopeLabel: "IBKR GIA" };
    render(<AccountScopeControl accounts={accounts} query={one} />);
    expect(screen.getByRole("button", { name: /Account scope/ })).toHaveTextContent("IBKR GIA");
    const dialog = openScope();
    fireEvent.click(within(dialog).getByRole("button", { name: "Select all" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply scope" }));
    expect(router.push).toHaveBeenCalledWith("/?period=3Y", { scroll: false });
  });

  it("starts an empty-scope link with nothing checked", () => {
    const empty: ResolvedQuery = { ...demoQuery, accountIds: [], scope: { kind: "accounts", value: null, empty: true } };
    render(<AccountScopeControl accounts={accounts} query={empty} />);
    expect(screen.getByRole("button", { name: /Account scope/ })).toHaveTextContent("No matching accounts");
    const dialog = openScope();
    within(dialog).getAllByRole("checkbox").forEach((box) => expect(box).not.toBeChecked());
    expect(within(dialog).getByRole("button", { name: "Apply scope" })).toBeDisabled();
  });

  it("gives a one-account owner a labelled, static scope", () => {
    render(<AccountScopeControl accounts={accounts.slice(0, 1)} query={{ ...demoQuery, accountIds: [accounts[0].id] }} />);
    expect(screen.queryByRole("button", { name: /Account scope/ })).not.toBeInTheDocument();
    expect(screen.getByLabelText(`Account scope: All accounts`)).toHaveTextContent(accounts[0].name);
  });
});

describe("period control", () => {
  const props = { period: demoQuery.period, inception: "2020-08-17", latest: "2026-11-20" };

  it("links each preset with the scope kept and stale custom dates cleared", () => {
    nav.search = new URLSearchParams("accounts=demo-acc-ibkr-gia&period=CUSTOM&from=2024-01-01&to=2024-06-30");
    render(<PeriodControl {...props} />);
    const group = screen.getByRole("group", { name: "Period" });
    expect(within(group).getByRole("link", { name: "1Y" })).toHaveAttribute("href", "/?accounts=demo-acc-ibkr-gia&period=1Y");
    expect(within(group).getByRole("link", { name: "All" })).toHaveAttribute("aria-current", "true");
    fireEvent.click(within(group).getByRole("link", { name: "3M" }));
    expect(router.push).toHaveBeenCalledWith("/?accounts=demo-acc-ibkr-gia&period=3M", { scroll: false });
  });

  it("rejects invalid custom dates and applies valid ones", () => {
    render(<PeriodControl {...props} />);
    fireEvent.click(screen.getByRole("button", { name: /^Custom/ }));
    const dialog = screen.getByRole("dialog", { name: "Custom dates" });
    const from = within(dialog).getByLabelText("From");
    const to = within(dialog).getByLabelText("To");
    fireEvent.change(from, { target: { value: "2025-06-01" } });
    fireEvent.change(to, { target: { value: "2025-01-01" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply dates" }));
    expect(within(dialog).getByRole("status")).toHaveTextContent("The start date must be on or before the end date.");
    expect(from).toHaveAttribute("aria-invalid", "true");
    fireEvent.change(to, { target: { value: "2026-12-01" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply dates" }));
    expect(within(dialog).getByRole("status")).toHaveTextContent("can’t be after 20 Nov 2026");
    expect(router.push).not.toHaveBeenCalled();
    fireEvent.change(to, { target: { value: "2025-12-31" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply dates" }));
    expect(router.push).toHaveBeenCalledWith("/?period=CUSTOM&from=2025-06-01&to=2025-12-31", { scroll: false });
  });

  it("shows an incomplete custom range from the URL for correction", () => {
    nav.search = new URLSearchParams("period=custom&from=2024-01-01");
    render(<PeriodControl {...props} />);
    expect(screen.getAllByRole("status").some((s) => /can’t be applied/.test(s.textContent ?? ""))).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /^Custom/ }));
    const dialog = screen.getByRole("dialog", { name: "Custom dates" });
    expect(within(dialog).getByLabelText("From")).toHaveValue("2024-01-01");
    expect(within(dialog).getByLabelText("To")).toHaveValue("");
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply dates" }));
    expect(within(dialog).getByRole("status")).toHaveTextContent("Enter both a start date and an end date.");
  });

  it("offers a native select on phones", () => {
    render(<PeriodControl {...props} />);
    fireEvent.click(screen.getByRole("button", { name: /Period: All time/ }));
    const dialog = screen.getByRole("dialog", { name: "Period" });
    const select = within(dialog).getByLabelText("Period");
    fireEvent.change(select, { target: { value: "CUSTOM" } });
    expect(within(dialog).getByLabelText("From")).toBeInTheDocument();
    fireEvent.change(select, { target: { value: "YTD" } });
    expect(router.push).toHaveBeenCalledWith("/?period=YTD", { scroll: false });
  });
});

describe("benchmark picker", () => {
  it("navigates with the chosen benchmark and omits the default", () => {
    nav.search = new URLSearchParams("period=1Y");
    render(<BenchmarkPicker benchmarks={demoFilters.benchmarks} selected="FTSE_ALL_WORLD" defaultCode="FTSE_ALL_WORLD" />);
    const select = screen.getByLabelText("Benchmark");
    expect(select).toHaveDisplayValue("FTSE All-World");
    expect(screen.getByText("GBP accumulating ETF proxy · VWRP.L")).toBeInTheDocument();
    fireEvent.change(select, { target: { value: "SP500" } });
    expect(router.push).toHaveBeenLastCalledWith("/?period=1Y&benchmark=SP500", { scroll: false });
    fireEvent.change(select, { target: { value: "FTSE_ALL_WORLD" } });
    expect(router.push).toHaveBeenLastCalledWith("/?period=1Y", { scroll: false });
  });
});

describe("Ledger menu", () => {
  it("opens from the keyboard, marks the current page, and closes on Escape", async () => {
    nav.pathname = "/reconciliation";
    render(<LedgerMenu identity={{ email: "owner@example.test", baseCurrency: "GBP" }} />);
    const trigger = screen.getByRole("button", { name: /Ledger/ });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await act(async () => {
      fireEvent.keyDown(trigger, { key: "ArrowDown" });
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    });
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    const links = screen.getAllByRole("link");
    expect(links.map((l) => l.getAttribute("href"))).toEqual(["/imports", "/transactions", "/reconciliation", "/instruments", "/settings"]);
    expect(links[0]).toHaveFocus();
    const current = screen.getByRole("link", { name: /Reconciliation \(current page\)/ });
    expect(current).toHaveAttribute("aria-current", "page");
    fireEvent.keyDown(links[0], { key: "ArrowDown" });
    expect(links[1]).toHaveFocus();
    fireEvent.keyDown(links[1], { key: "End" });
    expect(screen.getByRole("button", { name: "Sign out" })).toHaveFocus();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveFocus();
  });
});
