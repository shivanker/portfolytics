import { describe, expect, it } from "vitest";
import { addDays } from "@/lib/analytics/dates";
import { toStatFloat } from "@/lib/analytics/math/boundary";
import { buildScopeSeries, combineAccountSeries, windowOwnTransfers, windowSum, type AccountDaily, type ScopeTransfer } from "@/lib/analytics/services/load";
import { scopeMwr, scopeTwr } from "@/lib/analytics/services/series-returns";
import { D, Decimal } from "@/lib/decimal";

/**
 * Two synthetic cash accounts in pounds, ten days from 2025-08-01. Account A is paid 2,000 on
 * day 0 and sends 700 on day 3; account B receives it on day 5 (as 720: the money was in
 * dollars and the pound fell on the way). Nothing else happens, so the two together are worth
 * 2,000 until the money lands and 2,020 after.
 */
const START = "2025-08-01";
const DAYS = 10;
const day = (i: number) => addDays(START, i);

type Day = { total: number; flow: number };
const A: Day[] = Array.from({ length: DAYS }, (_, i) => ({ total: i < 3 ? 2000 : 1300, flow: i === 0 ? 2000 : i === 3 ? -700 : 0 }));
const B: Day[] = Array.from({ length: DAYS }, (_, i) => ({ total: i < 5 ? 0 : 720, flow: i === 5 ? 720 : 0 }));
const TRANSFER: ScopeTransfer = { outAccountId: "a", outDate: day(3), outValue: D(700), inAccountId: "b", inDate: day(5), inValue: D(720) };

function scopeRows() {
  return A.map((a, i) => {
    const flows = [a.flow, B[i].flow];
    const total = String(a.total + B[i].total);
    return {
      date: day(i),
      holdings: "0",
      cash: total,
      total,
      flow: String(a.flow + B[i].flow),
      gross_in: String(flows.filter((f) => f > 0).reduce((s, f) => s + f, 0)),
      gross_out: String(-flows.filter((f) => f < 0).reduce((s, f) => s + f, 0)),
      dividends: "0",
      interest: "0",
      fees: "0",
      fx: "0",
      market_priced: "0",
      unpriced: 0
    };
  });
}

function account(accountId: string, days: Day[], transfersOut: ScopeTransfer[]): AccountDaily {
  return {
    accountId,
    transfersOut,
    dates: days.map((_, i) => day(i)),
    total: days.map((d) => D(d.total)),
    cash: days.map((d) => D(d.total)),
    flow: days.map((d) => D(d.flow)),
    unpriced: days.map(() => 0),
    flagEstimated: days.map(() => new Decimal(0)),
    byDate: new Map(days.map((_, i) => [day(i), i]))
  };
}

const num = (value: Decimal) => toStatFloat(value);
const numbers = (values: Decimal[]) => values.map(num);
const END = day(DAYS - 1);

describe("transfers between the scope's own accounts", () => {
  it("without links the transfer is money out and money back in, and the value dips while it travels", () => {
    const s = buildScopeSeries(scopeRows());
    expect(num(windowSum(s, "grossIn", START, END))).toBe(2720);
    expect(num(windowSum(s, "grossOut", START, END))).toBe(700);
    expect(numbers(s.total)).toEqual([2000, 2000, 2000, 1300, 1300, 2020, 2020, 2020, 2020, 2020]);
    expect(num(windowSum(s, "ownTransfers", START, END))).toBe(0);
  });

  it("with the link neither leg is a flow, the money stays in the value, and the difference is FX", () => {
    const s = buildScopeSeries(scopeRows(), new Map(), [TRANSFER]);
    expect(num(windowSum(s, "grossIn", START, END))).toBe(2000);
    expect(num(windowSum(s, "grossOut", START, END))).toBe(0);
    expect(numbers(s.flow)).toEqual([2000, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(s.flowDays).toEqual([0]);
    expect(numbers(s.total)).toEqual([2000, 2000, 2000, 2000, 2000, 2020, 2020, 2020, 2020, 2020]);
    expect(numbers(s.cash)).toEqual(numbers(s.total));
    expect(numbers(s.fx)).toEqual([0, 0, 0, 0, 0, 20, 0, 0, 0, 0]);
    expect(num(windowSum(s, "ownTransfers", START, END))).toBe(700);
    expect(num(windowSum(s, "ownTransfers", day(4), END))).toBe(0);
    // Net flows still equal gross deposits less gross withdrawals.
    expect(windowSum(s, "flow", START, END).eq(windowSum(s, "grossIn", START, END).minus(windowSum(s, "grossOut", START, END)))).toBe(true);
  });

  it("keeps the gain: the closing value less the flows moves only by what the money gained on the way", () => {
    const plain = buildScopeSeries(scopeRows());
    const linked = buildScopeSeries(scopeRows(), new Map(), [TRANSFER]);
    const gain = (s: typeof plain) => num(s.total[DAYS - 1].minus(windowSum(s, "flow", START, END)));
    expect(gain(plain)).toBe(0); // 2,020 − (2,000 − 700 + 720)
    expect(gain(linked)).toBe(20); // 2,020 − 2,000: the pound's fall, now an FX effect
    expect(num(windowSum(linked, "fx", START, END))).toBe(20);
  });

  it("a same-currency transfer on one day changes only the gross figures", () => {
    const sameDay: ScopeTransfer = { ...TRANSFER, outDate: day(3), inDate: day(3), outValue: D(700), inValue: D(700) };
    const rows = scopeRows();
    // Move B's arrival to day 3 at 700.
    rows[3] = { ...rows[3], total: "2000", cash: "2000", flow: "0", gross_in: "700", gross_out: "700" };
    rows[4] = { ...rows[4], total: "2000", cash: "2000" };
    rows[5] = { ...rows[5], total: "2000", cash: "2000", flow: "0", gross_in: "0" };
    for (let i = 6; i < DAYS; i++) rows[i] = { ...rows[i], total: "2000", cash: "2000" };
    const plain = buildScopeSeries(rows.map((r) => ({ ...r })));
    const linked = buildScopeSeries(rows, new Map(), [sameDay]);
    expect(numbers(linked.total)).toEqual(numbers(plain.total));
    expect(numbers(linked.flow)).toEqual(numbers(plain.flow));
    expect(numbers(linked.fx)).toEqual(numbers(plain.fx));
    expect(num(windowSum(plain, "grossIn", START, END))).toBe(2700);
    expect(num(windowSum(linked, "grossIn", START, END))).toBe(2000);
    expect(num(windowSum(linked, "grossOut", START, END))).toBe(0);
  });

  it("when a broker dates the arrival first, the money counted twice comes off until it has left", () => {
    // B shows 720 from day 2; A still holds its 700 until day 3.
    const rows = scopeRows();
    rows[2] = { ...rows[2], total: "2720", cash: "2720", flow: "720", gross_in: "720" };
    rows[3] = { ...rows[3], total: "2020", cash: "2020" };
    rows[4] = { ...rows[4], total: "2020", cash: "2020" };
    rows[5] = { ...rows[5], flow: "0", gross_in: "0" };
    const early: ScopeTransfer = { ...TRANSFER, inDate: day(2) };
    const s = buildScopeSeries(rows, new Map(), [early]);
    expect(numbers(s.total)).toEqual([2000, 2000, 2000, 2020, 2020, 2020, 2020, 2020, 2020, 2020]);
    expect(numbers(s.flow)).toEqual([2000, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(numbers(s.fx)).toEqual([0, 0, 0, 20, 0, 0, 0, 0, 0, 0]);
  });

  it("removes the dip from the time-weighted return and leaves the money-weighted return's flows as one deposit", () => {
    const linked = buildScopeSeries(scopeRows(), new Map(), [TRANSFER]);
    // One deposit of 2,000 growing to 2,020 over the window.
    expect(scopeTwr(linked, START, END).value).toBeCloseTo(0.01, 10);
    expect(scopeMwr(linked, START, END).value).toBeCloseTo(0.01, 6);
  });

  it("feeds dayFactor's timing: unlinked, the legs are a withdrawal at the day's end and a deposit at its start; linked, neither is a flow", () => {
    const plain = buildScopeSeries(scopeRows());
    // Day 3: (1,300 + 700) / 2,000; day 5: 2,020 / (1,300 + 720). The pound's fall is lost in the flows.
    expect(scopeTwr(plain, START, END).value).toBeCloseTo(0, 10);
    // When a broker dates the arrival first the linked series still holds one deposit growing by the FX effect.
    const rows = scopeRows();
    rows[2] = { ...rows[2], total: "2720", cash: "2720", flow: "720", gross_in: "720" };
    rows[3] = { ...rows[3], total: "2020", cash: "2020" };
    rows[4] = { ...rows[4], total: "2020", cash: "2020" };
    rows[5] = { ...rows[5], flow: "0", gross_in: "0" };
    const early = buildScopeSeries(rows, new Map(), [{ ...TRANSFER, inDate: day(2) }]);
    expect(scopeTwr(early, START, END).value).toBeCloseTo(0.01, 10);
  });

  it("an account emptied by a transfer out is not a total loss on the day it leaves", () => {
    // Account A alone sends everything it holds; the money is out at the end of the day.
    const emptied: Day[] = Array.from({ length: DAYS }, (_, i) => ({ total: i < 3 ? 2000 : 0, flow: i === 0 ? 2000 : i === 3 ? -2000 : 0 }));
    const alone = combineAccountSeries([account("a", emptied, [{ ...TRANSFER, outValue: D(2000), inValue: D(2000) }])]);
    expect(numbers(alone.flow)).toEqual([2000, 0, 0, -2000, 0, 0, 0, 0, 0, 0]);
    expect(scopeTwr(alone, START, END).value).toBeCloseTo(0, 10);
  });

  it("names the transfer in a window that holds only one of its ends", () => {
    const s = buildScopeSeries(scopeRows(), new Map(), [TRANSFER]);
    // It left on day 3 and landed on day 5.
    expect(num(windowOwnTransfers(s, START, END))).toBe(720);
    expect(num(windowOwnTransfers(s, START, day(4)))).toBe(700); // left inside, not yet landed
    expect(num(windowOwnTransfers(s, day(4), END))).toBe(720); // landed inside, left before
    expect(num(windowOwnTransfers(s, day(6), END))).toBe(0);
    // A window that ends while the money travels still holds it in its closing value.
    expect(num(s.total[4])).toBe(2000);
    expect(num(windowSum(s, "grossIn", day(4), END))).toBe(0);
  });

  it("several transfers on one day add up, beside a deposit from outside", () => {
    const rows = scopeRows();
    // Day 5: B also receives 90 from outside, and a second 50 that A sent the same day.
    rows[5] = { ...rows[5], total: "2110", cash: "2110", flow: "810", gross_in: "860", gross_out: "50" };
    for (let i = 6; i < DAYS; i++) rows[i] = { ...rows[i], total: "2110", cash: "2110" };
    const second: ScopeTransfer = { outAccountId: "a", outDate: day(5), outValue: D(50), inAccountId: "b", inDate: day(5), inValue: D(50) };
    const s = buildScopeSeries(rows, new Map(), [TRANSFER, second]);
    expect(num(s.grossIn[5])).toBe(90);
    expect(num(s.grossOut[5])).toBe(0);
    expect(num(s.flow[5])).toBe(90);
    expect(num(s.fx[5])).toBe(20);
    expect(s.grossIn.every((v) => !v.isNegative()) && s.grossOut.every((v) => !v.isNegative())).toBe(true);
  });

  it("combined account series: the pair is dropped for the two together and kept for each alone", () => {
    const a = account("a", A, [TRANSFER]);
    const b = account("b", B, []);
    const both = combineAccountSeries([a, b]);
    expect(numbers(both.flow)).toEqual([2000, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(numbers(both.total)).toEqual([2000, 2000, 2000, 2000, 2000, 2020, 2020, 2020, 2020, 2020]);
    // The order of the accounts does not matter.
    expect(numbers(combineAccountSeries([account("b", B, []), account("a", A, [TRANSFER])]).flow)).toEqual(numbers(both.flow));
    expect(numbers(combineAccountSeries([a]).flow)).toEqual([2000, 0, 0, -700, 0, 0, 0, 0, 0, 0]);
    expect(numbers(combineAccountSeries([b]).flow)).toEqual([0, 0, 0, 0, 0, 720, 0, 0, 0, 0]);
    // With a third account that is not the other end, A's transfer is still money out.
    const c = account("c", B.map(() => ({ total: 0, flow: 0 })), []);
    expect(numbers(combineAccountSeries([a, c]).flow)).toEqual([2000, 0, 0, -700, 0, 0, 0, 0, 0, 0]);
    // The combined rows carry no gross legs or FX effect, and the pair leaves them at zero.
    for (const column of [both.grossIn, both.grossOut, both.fx, both.ownTransfers, both.ownTransfersIn]) {
      expect(column.every((v) => v.isZero())).toBe(true);
    }
  });

  it("combined account series: foreign money a broker dates as arrived before it left", () => {
    // B shows 720 from day 2; A sends its 700 on day 3.
    const early: ScopeTransfer = { ...TRANSFER, inDate: day(2) };
    const bEarly: Day[] = Array.from({ length: DAYS }, (_, i) => ({ total: i < 2 ? 0 : 720, flow: i === 2 ? 720 : 0 }));
    const both = combineAccountSeries([account("a", A, [early]), account("b", bEarly, [])]);
    expect(numbers(both.flow)).toEqual([2000, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(numbers(both.total)).toEqual([2000, 2000, 2000, 2020, 2020, 2020, 2020, 2020, 2020, 2020]);
  });
});
