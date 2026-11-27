import { describe, expect, it } from "vitest";
import { addDays, daysBetween } from "@/lib/analytics/dates";
import { modifiedDietzRate, xirr, type CashFlow } from "@/lib/analytics/math/xirr";

/** The terminal value that makes `rate` the exact XIRR of `deposits` (+ in) on `end`. */
function constructedTerminal(deposits: Array<{ date: string; amount: number }>, end: string, rate: number, basis = 365): number {
  return deposits.reduce((s, d) => s + d.amount * Math.pow(1 + rate, daysBetween(d.date, end) / basis), 0);
}

describe("xirr", () => {
  it("one deposit and terminal value 365 days apart", () => {
    const result = xirr([
      { date: "2023-01-01", amount: -1000 },
      { date: "2024-01-01", amount: 1100 }
    ]);
    expect(result.status).toBe("OK");
    expect(result.rate).toBeCloseTo(0.1, 9);
    expect(Math.abs((result.rate ?? 0) - 0.1)).toBeLessThan(1e-9);
    expect(result.multipleRoots).toBe(false);
    expect(result.uniqueByNorstrom).toBe(true);
  });

  it("matches the Excel XIRR reference (independently 0.3733625335 by high-precision bisection)", () => {
    const result = xirr([
      { date: "2008-01-01", amount: -10000 },
      { date: "2008-03-01", amount: 2750 },
      { date: "2008-10-30", amount: 4250 },
      { date: "2009-02-15", amount: 3250 },
      { date: "2009-04-01", amount: 2750 }
    ]);
    expect(Math.abs((result.rate ?? 0) - 0.373362535)).toBeLessThan(1e-8);
    expect(Math.abs((result.rate ?? 0) - 0.3733625335188315)).toBeLessThan(1e-10);
  });

  it("matches an irregular series with a leap day and a withdrawal (Python Decimal reference)", () => {
    const result = xirr([
      { date: "2019-03-10", amount: -5000 },
      { date: "2019-09-01", amount: -1250.75 },
      { date: "2020-02-29", amount: 400 },
      { date: "2020-12-24", amount: -3000 },
      { date: "2022-07-07", amount: 11234.56 }
    ]);
    expect(result.status).toBe("OK");
    expect(Math.abs((result.rate ?? 0) - 0.09142445023099432)).toBeLessThan(1e-10);
  });

  it("recovers the rate of an erratic deposits-only series built at exactly 8%", () => {
    const deposits = [
      { date: "2021-01-15", amount: 1000 },
      { date: "2021-03-02", amount: 250 },
      { date: "2021-11-30", amount: 4000 },
      { date: "2022-06-01", amount: 75.5 },
      { date: "2023-02-14", amount: 1200 }
    ];
    const end = "2023-12-31";
    const flows: CashFlow[] = [...deposits.map((d) => ({ date: d.date, amount: -d.amount })), { date: end, amount: constructedTerminal(deposits, end, 0.08) }];
    const result = xirr(flows);
    expect(result.status).toBe("OK");
    expect(Math.abs((result.rate ?? 0) - 0.08)).toBeLessThan(1e-9);
    expect(result.uniqueByNorstrom).toBe(true);
  });

  it("recovers a negative rate with a withdrawal in the middle", () => {
    // Built at −5%: the withdrawal is a negative "deposit" in the construction.
    const moves = [
      { date: "2020-01-01", amount: 10000 },
      { date: "2020-06-15", amount: 5000 },
      { date: "2021-03-01", amount: -3000 }
    ];
    const end = "2022-01-01";
    const flows = [...moves.map((m) => ({ date: m.date, amount: -m.amount })), { date: end, amount: constructedTerminal(moves, end, -0.05) }];
    const result = xirr(flows);
    expect(result.status).toBe("OK");
    expect(Math.abs((result.rate ?? 0) + 0.05)).toBeLessThan(1e-9);
  });

  it("solves a sub-year window on its own basis (period return, Python reference)", () => {
    const flows = [
      { date: "2024-01-31", amount: -20000 },
      { date: "2024-02-29", amount: -1500 },
      { date: "2024-03-15", amount: 700 },
      { date: "2024-05-01", amount: 21950.25 }
    ];
    const result = xirr(flows, { basisDays: 92 });
    expect(Math.abs((result.rate ?? 0) - 0.05631396650479299)).toBeLessThan(1e-10);
    // Built case: 3% over a 120-day window with a deposit after 40 days.
    const built = [
      { date: "2025-01-01", amount: -1000 },
      { date: "2025-02-10", amount: -500 },
      { date: "2025-05-01", amount: 1000 * 1.03 + 500 * Math.pow(1.03, 80 / 120) }
    ];
    expect(Math.abs((xirr(built, { basisDays: 120 }).rate ?? 0) - 0.03)).toBeLessThan(1e-9);
  });

  it("short period returns the un-annualised period rate without overflow", () => {
    const result = xirr(
      [
        { date: "2026-03-01", amount: -100 },
        { date: "2026-03-08", amount: 120 }
      ],
      { basisDays: 7 }
    );
    expect(result.rate).toBeCloseTo(0.2, 10);
  });

  it("detects two roots and picks the one nearest Modified Dietz", () => {
    const t0 = "2021-01-01";
    const flows = [
      { date: t0, amount: -100 },
      { date: addDays(t0, 365), amount: 230 },
      { date: addDays(t0, 730), amount: -132 }
    ];
    const result = xirr(flows);
    expect(result.status).toBe("OK");
    expect(result.multipleRoots).toBe(true);
    expect(result.uniqueByNorstrom).toBe(false);
    // Roots are 0.10 and 0.20 ((1+r) = 1.1, 1.2); Modified Dietz ≈ 0.065 is nearer 0.10.
    expect(modifiedDietzRate(flows)).toBeCloseTo(Math.sqrt(1 + 2 / 15) - 1, 10);
    expect(Math.abs((result.rate ?? 0) - 0.1)).toBeLessThan(1e-9);
  });

  it("no sign change → NO_SIGN_CHANGE", () => {
    expect(xirr([{ date: "2024-01-01", amount: -100 }, { date: "2024-06-01", amount: -50 }]).status).toBe("NO_SIGN_CHANGE");
    expect(xirr([{ date: "2024-01-01", amount: 100 }, { date: "2024-06-01", amount: 50 }]).status).toBe("NO_SIGN_CHANGE");
  });

  it("zero terminal value after only deposits → TOTAL_LOSS −1", () => {
    const result = xirr([
      { date: "2024-01-01", amount: -1000 },
      { date: "2024-03-01", amount: -500 },
      { date: "2024-12-31", amount: 0 }
    ]);
    expect(result).toMatchObject({ status: "TOTAL_LOSS", rate: -1 });
  });

  it("single flow → NO_FLOWS", () => {
    expect(xirr([{ date: "2024-01-01", amount: -100 }]).status).toBe("NO_FLOWS");
    expect(xirr([]).status).toBe("NO_FLOWS");
  });

  it("same-day flows are summed; order-independent", () => {
    const a = xirr([
      { date: "2024-12-31", amount: 1150 },
      { date: "2024-01-01", amount: -600 },
      { date: "2024-01-01", amount: -400 }
    ]);
    const b = xirr([
      { date: "2024-01-01", amount: -1000 },
      { date: "2024-12-31", amount: 1150 }
    ]);
    expect(a.rate).toBe(b.rate);
    expect(a.rate).toBeCloseTo(Math.pow(1.15, 365 / 365) - 1, 9);
  });

  it("reversing every sign gives the same root", () => {
    const flows = [
      { date: "2022-01-01", amount: -1000 },
      { date: "2022-07-01", amount: -300 },
      { date: "2023-09-30", amount: 1500 }
    ];
    expect(xirr(flows.map((f) => ({ ...f, amount: -f.amount }))).rate).toBeCloseTo(xirr(flows).rate ?? NaN, 12);
  });

  it("very large annual rate inside the bracket solves (a 3-month doubling)", () => {
    const result = xirr([
      { date: "2024-01-01", amount: -100 },
      { date: "2024-04-01", amount: 200 }
    ]);
    const expected = Math.pow(2, 365 / 91) - 1;
    expect(result.status).toBe("OK");
    expect(Math.abs((result.rate ?? 0) - expected) / expected).toBeLessThan(1e-9);
  });

  it("a loss of almost everything stays inside the bracket", () => {
    const result = xirr([
      { date: "2024-01-01", amount: -1000 },
      { date: "2025-01-01", amount: 1 }
    ]);
    expect(result.rate).toBeCloseTo(Math.pow(0.001, 365 / 366) - 1, 9);
  });
});
