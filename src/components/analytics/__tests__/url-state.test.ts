import { describe, expect, it } from "vitest";
import {
  activeAnalyticsRoute,
  analyticsLink,
  benchmarkHref,
  customPeriodHref,
  isAnalyticsPath,
  isLedgerPath,
  periodHref,
  pickGlobalParams,
  readQuery,
  scopeForSelection,
  scopeHref,
  withGlobalQuery,
  withLocalParam
} from "@/components/analytics/shell/url-state";
import { periodLabel, validateCustomRange } from "@/components/analytics/shell/period";
import { accountOptionLabels, scopeButtonLabel } from "@/components/analytics/shell/scope";
import { demoFilters, demoQuery } from "@/lib/analytics/fixtures/demo";

const p = (query: string) => new URLSearchParams(query);

describe("analytics URL state", () => {
  it("round-trips the global query through the URL", () => {
    const url = p("accounts=b,a&period=CUSTOM&from=2024-04-01&to=2025-03-31&benchmark=sp500&growth=gain");
    const query = readQuery(url);
    expect(query).toEqual({ accounts: { accountIds: ["a", "b"] }, period: "CUSTOM", from: "2024-04-01", to: "2025-03-31", benchmark: "SP500" });
    expect(withGlobalQuery(url, query).toString()).toBe("growth=gain&accounts=a%2Cb&period=CUSTOM&from=2024-04-01&to=2025-03-31&benchmark=SP500");
    expect(readQuery(withGlobalQuery(url, query))).toEqual(query);
  });

  it("omits defaults and keeps page-local parameters", () => {
    expect(withGlobalQuery(p("sort=value&period=1Y"), { period: "ALL" }).toString()).toBe("sort=value");
    expect(withGlobalQuery(p(""), { accounts: "all" }).toString()).toBe("");
  });

  it("clears stale custom dates on a preset and keeps scope and benchmark", () => {
    const url = p("accounts=a&period=CUSTOM&from=2024-04-01&to=2025-03-31&benchmark=SP500&growth=return");
    expect(periodHref("/", url, "1Y")).toBe("/?growth=return&accounts=a&period=1Y&benchmark=SP500");
    expect(periodHref("/", url, "ALL")).toBe("/?growth=return&accounts=a&benchmark=SP500");
  });

  it("applies custom dates and preserves them across a scope change", () => {
    const url = p("period=3Y");
    const custom = customPeriodHref("/holdings", url, "2024-01-01", "2024-12-31");
    expect(custom).toBe("/holdings?period=CUSTOM&from=2024-01-01&to=2024-12-31");
    const after = scopeHref("/holdings", p(custom.split("?")[1]), { accountIds: ["z", "y"] });
    expect(after).toBe("/holdings?accounts=y%2Cz&period=CUSTOM&from=2024-01-01&to=2024-12-31");
  });

  it("maps a full selection to all accounts and never applies an empty one as all", () => {
    expect(scopeForSelection(["b", "a"], ["a", "b"])).toBe("all");
    expect(scopeForSelection(["a"], ["a", "b"])).toEqual({ accountIds: ["a"] });
    expect(scopeForSelection([], ["a", "b"])).toEqual({ accountIds: [] });
  });

  it("an explicit invalid account selection stays explicit (never widens)", () => {
    expect(readQuery(p("accounts=bad id!"))).toEqual({ accounts: { accountIds: [] } });
  });

  it("omits the user's default benchmark", () => {
    expect(benchmarkHref("/", p("period=1Y"), "FTSE_ALL_WORLD", "FTSE_ALL_WORLD")).toBe("/?period=1Y");
    expect(benchmarkHref("/", p("period=1Y"), "SP500", "FTSE_ALL_WORLD")).toBe("/?period=1Y&benchmark=SP500");
  });

  it("carries only global parameters between analytics pages", () => {
    const url = p("accounts=a&growth=gain&period=6M&sort=irr");
    expect(pickGlobalParams(url).toString()).toBe("accounts=a&period=6M");
    expect(analyticsLink("/performance", url)).toBe("/performance?accounts=a&period=6M");
    expect(analyticsLink("/", null)).toBe("/");
  });

  it("sets and clears page-local parameters", () => {
    expect(withLocalParam(p("period=1Y&growth=gain"), "growth", "return").toString()).toBe("period=1Y&growth=return");
    expect(withLocalParam(p("period=1Y&growth=gain"), "growth", null).toString()).toBe("period=1Y");
  });

  it("knows which routes are analytics and which are Ledger", () => {
    expect(isAnalyticsPath("/")).toBe(true);
    expect(isAnalyticsPath("/holdings/abc")).toBe(true);
    expect(isAnalyticsPath("/imports")).toBe(false);
    expect(activeAnalyticsRoute("/holdings/abc")).toBe("/holdings");
    expect(isLedgerPath("/settings")).toBe(true);
    expect(isLedgerPath("/performance")).toBe(false);
  });
});

describe("period and scope labels", () => {
  it("validates custom ranges", () => {
    expect(validateCustomRange("", "2024-01-01", null)).toMatch(/both/);
    expect(validateCustomRange("2024-02-30", "2024-03-01", null)).toMatch(/real calendar dates/);
    expect(validateCustomRange("2024-03-02", "2024-03-01", null)).toMatch(/on or before/);
    expect(validateCustomRange("2024-01-01", "2026-11-21", "2026-11-20")).toMatch(/can’t be after 20 Nov 2026/);
    expect(validateCustomRange("2019-01-01", "2019-12-31", "2026-11-20")).toBeNull(); // before inception: dated empty view
    expect(validateCustomRange("2024-01-01", "2026-11-20", "2026-11-20")).toBeNull();
  });

  it("labels periods", () => {
    expect(periodLabel({ key: "ALL", clampedToInception: false })).toBe("Since inception");
    expect(periodLabel({ key: "1Y", clampedToInception: false })).toBe("1 year");
    expect(periodLabel({ key: "5Y", clampedToInception: true })).toBe("5 years · from first activity");
    expect(periodLabel({ key: "CUSTOM", clampedToInception: false })).toBe("Custom dates");
  });

  it("labels the scope button", () => {
    expect(scopeButtonLabel(demoQuery, demoFilters.accounts)).toBe("All accounts");
    expect(scopeButtonLabel({ ...demoQuery, scope: { kind: "accounts", value: null, empty: false }, accountIds: ["demo-acc-ibkr-gia"] }, demoFilters.accounts)).toBe("IBKR GIA");
    expect(scopeButtonLabel({ ...demoQuery, scope: { kind: "accounts", value: null, empty: false }, accountIds: ["a", "b", "c"] }, demoFilters.accounts)).toBe("3 accounts");
    expect(scopeButtonLabel({ ...demoQuery, scope: { kind: "accounts", value: null, empty: true }, accountIds: [] }, demoFilters.accounts)).toBe("No matching accounts");
    expect(scopeButtonLabel({ ...demoQuery, scope: { kind: "wrapper", value: "ISA", empty: false }, scopeLabel: "ISA accounts" }, demoFilters.accounts)).toBe("ISA accounts");
  });

  it("adds the wrapper only where account names collide", () => {
    const labels = accountOptionLabels([
      { ...demoFilters.accounts[0], id: "x", name: "Main", wrapper: "ISA" },
      { ...demoFilters.accounts[0], id: "y", name: "Main", wrapper: "GIA" },
      { ...demoFilters.accounts[0], id: "z", name: "Other" }
    ]);
    expect([...labels.values()]).toEqual(["Main · ISA", "Main · GIA", "Other"]);
  });
});
