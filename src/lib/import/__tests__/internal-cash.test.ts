import { describe, expect, it } from "vitest";
import { Decimal } from "@/lib/decimal";
import { createInternalCash, internalCashSchema } from "@/lib/import/internal-cash";

const OLD = "GB00B0000011";
const NEW = "GB00B0000029";
const trade = (date: string, fund: string, side: "BUY" | "SELL", value: string) => ({ date, fund, side, value: new Decimal(value) });

const switches = [
  {
    note: "Move to the new fund",
    trades: [
      { date: "2025-03-10", fund: OLD, side: "SELL" as const, value: "1200.00" },
      { date: "2025-03-11", fund: NEW, side: "BUY" as const, value: "700.00" },
      { date: "2025-03-12", fund: NEW, side: "BUY" as const, value: "500.00" }
    ]
  }
];

describe("createInternalCash", () => {
  it("funds every trade from outside when the profile says nothing", () => {
    const cash = createInternalCash();
    expect(cash.legFor(trade("2025-01-02", OLD, "BUY", "100"))).toEqual({ kind: "EXTERNAL" });
    expect(cash.legFor(trade("2025-01-03", OLD, "SELL", "99999"))).toEqual({ kind: "EXTERNAL" });
    expect(cash.unused()).toEqual([]);
  });

  it("names each switch trade once, by date, fund, side, and value to the penny", () => {
    const cash = createInternalCash({ switches, chargeSalesUpTo: "25.00" });
    expect(cash.legFor(trade("2025-03-10", OLD, "SELL", "1200"))).toEqual({ kind: "SWITCH", note: "Move to the new fund" });
    expect(cash.legFor(trade("2025-03-11", NEW, "BUY", "700.00"))).toEqual({ kind: "SWITCH", note: "Move to the new fund" });
    // The same purchase again is not in the switch any more: a contribution.
    expect(cash.legFor(trade("2025-03-11", NEW, "BUY", "700.00"))).toEqual({ kind: "EXTERNAL" });
    // Another day, fund, or value is not the switch either.
    expect(cash.legFor(trade("2025-03-13", NEW, "BUY", "500.00"))).toEqual({ kind: "EXTERNAL" });
    expect(cash.legFor(trade("2025-03-12", OLD, "BUY", "500.00"))).toEqual({ kind: "EXTERNAL" });
    expect(cash.legFor(trade("2025-03-12", NEW, "BUY", "500.01"))).toEqual({ kind: "EXTERNAL" });
    expect(cash.unused()).toEqual([switches[0].trades[2]]);
  });

  it("makes a sale that is in no switch a charge up to the limit, and stops above it", () => {
    const cash = createInternalCash({ chargeSalesUpTo: "25.00" });
    expect(cash.legFor(trade("2025-04-01", OLD, "SELL", "25.00"))).toEqual({ kind: "CHARGE" });
    expect(cash.legFor(trade("2025-04-02", OLD, "BUY", "5000.00"))).toEqual({ kind: "EXTERNAL" });
    expect(() => cash.legFor(trade("2025-04-03", OLD, "SELL", "25.01"))).toThrow(
      /2025-04-03: the sale of GB00B0000011 for 25\.01 is above the largest charge sale the profile allows \(25\.00\)/
    );
  });

  it("refuses a switch that does not balance and amounts that are not pounds and pence", () => {
    expect(() => createInternalCash({ switches: [{ ...switches[0], trades: switches[0].trades.slice(0, 2) }] })).toThrow(
      /sales \(1200\.00\) and purchases \(700\.00\) must be equal and not zero/
    );
    const buysOnly = switches[0].trades.slice(1);
    expect(() => createInternalCash({ switches: [{ note: "Buys only", trades: buysOnly }] })).toThrow(/sales \(0\.00\)/);
    expect(() => createInternalCash({ switches: [{ note: "Odd", trades: [{ ...switches[0].trades[0], value: "1200" }, ...switches[0].trades.slice(1)] }] })).toThrow(
      /value "1200" is not an amount in pounds and pence/
    );
    expect(() => createInternalCash({ chargeSalesUpTo: "0.00" })).toThrow(/not a positive amount/);
    expect(() => createInternalCash({ chargeSalesUpTo: "50" })).toThrow(/not a positive amount/);
  });
});

describe("internalCashSchema", () => {
  it("accepts the profile entry as written for the predecessor", () => {
    expect(internalCashSchema.parse({ switches, chargeSalesUpTo: "50.00" })).toEqual({ switches, chargeSalesUpTo: "50.00" });
    expect(internalCashSchema.parse({})).toEqual({});
  });

  it("refuses unknown keys, a switch of one trade, and values without pence", () => {
    expect(internalCashSchema.safeParse({ chargeSalesUpto: "50.00" }).success).toBe(false);
    expect(internalCashSchema.safeParse({ switches: [{ ...switches[0], trades: switches[0].trades.slice(0, 1) }] }).success).toBe(false);
    expect(internalCashSchema.safeParse({ chargeSalesUpTo: "50" }).success).toBe(false);
    expect(internalCashSchema.safeParse({ switches: [{ ...switches[0], trades: [{ ...switches[0].trades[0], side: "sell" }, switches[0].trades[1]] }] }).success).toBe(false);
  });
});
