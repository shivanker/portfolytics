import { describe, expect, it } from "vitest";
import { firstAcquisitionDate, lastDisposalDate, lifetimeTotals, summarizeHoldingPeriod, type PositionActivityRow } from "@/lib/analytics/math/holding-returns";
import { D } from "@/lib/decimal";

const POOL_REFERENCE = 2.8206866917487548;

function row(date: string, p: Partial<Record<Exclude<keyof PositionActivityRow, "date">, string>>): PositionActivityRow {
  return {
    date,
    quantity: D(p.quantity ?? 0),
    value: D(p.value ?? 0),
    costBasis: D(p.costBasis ?? 0),
    tradeCash: D(p.tradeCash ?? 0),
    income: D(p.income ?? 0),
    fees: D(p.fees ?? 0),
    realisedGain: D(p.realisedGain ?? 0),
    inKindFlow: D(p.inKindFlow ?? 0)
  };
}

describe("holding returns", () => {
  it("average-cost pool in GBP: buy 10 @ £10, buy 10 @ £20, sell 10 @ £25 → realised £100, remaining cost £150", () => {
    // The engine's base pool: 100 → 300 → 300 − 300 × 10/20 = 150; realised 250 − 150 = 100.
    const activity = [
      row("2024-01-10", { quantity: "10", value: "100", costBasis: "100", tradeCash: "-100" }),
      row("2024-02-10", { quantity: "20", value: "400", costBasis: "300", tradeCash: "-200" }),
      row("2024-03-10", { quantity: "10", value: "250", costBasis: "150", tradeCash: "250", realisedGain: "100" })
    ];
    const s = summarizeHoldingPeriod([{ activity, closing: { quantity: D(10), value: D(300), costBasis: D(150) } }], { start: "2024-01-10", end: "2024-12-31" });
    expect(s.realised.toString()).toBe("100");
    expect(s.endCostBasis.toString()).toBe("150");
    expect(s.unrealised.toString()).toBe("150");
    expect(s.total.toString()).toBe("250");
    expect(s.contribution.toString()).toBe("250");
    expect(s.purchaseOutlay.toString()).toBe("300");
    expect(s.capitalDeployed.toString()).toBe("300");
    expect(s.proceeds.toString()).toBe("250");
    expect(s.isOpen).toBe(true);
    expect([s.firstDate, s.lastDate]).toEqual(["2024-01-10", "2024-12-31"]);
    expect(s.irrFlows.map((f) => [f.date, f.kind, f.amount.toString()])).toEqual([
      ["2024-01-10", "BUY", "-100"],
      ["2024-02-10", "BUY", "-200"],
      ["2024-03-10", "SELL", "250"],
      ["2024-12-31", "TERMINAL", "300"]
    ]);
    // A 357-day spell measured over its 356-day flow span (Python Decimal reference).
    expect(s.irr).toMatchObject({ status: "OK", annualised: false, window: { start: "2024-01-10", end: "2024-12-31", days: 357 } });
    expect(Math.abs((s.irr.value ?? 0) - POOL_REFERENCE)).toBeLessThan(1e-9);
  });

  it("closed position IRR includes dividends", () => {
    const activity = [
      row("2023-01-01", { quantity: "100", value: "1000", costBasis: "1000", tradeCash: "-1000" }),
      row("2023-07-01", { quantity: "100", value: "1010", costBasis: "1000", income: "50" }),
      row("2024-01-01", { quantity: "0", value: "0", costBasis: "0", tradeCash: "1000", realisedGain: "0" })
    ];
    const s = summarizeHoldingPeriod([{ activity }], { start: "2023-01-01", end: "2024-06-30" });
    expect(s.isOpen).toBe(false);
    expect(s.lastDate).toBe("2024-01-01");
    expect(s.holdingDays).toBe(365);
    expect(s.contribution.toString()).toBe("50");
    expect(s.total.toString()).toBe("50");
    expect(s.irr).toMatchObject({ status: "OK", annualised: true, window: { start: "2023-01-01", end: "2024-01-01", days: 366 } });
    expect(Math.abs((s.irr.value ?? 0) - 0.05127642211830208)).toBeLessThan(1e-10);
    expect(lastDisposalDate(activity, "2024-06-30")).toBe("2024-01-01");
    expect(lastDisposalDate(activity, "2023-12-31")).toBeNull();
  });

  it("in-kind receipt valued at market", () => {
    const activity = [row("2024-05-01", { quantity: "10", value: "500", costBasis: "500", inKindFlow: "500" })];
    const s = summarizeHoldingPeriod([{ activity, closing: { quantity: D(10), value: D(600), costBasis: D(500) } }], { start: "2024-04-01", end: "2024-06-30" });
    expect(s.contribution.toString()).toBe("100");
    expect(s.total.toString()).toBe("100");
    expect(s.purchaseOutlay.toString()).toBe("500");
    expect(s.irrFlows.map((f) => [f.kind, f.amount.toString()])).toEqual([
      ["IN_KIND_IN", "-500"],
      ["TERMINAL", "600"]
    ]);
    // 500 → 600 from the receipt to the period end: exactly +20% over the measured span.
    expect(s.irr.value).toBeCloseTo(0.2, 9);
  });

  it("a position held at the period start seeds its opening value (ruling 5)", () => {
    const s = summarizeHoldingPeriod(
      [{ activity: [], opening: { quantity: D(5), value: D(1000), costBasis: D(800) }, closing: { quantity: D(5), value: D(1100), costBasis: D(800) } }],
      { start: "2024-04-01", end: "2024-04-30" }
    );
    expect(s.openingValue.toString()).toBe("1000");
    expect(s.capitalDeployed.toString()).toBe("1000");
    expect(s.unrealisedStart.toString()).toBe("200");
    expect(s.unrealisedChange.toString()).toBe("100");
    expect(s.contribution.toString()).toBe("100");
    expect(s.irr.value).toBeCloseTo(0.1, 12);
    expect(s.irr.window).toEqual({ start: "2024-04-01", end: "2024-04-30", days: 30 });
  });

  it("pools several positions for a bucket return", () => {
    const a = [row("2024-01-01", { quantity: "1", value: "100", costBasis: "100", tradeCash: "-100" })];
    const b = [row("2024-01-01", { quantity: "1", value: "300", costBasis: "300", tradeCash: "-300" })];
    const s = summarizeHoldingPeriod(
      [
        { activity: a, closing: { quantity: D(1), value: D(150), costBasis: D(100) } },
        { activity: b, closing: { quantity: D(1), value: D(290), costBasis: D(300) } }
      ],
      { start: "2024-01-01", end: "2024-01-31" }
    );
    // Pooled: −400 in, +440 out: +10%, not the average of +50% and −3.3%.
    expect(s.irr.value).toBeCloseTo(0.1, 9);
  });

  it("an open position valued at zero has no rate rather than a total loss", () => {
    const activity = [row("2024-01-01", { quantity: "3", value: "0", costBasis: "30", tradeCash: "-30" })];
    const s = summarizeHoldingPeriod([{ activity, closing: { quantity: D(3), value: D(0), costBasis: D(30) } }], { start: "2024-01-01", end: "2024-02-01" });
    expect(s.irr).toMatchObject({ value: null, status: "INSUFFICIENT_DATA", estimated: true });
  });

  it("no exposure in the window", () => {
    const activity = [row("2022-01-01", { quantity: "0", tradeCash: "10" })];
    const s = summarizeHoldingPeriod([{ activity }], { start: "2024-01-01", end: "2024-02-01" });
    expect(s.hasExposure).toBe(false);
    expect(s.irr.status).toBe("INSUFFICIENT_DATA");
    expect(lifetimeTotals([{ activity: [row("2022-01-01", { realisedGain: "4", income: "1" })] }], "2024-01-01")).toEqual({ realised: D(4), income: D(1) });
  });
});

describe("same-day round trips", () => {
  // A position bought and sold on one day never has a non-zero quantity at a close; the
  // engine's tradeCash nets the legs, the services supply them gross.
  const roundTrip = (net: string, purchases: string, sales: string) => [
    { ...row("2024-05-14", { quantity: "0", value: "0", costBasis: "0", tradeCash: net, realisedGain: net }), purchases: D(purchases), sales: D(sales) }
  ];

  it("reports gross outlay, proceeds, capital deployed and both dates for a losing round trip", () => {
    const activity = roundTrip("-0.3", "250.40", "250.10");
    const s = summarizeHoldingPeriod([{ activity }], { start: "2024-01-01", end: "2024-12-31" });
    expect(s.purchaseOutlay.toString()).toBe("250.4");
    expect(s.proceeds.toString()).toBe("250.1");
    expect(s.capitalDeployed.toString()).toBe("250.4");
    expect(s.contribution.toString()).toBe("-0.3");
    expect(s.realised.toString()).toBe("-0.3");
    expect([s.firstDate, s.lastDate, s.holdingDays]).toEqual(["2024-05-14", "2024-05-14", 0]);
    expect(s.isOpen).toBe(false);
    expect(firstAcquisitionDate(activity)).toBe("2024-05-14");
    expect(lastDisposalDate(activity, "2024-12-31")).toBe("2024-05-14");
    expect(s.irrFlows.map((f) => [f.kind, f.amount.toString()])).toEqual([
      ["BUY", "-250.4"],
      ["SELL", "250.1"]
    ]);
    expect(s.irr).toMatchObject({ value: null, status: "SAME_DAY", window: { start: "2024-05-14", end: "2024-05-14", days: 1 } });
  });

  it("finds the exit of a winning round trip and keeps the rate undefined for the zero-day span", () => {
    const activity = roundTrip("12.50", "100", "112.50");
    const s = summarizeHoldingPeriod([{ activity }], { start: "2024-01-01", end: "2024-12-31" });
    expect([s.purchaseOutlay.toString(), s.proceeds.toString()]).toEqual(["100", "112.5"]);
    expect(s.lastDate).toBe("2024-05-14");
    expect(s.irr.status).toBe("SAME_DAY");
  });

  it("without gross legs falls back to the net (an ordinary one-direction day is exact)", () => {
    const activity = [row("2024-05-14", { quantity: "10", value: "100", costBasis: "100", tradeCash: "-100" })];
    const s = summarizeHoldingPeriod([{ activity, closing: { quantity: D(10), value: D(110), costBasis: D(100) } }], { start: "2024-01-01", end: "2024-12-31" });
    expect([s.purchaseOutlay.toString(), s.proceeds.toString()]).toEqual(["100", "0"]);
  });

  it("a top-up and trim on one day of an open position leaves the rate unchanged and grosses the legs", () => {
    const base = [
      row("2024-01-10", { quantity: "10", value: "100", costBasis: "100", tradeCash: "-100" }),
      row("2024-03-01", { quantity: "12", value: "130", costBasis: "120", tradeCash: "-20" })
    ];
    const closing = { quantity: D(12), value: D(150), costBasis: D(120) };
    const period = { start: "2024-01-10", end: "2024-12-31" };
    const net = summarizeHoldingPeriod([{ activity: base, closing }], period);
    const gross = summarizeHoldingPeriod([{ activity: [base[0], { ...base[1], purchases: D(50), sales: D(30) }], closing }], period);
    expect(gross.purchaseOutlay.toString()).toBe("150");
    expect(gross.proceeds.toString()).toBe("30");
    expect(gross.contribution.toString()).toBe(net.contribution.toString());
    expect(gross.irr.value).toBeCloseTo(net.irr.value as number, 12);
  });
});
