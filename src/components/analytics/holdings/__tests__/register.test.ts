import { describe, expect, it } from "vitest";
import { demoHoldingsFor } from "@/lib/analytics/fixtures/demo";
import type { HoldingRow } from "@/lib/analytics/types";
import {
  DEFAULT_STATE,
  effectiveSort,
  filterRows,
  groupRows,
  holdingDetailHref,
  holdingsReturnHref,
  identityLine,
  isUnpriced,
  nextSort,
  readRegisterState,
  shortReturnReason,
  sortHoldingRows,
  statusForService,
  tabCounts,
  tabForStatus,
  writeRegisterState,
  type RegisterState
} from "@/components/analytics/holdings/register";
import { rowBySymbol, undefinedIrrRow, unpricedRow } from "./state-fixtures";

const base = rowBySymbol("MSFT");

function row(over: Partial<HoldingRow> & { key: string }): HoldingRow {
  return { ...base, ...over };
}

const names = (rows: readonly HoldingRow[]) => rows.map((r) => r.key);

describe("sorting", () => {
  it("compares decimal-string money exactly, beyond float precision", () => {
    // As floats both values are 9007199254740993 → 9007199254740992; Decimal keeps them apart.
    const rows = [
      row({ key: "a", name: "A", value: "9007199254740992.00" }),
      row({ key: "b", name: "B", value: "9007199254740993.00" }),
      row({ key: "c", name: "C", value: "0.10" }),
      row({ key: "d", name: "D", value: "0.09" })
    ];
    expect(names(sortHoldingRows(rows, "value", "desc"))).toEqual(["b", "a", "c", "d"]);
    expect(names(sortHoldingRows(rows, "value", "asc"))).toEqual(["d", "c", "a", "b"]);
  });

  it("puts unknowns last in both directions", () => {
    const rows = [
      row({ key: "known-low", name: "A", periodTotalReturn: "-5.00" }),
      row({ key: "unknown", name: "B", periodTotalReturn: null }),
      row({ key: "known-high", name: "C", periodTotalReturn: "12.00" })
    ];
    expect(names(sortHoldingRows(rows, "periodReturn", "desc"))).toEqual(["known-high", "known-low", "unknown"]);
    expect(names(sortHoldingRows(rows, "periodReturn", "asc"))).toEqual(["known-low", "known-high", "unknown"]);
    const irrRows = [undefinedIrrRow, base, unpricedRow];
    expect(sortHoldingRows(irrRows, "irr", "asc").at(-1)!.irr.value).toBeNull();
    expect(sortHoldingRows(irrRows, "irr", "desc")[0]).toBe(base);
  });

  it("treats an unpriced row's carried zero as unknown, but a closed row's zero as a known zero", () => {
    const closed = rowBySymbol("TSLA", demoHoldingsFor("CLOSED"));
    expect(isUnpriced(unpricedRow)).toBe(true);
    expect(isUnpriced(closed)).toBe(false);
    const asc = sortHoldingRows([unpricedRow, closed, base], "value", "asc");
    expect(asc.map((r) => r.symbol)).toEqual(["TSLA", "MSFT", "UNLH"]);
    const desc = sortHoldingRows([unpricedRow, closed, base], "weight", "desc");
    expect(desc.map((r) => r.symbol)).toEqual(["MSFT", "TSLA", "UNLH"]);
  });

  it("breaks ties by name, then account, whatever the direction", () => {
    const rows = [
      row({ key: "z", name: "Same", accountName: "Zeta ISA", value: "10.00" }),
      row({ key: "a", name: "Same", accountName: "Alpha GIA", value: "10.00" }),
      row({ key: "b", name: "Before", accountName: "Zeta ISA", value: "10.00" })
    ];
    expect(names(sortHoldingRows(rows, "value", "desc"))).toEqual(["b", "a", "z"]);
    expect(names(sortHoldingRows(rows, "value", "asc"))).toEqual(["b", "a", "z"]);
  });

  it("sorts native prices across currencies on their base-currency equivalent", () => {
    const usd = row({ key: "usd", name: "Dollar", price: "150.0000", priceCurrency: "USD", priceBase: "114.503817" });
    const gbx = row({ key: "gbx", name: "Pence", price: "2900.0000", priceCurrency: "GBX", priceBase: "29" });
    const gbp = row({ key: "gbp", name: "Pound", price: "106.0000", priceCurrency: "GBP", priceBase: "106" });
    // Native numbers would order 2900p first; the GBP equivalents order the dollar quote first.
    expect(names(sortHoldingRows([gbx, gbp, usd], "price", "desc"))).toEqual(["usd", "gbp", "gbx"]);
  });

  it("flips the active column and starts text ascending, numbers descending", () => {
    expect(nextSort({ sort: "value", direction: "desc" }, "value")).toEqual({ sort: "value", direction: "asc" });
    expect(nextSort({ sort: "value", direction: "desc" }, "name")).toEqual({ sort: "name", direction: "asc" });
    expect(nextSort({ sort: "name", direction: "asc" }, "irr")).toEqual({ sort: "irr", direction: "desc" });
  });

  it("falls back to value when the column set hides the sorted column", () => {
    expect(effectiveSort({ sort: "unrealisedPct", direction: "asc", columns: "valuation" })).toEqual({ key: "value", direction: "desc" });
    expect(effectiveSort({ sort: "irr", direction: "asc", columns: "valuation" })).toEqual({ key: "irr", direction: "asc" });
    expect(effectiveSort({ sort: "price", direction: "asc", columns: "returns" })).toEqual({ key: "value", direction: "desc" });
  });
});

describe("filtering, grouping and counts", () => {
  const open = demoHoldingsFor("OPEN");

  it("searches name or symbol, ignoring case and accents", () => {
    expect(filterRows(open.rows, "vanguard").map((r) => r.symbol)).toEqual(["VUAG", "VWRP", "VUKG", "VUAG"]);
    expect(filterRows(open.rows, "nvda").map((r) => r.name)).toEqual(["NVIDIA"]);
    expect(filterRows([row({ key: "x", name: "Société Générale", symbol: null })], "societe")).toHaveLength(1);
    expect(filterRows(open.rows, "  ")).toHaveLength(open.rows.length);
    expect(filterRows(open.rows, "zzz")).toHaveLength(0);
  });

  it("groups by account in name order and by instrument type in fixed order, keeping row order", () => {
    const sorted = sortHoldingRows(open.rows, "value", "desc");
    const byAccount = groupRows(sorted, "account");
    expect(byAccount.map((g) => g.label)).toEqual(["IBKR GIA", "Schwab equity comp", "Trading 212 ISA", "Workplace pension"]);
    for (const g of byAccount) expect(g.rows).toEqual(sorted.filter((r) => r.accountName === g.label));
    const byType = groupRows(sorted, "type");
    expect(byType.map((g) => g.key)).toEqual(["STOCK", "FUND", "ETC"]);
    expect(byType.map((g) => g.label)).toEqual(["Single stocks", "Funds and ETFs", "Exchange-traded commodities"]);
    expect(byType.reduce((n, g) => n + g.rows.length, 0)).toBe(sorted.length);
    expect(groupRows(sorted, "none")).toEqual([{ key: "all", label: "Positions", rows: sorted }]);
  });

  it("counts tabs from the whole-scope summary, not the filtered rows", () => {
    const counts = tabCounts(open.summary);
    expect(counts).toEqual({ open: open.summary.openCount, closed: open.summary.closedCount, all: open.summary.openCount + open.summary.closedCount });
    expect(counts.open).toBe(demoHoldingsFor("OPEN").rows.length);
    expect(counts.closed).toBe(demoHoldingsFor("CLOSED").rows.length);
    expect(counts.all).toBe(demoHoldingsFor("ALL").rows.length);
  });
});

describe("page-local URL state", () => {
  it("round-trips every field but the search, and keeps the global and other parameters", () => {
    const state: RegisterState = { status: "closed", search: "nvidia ", group: "type", columns: "valuation", sort: "price", direction: "asc" };
    const current = new URLSearchParams("accounts=a,b&period=1Y&growth=gain");
    const written = writeRegisterState(current, state);
    expect(written.get("accounts")).toBe("a,b");
    expect(written.get("period")).toBe("1Y");
    expect(written.get("growth")).toBe("gain");
    // Review 2, finding 7: the search text never reaches a URL.
    expect(written.toString()).not.toContain("nvidia");
    expect(readRegisterState(written)).toEqual({ ...state, search: "" });
    // Through a real URL string too.
    expect(readRegisterState(new URLSearchParams(written.toString()))).toEqual({ ...state, search: "" });
  });

  it("never reads a search from a URL, and removes one an older link carries", () => {
    expect(readRegisterState(new URLSearchParams("q=nvidia")).search).toBe("");
    expect(writeRegisterState(new URLSearchParams("q=nvidia&period=1Y"), DEFAULT_STATE).toString()).toBe("period=1Y");
    expect(holdingsReturnHref("period=1Y", "q=nvidia&status=closed")).toBe("/holdings?period=1Y&status=closed");
  });

  it("omits defaults so the plain page stays clean", () => {
    expect(writeRegisterState(new URLSearchParams("period=3Y"), DEFAULT_STATE).toString()).toBe("period=3Y");
    expect(readRegisterState(new URLSearchParams())).toEqual(DEFAULT_STATE);
  });

  it("falls back on unknown values and gives a bare sort its natural direction", () => {
    expect(readRegisterState(new URLSearchParams("status=sold&group=sector&cols=x&sort=nope&dir=up"))).toEqual(DEFAULT_STATE);
    expect(readRegisterState(new URLSearchParams("sort=name")).direction).toBe("asc");
    expect(readRegisterState(new URLSearchParams("sort=irr")).direction).toBe("desc");
    expect(readRegisterState(new URLSearchParams("status=CLOSED")).status).toBe("closed");
  });

  it("maps tabs to the service's status and back", () => {
    for (const tab of ["open", "closed", "all"] as const) expect(tabForStatus(statusForService(tab))).toBe(tab);
    expect(statusForService("closed")).toBe("CLOSED");
  });

  it("links a row to its detail by its instrument token, with the global parameters and the row's account", () => {
    const href = holdingDetailHref({ instrumentToken: "tokNvdaSyntheticAbc12", accountId: "demo-acc-t212-isa" }, "period=1Y&benchmark=SP500");
    expect(href).toBe("/holdings/tokNvdaSyntheticAbc12?period=1Y&benchmark=SP500&account=demo-acc-t212-isa");
    expect(holdingDetailHref({ instrumentToken: "a/b", accountId: "x" }, "")).toBe("/holdings/a%2Fb?account=x");
  });

  it("returns to the register with the current global parameters and the saved local state", () => {
    const saved = "status=closed&sort=irr&dir=asc&period=5Y&accounts=old";
    expect(holdingsReturnHref("period=1Y", saved)).toBe("/holdings?period=1Y&status=closed&sort=irr&dir=asc");
    expect(holdingsReturnHref("", null)).toBe("/holdings");
  });
});

describe("row presentation", () => {
  it("labels closed rows and undefined returns", () => {
    expect(identityLine(rowBySymbol("TSLA", demoHoldingsFor("CLOSED")))).toBe("TSLA · Stock · Closed");
    expect(identityLine(base)).toBe("MSFT · Stock");
    expect(shortReturnReason(undefinedIrrRow.irr)).toBe("Too short");
    expect(shortReturnReason(base.irr)).toBe("");
  });
});
