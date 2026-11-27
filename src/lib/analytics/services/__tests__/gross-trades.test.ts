import { describe, expect, it } from "vitest";
import { applyGrossTradeLegs, mixedTradeDays, splitTradeCash, type GrossActivityRow, type GrossTradeInput } from "@/lib/analytics/services/gross-trades";
import { D } from "@/lib/decimal";

const GBP_ACCOUNT = { currency: "GBP", institution: { slug: "trading212" } };
const USD_ACCOUNT = { currency: "USD", institution: { slug: "ibkr" } };

function tx(over: Partial<GrossTradeInput> & Pick<GrossTradeInput, "type" | "amount">): GrossTradeInput {
  return { accountId: "acc-1", instrumentId: "ins-1", localDate: "2024-05-14", currency: "GBP", fxRate: null, account: GBP_ACCOUNT, ...over };
}

function activity(date: string, tradeCash: string, extra: Partial<GrossActivityRow> = {}): GrossActivityRow {
  return { date, tradeCash: D(tradeCash), fxRate: null, priceCurrency: null, ...extra };
}

describe("gross trade legs", () => {
  it("only collects position-days with both a buy and a sell, clamping future dates to the valuation date", () => {
    const ledger = [
      tx({ type: "BUY", amount: "-100" }),
      tx({ type: "SELL", amount: "99.5" }),
      tx({ type: "BUY", amount: "-50", localDate: "2024-05-15" }),
      tx({ type: "DIVIDEND", amount: "2", localDate: "2024-05-15" }),
      tx({ type: "BUY", amount: "-10", localDate: "2024-07-02" }),
      tx({ type: "SELL", amount: "11", localDate: "2024-07-03" })
    ];
    const mixed = mixedTradeDays(ledger, "2024-07-01");
    expect([...mixed.keys()]).toEqual(["acc-1:ins-1|2024-05-14", "acc-1:ins-1|2024-07-01"]);
  });

  it("splits a base-currency round trip exactly, so sales − purchases is the persisted net", () => {
    const ledger = [tx({ type: "BUY", amount: "-250.40" }), tx({ type: "SELL", amount: "250.10" })];
    const row = activity("2024-05-14", "-0.3");
    const tracks = new Map([["acc-1:ins-1", { activity: [row, activity("2024-06-01", "5")] }]]);
    expect(applyGrossTradeLegs(tracks, ledger, { baseCurrency: "GBP", valuationDate: "2024-12-31" })).toBe(1);
    expect(row.purchases?.toString()).toBe("250.4");
    expect(row.sales?.toString()).toBe("250.1");
    expect(tracks.get("acc-1:ins-1")!.activity[1].purchases).toBeUndefined();
  });

  it("converts pence-settled legs to pounds", () => {
    const ledger = [tx({ type: "BUY", amount: "-10000", currency: "GBX" }), tx({ type: "SELL", amount: "10250", currency: "GBX" })];
    const split = splitTradeCash(activity("2024-05-14", "2.5"), mixedTradeDays(ledger, "2024-12-31").get("acc-1:ins-1|2024-05-14")!, "GBP");
    expect(split?.purchases.toString()).toBe("100");
    expect(split?.sales.toString()).toBe("102.5");
  });

  it("uses the day's implied rate for legs settled in another currency", () => {
    const ledger = [
      tx({ type: "BUY", amount: "-200", currency: "USD", account: USD_ACCOUNT }),
      tx({ type: "SELL", amount: "210", currency: "USD", account: USD_ACCOUNT })
    ];
    // Engine: each leg × 0.8 → −160 + 168 = +8 GBP net.
    const split = splitTradeCash(activity("2024-05-14", "8"), mixedTradeDays(ledger, "2024-12-31").get("acc-1:ins-1|2024-05-14")!, "GBP");
    expect(split?.purchases.toString()).toBe("160");
    expect(split?.sales.toString()).toBe("168");
  });

  it("falls back to the position's FX rate when the legs cancel in the settlement currency", () => {
    const ledger = [
      tx({ type: "BUY", amount: "-200", currency: "USD", account: USD_ACCOUNT }),
      tx({ type: "SELL", amount: "200", currency: "USD", account: USD_ACCOUNT })
    ];
    const legs = mixedTradeDays(ledger, "2024-12-31").get("acc-1:ins-1|2024-05-14")!;
    expect(splitTradeCash(activity("2024-05-14", "0", { fxRate: D("0.8"), priceCurrency: "USD" }), legs, "GBP")?.purchases.toString()).toBe("160");
    expect(splitTradeCash(activity("2024-05-14", "0"), legs, "GBP")).toBeNull();
  });

  it("keeps the net when the day's trades settled in several currencies", () => {
    const ledger = [
      tx({ type: "BUY", amount: "-200", currency: "USD", account: USD_ACCOUNT }),
      tx({ type: "SELL", amount: "150", currency: "GBP" })
    ];
    expect(splitTradeCash(activity("2024-05-14", "-10"), mixedTradeDays(ledger, "2024-12-31").get("acc-1:ins-1|2024-05-14")!, "GBP")).toBeNull();
  });
});
