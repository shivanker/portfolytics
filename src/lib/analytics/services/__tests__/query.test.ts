import { describe, expect, it } from "vitest";
import { parseAnalyticsSearchParams } from "@/lib/analytics/search-params";
import { resolveQueryPeriod } from "@/lib/analytics/services/query";
import { resolveScope, type AccountInfo } from "@/lib/analytics/services/scope";
import { allocatePennies } from "@/lib/analytics/services/shared";
import { D } from "@/lib/decimal";

function account(id: string, wrapper: AccountInfo["wrapper"], slug: string, name = id): AccountInfo {
  return { id, name, wrapper, broker: { slug, name: slug === "trading212" ? "Trading 212" : "Interactive Brokers" }, currency: "GBP", archived: false, createdAt: new Date(0), connection: null, firstActivity: "2021-01-04" };
}

const accounts = [account("acc-t212", "ISA", "trading212", "Trading 212 ISA"), account("acc-ibkr-isa", "ISA", "ibkr"), account("acc-ibkr-gia", "GIA", "ibkr")];

describe("query resolution", () => {
  it("resolves wrapper:ISA, broker:trading212, and id lists against the user's accounts", () => {
    const isa = resolveScope(accounts, parseAnalyticsSearchParams({ accounts: "wrapper:ISA" }).accounts);
    expect(isa).toEqual({ accountIds: ["acc-ibkr-isa", "acc-t212"], scope: { kind: "wrapper", value: "ISA", empty: false }, scopeLabel: "ISA accounts" });
    const broker = resolveScope(accounts, parseAnalyticsSearchParams({ accounts: "broker:trading212" }).accounts);
    expect(broker).toMatchObject({ accountIds: ["acc-t212"], scope: { kind: "broker", value: "trading212", empty: false }, scopeLabel: "Trading 212" });
    const ids = resolveScope(accounts, parseAnalyticsSearchParams({ accounts: "acc-ibkr-gia,acc-t212" }).accounts);
    expect(ids).toMatchObject({ accountIds: ["acc-ibkr-gia", "acc-t212"], scopeLabel: "2 accounts" });
    expect(resolveScope(accounts, undefined)).toMatchObject({ accountIds: ["acc-ibkr-gia", "acc-ibkr-isa", "acc-t212"], scopeLabel: "All accounts" });
  });

  it("drops a foreign account id and never widens an explicit selection", () => {
    expect(resolveScope(accounts, { accountIds: ["acc-t212", "someone-elses"] })).toMatchObject({ accountIds: ["acc-t212"], scopeLabel: "Trading 212 ISA" });
    expect(resolveScope(accounts, { accountIds: ["someone-elses"] })).toEqual({ accountIds: [], scope: { kind: "accounts", value: null, empty: true }, scopeLabel: "No matching accounts" });
    expect(resolveScope(accounts, parseAnalyticsSearchParams({ accounts: "bad id!" }).accounts).scope.empty).toBe(true);
    expect(resolveScope(accounts, { wrapper: "PENSION" }).scope.empty).toBe(true);
    expect(resolveScope(accounts, { broker: "schwab" })).toMatchObject({ accountIds: [], scope: { empty: true } });
  });

  it("falls back to the default period for invalid input and clamps a future custom end", () => {
    const today = "2026-11-20";
    expect(resolveQueryPeriod(parseAnalyticsSearchParams({ period: "10Y" }), today, "2020-08-17")).toMatchObject({ key: "ALL", start: "2020-08-17" });
    expect(resolveQueryPeriod({ period: "CUSTOM" }, today, "2020-08-17")).toMatchObject({ key: "ALL" });
    expect(resolveQueryPeriod({ period: "CUSTOM", from: "2026-01-01", to: "2027-01-01" }, today, "2020-08-17")).toMatchObject({ key: "CUSTOM", start: "2026-01-01", end: today });
    expect(resolveQueryPeriod({ period: "CUSTOM", from: "2027-01-01", to: "2027-02-01" }, today, "2020-08-17")).toMatchObject({ key: "ALL" });
    expect(resolveQueryPeriod({ period: "1Y" }, today, null)).toMatchObject({ start: "2025-11-21", clampedToInception: false });
  });
});


describe("allocatePennies", () => {
  it("rounds so the parts sum exactly to the rounded total, by largest remainder", () => {
    const parts = allocatePennies([D("0.333"), D("0.333"), D("0.334")]);
    expect(parts.map((p) => p.toFixed(2))).toEqual(["0.33", "0.33", "0.34"]);
    const thirds = allocatePennies([D("10.005"), D("10.005"), D("10.005")]);
    expect(thirds.reduce((s, p) => s.plus(p), D(0)).toFixed(2)).toBe(D("30.015").toDecimalPlaces(2).toFixed(2));
    const target = allocatePennies([D("1.004"), D("2.004")], D("3.02"));
    expect(target.map((p) => p.toFixed(2))).toEqual(["1.01", "2.01"]);
    expect(allocatePennies([D("-1.006"), D("2.004")]).reduce((s, p) => s.plus(p), D(0)).toFixed(2)).toBe("1.00");
  });
});
