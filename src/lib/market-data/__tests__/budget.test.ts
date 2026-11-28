import { describe, expect, it } from "vitest";
import { hasTimeFor, timeBudget } from "@/lib/market-data/budget";

describe("time budget", () => {
  it("allows new work only while more than the reserve remains", () => {
    let now = 1_000;
    const budget = timeBudget(10_000, { reserveMs: 3_000, now: () => now });
    expect(budget.deadline).toBe(11_000);
    expect(hasTimeFor(budget)).toBe(true);
    now = 7_999;
    expect(hasTimeFor(budget)).toBe(true);
    now = 8_000; // exactly the reserve left
    expect(hasTimeFor(budget)).toBe(false);
    now = 20_000;
    expect(hasTimeFor(budget)).toBe(false);
  });

  it("never runs out when there is no budget (scripts)", () => {
    expect(hasTimeFor(undefined)).toBe(true);
  });

  it("refuses a budget that is not a positive duration", () => {
    expect(() => timeBudget(0)).toThrow();
    expect(() => timeBudget(Number.NaN)).toThrow();
  });
});
