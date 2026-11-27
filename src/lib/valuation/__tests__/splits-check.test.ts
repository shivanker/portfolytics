import { describe, expect, it } from "vitest";
import type { LocalDate } from "@/lib/analytics/types";
import { D, Decimal } from "@/lib/decimal";
import type { LedgerSplitRow } from "@/lib/valuation/fallback";
import type { ValuationLink } from "@/lib/valuation/inputs";
import { checkSplits } from "@/lib/valuation/splits-check";
import { link } from "./builders";

const links = new Map<string, ValuationLink>([
  ["nvda", link("mkt-NVDA", "USD")],
  ["fund", { marketSymbolId: null, status: "NO_MARKET_DATA", quoteCurrency: null }]
]);

function ledgerSplit(date: LocalDate, before: Decimal.Value, delta: Decimal.Value, instrumentId = "nvda"): LedgerSplitRow {
  const quantityBefore = D(before);
  const quantityAfter = quantityBefore.plus(delta);
  return {
    transactionId: `split-${date}`,
    accountId: "acct",
    instrumentId,
    date,
    quantityBefore,
    quantityAfter,
    ratio: quantityBefore.isZero() ? null : quantityAfter.div(quantityBefore)
  };
}

/** Holding `quantity` from `from` to `to` (inclusive), zero otherwise. */
function held(from: LocalDate, to: LocalDate | null, quantity: Decimal.Value) {
  return (_a: string, _i: string, date: LocalDate) => (date >= from && (to === null || date <= to) ? D(quantity) : D(0));
}

function run(params: { ledger: LedgerSplitRow[]; provider: Array<{ exDate: LocalDate; ratio: Decimal.Value }>; quantity: ReturnType<typeof held>; instrumentId?: string }) {
  return checkSplits({
    positions: [{ accountId: "acct", instrumentId: params.instrumentId ?? "nvda" }],
    ledgerSplits: params.ledger,
    providerSplits: new Map([["mkt-NVDA", params.provider.map((p) => ({ exDate: p.exDate, ratio: D(p.ratio) }))]]),
    links,
    quantityAtClose: params.quantity,
    valuationDate: "2026-11-21"
  });
}

describe("checkSplits", () => {
  it("matches a ledger +117 on 13 shares with the provider's 10:1", () => {
    const result = run({ ledger: [ledgerSplit("2024-06-10", 13, 117)], provider: [{ exDate: "2024-06-10", ratio: 10 }], quantity: held("2024-01-01", null, 13) });
    expect(result.matched).toHaveLength(1);
    expect(result.matched[0]).toMatchObject({ exDate: "2024-06-10", ledgerDate: "2024-06-10" });
    expect(result.missingInLedger).toEqual([]);
    expect(result.missingInMarketData).toEqual([]);
  });

  it("reports a provider split while held with no ledger row as SPLIT_MISSING_IN_LEDGER", () => {
    const result = run({ ledger: [], provider: [{ exDate: "2024-06-10", ratio: 10 }], quantity: held("2024-01-01", null, 13) });
    expect(result.missingInLedger).toHaveLength(1);
    expect(result.missingInLedger[0]).toMatchObject({ exDate: "2024-06-10", marketSymbolId: "mkt-NVDA", nearbyLedger: null });
    expect(result.missingInLedger[0].quantityBefore.toFixed()).toBe("13");
  });

  it("reports a ledger split with no provider event as SPLIT_MISSING_IN_MARKET_DATA", () => {
    const result = run({ ledger: [ledgerSplit("2026-11-20", 13, 91)], provider: [], quantity: held("2024-01-01", null, 13) });
    expect(result.missingInMarketData).toHaveLength(1);
    expect(result.missingInMarketData[0]).toMatchObject({ date: "2026-11-20", transactionId: "split-2026-11-20" });
  });

  it("ignores a provider split after the position closed", () => {
    const result = run({ ledger: [], provider: [{ exDate: "2024-03-01", ratio: "0.1" }], quantity: held("2021-01-01", "2022-06-30", 50) });
    expect(result).toEqual({ matched: [], missingInLedger: [], missingInMarketData: [] });
  });

  it("pairs within ±5 days and not beyond", () => {
    const inside = run({ ledger: [ledgerSplit("2024-06-15", 13, 117)], provider: [{ exDate: "2024-06-10", ratio: 10 }], quantity: held("2024-01-01", null, 13) });
    expect(inside.matched).toHaveLength(1);
    const outside = run({ ledger: [ledgerSplit("2024-06-16", 13, 117)], provider: [{ exDate: "2024-06-10", ratio: 10 }], quantity: held("2024-01-01", null, 13) });
    expect(outside.matched).toEqual([]);
    expect(outside.missingInLedger).toHaveLength(1);
    expect(outside.missingInMarketData).toHaveLength(1);
  });

  it("accepts a fractional ledger delta within 0.1% of the provider ratio", () => {
    // 7.837126 shares + 54.85988326 ≈ 8.00000 × 7.837126 (an 8:1 split with fractional shares).
    const close = run({ ledger: [ledgerSplit("2026-11-20", "7.837126", "54.85988326")], provider: [{ exDate: "2026-11-20", ratio: 8 }], quantity: held("2026-01-01", null, "7.837126") });
    expect(close.matched).toHaveLength(1);
    const wrong = run({ ledger: [ledgerSplit("2026-11-20", "7.837126", "54.0")], provider: [{ exDate: "2026-11-20", ratio: 8 }], quantity: held("2026-01-01", null, "7.837126") });
    expect(wrong.matched).toEqual([]);
    expect(wrong.missingInLedger[0].nearbyLedger).toMatchObject({ date: "2026-11-20" });
    expect(wrong.missingInMarketData).toEqual([]); // a provider split is within the window, just with another ratio
  });

  it("matches one split the broker reports as the old quantity out and the new quantity in", () => {
    // SnapTrade's Sandisk 8:1 on 7.83712618 shares: +62.69700944, then -7.83712618.
    const rowIn = ledgerSplit("2026-11-20", "7.83712618", "62.69700944");
    const rowOut = { ...ledgerSplit("2026-11-20", "70.53413562", "-7.83712618"), transactionId: "split-out" };
    const result = run({ ledger: [rowIn, rowOut], provider: [{ exDate: "2026-11-20", ratio: 8 }], quantity: held("2026-01-01", null, "7.83712618") });
    expect(result.matched).toHaveLength(1);
    expect(result.matched[0].ledgerRatio.toDecimalPlaces(6).toFixed()).toBe("8");
    expect(result.matched[0].transactionId).toBe("split-2026-11-20");
    expect(result.missingInLedger).toEqual([]);
    expect(result.missingInMarketData).toEqual([]);
  });

  it("reports a split entered twice even though one copy matches the provider", () => {
    const manual = { ...ledgerSplit("2026-11-20", "7.83712618", "54.85988326"), transactionId: "split-manual" };
    const rowIn = ledgerSplit("2026-11-20", "62.69700944", "62.69700944");
    const rowOut = { ...ledgerSplit("2026-11-20", "125.39401888", "-7.83712618"), transactionId: "split-out" };
    const result = run({ ledger: [manual, rowIn, rowOut], provider: [{ exDate: "2026-11-20", ratio: 8 }], quantity: held("2026-01-01", null, "7.83712618") });
    expect(result.matched).toEqual([]);
    expect(result.missingInLedger).toHaveLength(1);
    expect(result.missingInLedger[0].nearbyLedger).toMatchObject({ date: "2026-11-20", transactionId: "split-manual", rows: 3 });
    expect(result.missingInLedger[0].nearbyLedger?.ratio?.toDecimalPlaces(6).toFixed()).toBe("15");
    expect(result.missingInMarketData).toEqual([]);
  });

  it("gives each ledger row to the nearest of two provider splits close together", () => {
    const first = ledgerSplit("2024-06-10", 10, 10);
    const second = ledgerSplit("2024-06-14", 20, 40);
    const result = run({
      ledger: [first, second],
      provider: [{ exDate: "2024-06-10", ratio: 2 }, { exDate: "2024-06-14", ratio: 3 }],
      quantity: (_a, _i, date) => (date < "2024-06-10" ? D(10) : date < "2024-06-14" ? D(20) : D(60))
    });
    expect(result.matched.map((match) => [match.exDate, match.transactionId])).toEqual([
      ["2024-06-10", "split-2024-06-10"],
      ["2024-06-14", "split-2024-06-14"]
    ]);
    expect(result.missingInLedger).toEqual([]);
  });

  it("does not check fallback-priced instruments", () => {
    const result = run({ ledger: [ledgerSplit("2024-06-10", 13, 117, "fund")], provider: [{ exDate: "2024-06-10", ratio: 3 }], quantity: held("2024-01-01", null, 13), instrumentId: "fund" });
    expect(result).toEqual({ matched: [], missingInLedger: [], missingInMarketData: [] });
  });
});
