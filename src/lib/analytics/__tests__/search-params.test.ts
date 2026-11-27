import { describe, expect, it } from "vitest";
import { parseAnalyticsSearchParams, toAnalyticsSearchParams } from "@/lib/analytics/search-params";

describe("parseAnalyticsSearchParams", () => {
  it("defaults everything when nothing is given", () => {
    expect(parseAnalyticsSearchParams({})).toEqual({});
  });

  it("parses account scopes", () => {
    expect(parseAnalyticsSearchParams({ accounts: "all" }).accounts).toBe("all");
    expect(parseAnalyticsSearchParams({ accounts: "wrapper:isa" }).accounts).toEqual({ wrapper: "ISA" });
    expect(parseAnalyticsSearchParams({ accounts: "broker:trading212" }).accounts).toEqual({ broker: "trading212" });
    expect(parseAnalyticsSearchParams({ accounts: "b,a,b" }).accounts).toEqual({ accountIds: ["a", "b"] });
  });

  it("never widens an unusable explicit selection to all accounts", () => {
    expect(parseAnalyticsSearchParams({ accounts: "wrapper:SIPP" }).accounts).toEqual({ accountIds: [] });
    expect(parseAnalyticsSearchParams({ accounts: "broker:Bad Slug" }).accounts).toEqual({ accountIds: [] });
    expect(parseAnalyticsSearchParams({ accounts: "a,<script>" }).accounts).toEqual({ accountIds: [] });
    expect(parseAnalyticsSearchParams({ accounts: "," }).accounts).toEqual({ accountIds: [] });
  });

  it("accepts presets case-insensitively and falls back to the default when invalid", () => {
    expect(parseAnalyticsSearchParams({ period: "3y" }).period).toBe("3Y");
    expect(parseAnalyticsSearchParams({ period: "10Y" }).period).toBeUndefined();
    expect(parseAnalyticsSearchParams({ period: "YTD", from: "2026-01-01", to: "2026-02-01" })).toEqual({ period: "YTD" });
  });

  it("applies CUSTOM only with a valid ordered range", () => {
    expect(parseAnalyticsSearchParams({ period: "custom", from: "2024-04-01", to: "2025-03-31" })).toEqual({
      period: "CUSTOM",
      from: "2024-04-01",
      to: "2025-03-31"
    });
    expect(parseAnalyticsSearchParams({ period: "custom" })).toEqual({});
    expect(parseAnalyticsSearchParams({ period: "CUSTOM", from: "2025-03-31", to: "2024-04-01" })).toEqual({});
    expect(parseAnalyticsSearchParams({ period: "CUSTOM", from: "2025-02-30", to: "2025-03-31" })).toEqual({});
  });

  it("takes the first value of repeated parameters and validates the benchmark code", () => {
    expect(parseAnalyticsSearchParams({ period: ["1M", "ALL"], benchmark: "sp500" })).toEqual({ period: "1M", benchmark: "SP500" });
    expect(parseAnalyticsSearchParams({ benchmark: "../etc" }).benchmark).toBeUndefined();
  });
});

describe("toAnalyticsSearchParams", () => {
  it("omits defaults and round-trips", () => {
    expect(toAnalyticsSearchParams({ accounts: "all", period: "ALL" }).toString()).toBe("");
    const q = { accounts: { accountIds: ["b", "a"] }, period: "CUSTOM" as const, from: "2024-04-01", to: "2025-03-31", benchmark: "SP500" };
    const params = toAnalyticsSearchParams(q);
    expect(params.toString()).toBe("accounts=a%2Cb&period=CUSTOM&from=2024-04-01&to=2025-03-31&benchmark=SP500");
    expect(parseAnalyticsSearchParams(Object.fromEntries(params))).toEqual({ ...q, accounts: { accountIds: ["a", "b"] } });
    expect(toAnalyticsSearchParams({ accounts: { wrapper: "ISA" } }).toString()).toBe("accounts=wrapper%3AISA");
  });
});
