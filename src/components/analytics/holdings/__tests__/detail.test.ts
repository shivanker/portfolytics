import { describe, expect, it } from "vitest";
import { demoClosedHoldingDetail, demoEstimatedHoldingDetail, demoHoldingDetail } from "@/lib/analytics/fixtures/demo";
import type { HoldingDetail } from "@/lib/analytics/types";
import {
  accountsText,
  changesPosition,
  filterAccount,
  hasTradePrice,
  lastQuoteGap,
  priceChartData,
  splitAdjusted,
  priceUnitText,
  splitBasisText,
  splitShortText,
  splitText,
  rawFieldLabels,
  tradeMarkers,
  tradeSide
} from "@/components/analytics/holdings/detail";

type Trade = HoldingDetail["trades"][number];
type Quote = HoldingDetail["priceSeries"][number];

function trade(over: Partial<Trade> & Pick<Trade, "id" | "date" | "type">): Trade {
  return {
    accountId: "acc",
    quantity: "10",
    price: "100.00",
    currency: "USD",
    splitFactor: 1,
    fees: "0",
    feesBase: "0.00",
    amountBase: "-800.00",
    ...over
  };
}

const quote = (date: string, price: number, splitFactor = 1, source: Quote["source"] = "MARKET"): Quote => ({ date, price, splitFactor, source });

describe("trade markers", () => {
  it("places pre-split trades on today's share basis", () => {
    const quotes = [quote("2024-06-07", 1200, 10), quote("2024-06-10", 121, 1)];
    const markers = tradeMarkers([trade({ id: "t1", date: "2024-06-07", type: "BUY", price: "1210.00", splitFactor: 10 })], quotes);
    expect(markers).toHaveLength(1);
    expect(markers[0].y).toBe(121);
    expect(markers[0].kind).toBe("up");
    expect(markers[0].label).toBe("Buy at US$121.00 (split-adjusted)");
    // The quote line uses the same basis, so the marker sits on it.
    expect(priceChartData(quotes)[0].price).toBe(120);
  });

  it("puts every NVIDIA trade within reach of the adjusted quote line", () => {
    const d = demoHoldingDetail;
    const markers = tradeMarkers(d.trades, d.priceSeries);
    const line = priceChartData(d.priceSeries);
    for (const m of markers) {
      const close = line.find((p) => p.date === m.date)?.price;
      expect(close).toBeTypeOf("number");
      // Execution prices differ from the close, but not by a split ratio.
      expect(Math.abs((m.y as number) / (close as number) - 1)).toBeLessThan(0.5);
    }
    const preSplit = d.trades.find((t) => t.splitFactor === 10)!;
    expect(markers.find((m) => m.date === preSplit.date)!.y).toBeCloseTo(Number(preSplit.price) / 10, 6);
  });

  it("combines same-day, same-side trades into one marker with a count at the quantity-weighted price", () => {
    const markers = tradeMarkers(
      [
        trade({ id: "a", date: "2025-01-02", type: "BUY", quantity: "30", price: "10.00" }),
        trade({ id: "b", date: "2025-01-02", type: "BUY", quantity: "10", price: "14.00" }),
        trade({ id: "c", date: "2025-01-02", type: "SELL", quantity: "-5", price: "12.00" }),
        trade({ id: "d", date: "2025-01-03", type: "BUY", quantity: "1", price: "13.00" })
      ],
      [quote("2025-01-02", 11), quote("2025-01-03", 13)]
    );
    expect(markers.map((m) => [m.date, m.kind, m.count])).toEqual([
      ["2025-01-02", "up", 2],
      ["2025-01-02", "down", 1],
      ["2025-01-03", "up", 1]
    ]);
    expect(markers[0].y).toBe(11); // (30 × 10 + 10 × 14) / 40
    expect(markers[0].label).toBe("2 buys combined, average US$11.00");
    expect(markers[0].trades.map((t) => t.id)).toEqual(["a", "b"]);
    expect(markers[1].label).toBe("Sell at US$12.00");
  });

  it("puts a trade without an execution price on the day's close, or the date rail", () => {
    const quotes = [quote("2025-02-03", 50, 2)];
    const onClose = tradeMarkers([trade({ id: "x", date: "2025-02-03", type: "TRANSFER_IN", price: null, splitFactor: 2 })], quotes);
    expect(onClose[0].y).toBe(25);
    const onRail = tradeMarkers([trade({ id: "y", date: "2025-03-03", type: "TRANSFER_OUT", price: null })], quotes);
    expect(onRail[0].y).toBeNull();
    expect(onRail[0].kind).toBe("down");
    expect(tradeSide("VEST")).toBe("up");
  });
});

describe("price line", () => {
  it("marks estimated quotes, gaps unpriced days and breaks long gaps", () => {
    const data = priceChartData([
      quote("2025-01-01", 10),
      quote("2025-01-08", 11, 1, "TRADE_CARRIED"),
      quote("2025-01-15", 0, 1, "UNPRICED"),
      quote("2025-04-01", 12)
    ]);
    expect(data.map((d) => d.quality ?? null)).toEqual(["MARKET", "ESTIMATED", "INCOMPLETE", null, "MARKET"]);
    expect(data[2].price).toBeNull();
    expect(data[3]).toMatchObject({ date: "2025-02-22", price: null });
  });

  it("states the last quote date when the history stops before the period end", () => {
    const closed = demoClosedHoldingDetail;
    expect(lastQuoteGap(closed.priceSeries, closed.query.period.end)).toBe(closed.priceSeries.at(-1)!.date);
    expect(lastQuoteGap(demoHoldingDetail.priceSeries, demoHoldingDetail.query.period.end)).toBeNull();
  });

  it("labels the split basis only when a quote or trade was adjusted", () => {
    expect(splitBasisText(demoHoldingDetail)).toBe("Earlier prices are divided by later splits to match today's shares (10-for-1 split on 10 Jun 2024).");
    // The position chart's dated annotation and the price chart's short unit line (review item 15).
    expect(splitShortText(demoHoldingDetail.splits[0])).toBe("10-for-1 split");
    expect(splitShortText({ date: "2025-01-02", ratio: 0.2, source: "ledger" })).toBe("1-for-5 consolidation");
    expect(priceUnitText("USD", "STOCK", true)).toBe("USD per share · split-adjusted");
    expect(priceUnitText("GBX", "FUND", false)).toBe("Pence (GBX) per unit");
    expect(splitBasisText(demoEstimatedHoldingDetail)).toBeNull();
    expect(splitText({ date: "2025-01-01", ratio: 0.2, source: "market" })).toBe("1-for-5 consolidation on 1 Jan 2025");
    expect(splitAdjusted(92.7421, 10)).toBe(9.27421);
    expect(splitAdjusted(null, 10)).toBeNull();
  });
});

describe("account scope", () => {
  const accounts: HoldingDetail["accounts"] = [
    { id: "a", name: "Trading 212 ISA", wrapper: "ISA", isOpen: true },
    { id: "b", name: "IBKR GIA", wrapper: "GIA", isOpen: false }
  ];
  it("names the filtered account, the only account, or the count", () => {
    expect(accountsText(accounts, filterAccount(accounts, "b"))).toBe("IBKR GIA");
    expect(accountsText(accounts, filterAccount(accounts, "zzz"))).toBe("2 accounts");
    expect(accountsText(accounts.slice(0, 1), null)).toBe("Trading 212 ISA");
  });
});

describe("position-changing events", () => {
  it("separates events that change the position from cash events on the instrument", () => {
    for (const type of ["BUY", "SELL", "TRANSFER_IN", "TRANSFER_OUT", "VEST", "SPLIT", "ADJUSTMENT"] as const) expect(changesPosition(type)).toBe(true);
    for (const type of ["DIVIDEND", "INTEREST", "FEE", "TAX", "DEPOSIT", "WITHDRAWAL", "FX", "UNKNOWN"] as const) expect(changesPosition(type)).toBe(false);
    expect(hasTradePrice("BUY")).toBe(true);
    expect(hasTradePrice("SPLIT")).toBe(false);
    expect(hasTradePrice("DIVIDEND")).toBe(false);
  });

  it("labels the raw ledger fields for what they are", () => {
    expect(rawFieldLabels("DIVIDEND")).toEqual({ quantity: "Shares entitled", price: "Dividend per share" });
    expect(rawFieldLabels("SELL")).toEqual({ quantity: "Ledger quantity", price: "Execution price" });
    expect(rawFieldLabels("FEE").price).toBe("Ledger price (not a trade)");
  });
});
