/**
 * Cash-flow-matched benchmark ("shadow portfolio"), TECH_PLAN 5.7 and DESIGN_SPEC "Shadow".
 *
 * The opening value buys fractional units of the proxy at the close of start − 1; each
 * external flow buys or sells units at the close of its own date (the preceding available
 * close on a market holiday). A withdrawal larger than the shadow's value sells everything
 * and is counted in `clampedWithdrawals`. No synthetic dividends, fees, or spare cash.
 *
 * When the proxy's history starts after start − 1, the comparison starts the day after its
 * first close (`coverageStart`) and is seeded with the actual portfolio value at that close
 * (`valueAt`), so it stays a like-for-like replay of the same pounds.
 */
import { addDays } from "@/lib/analytics/dates";
import { toStatFloat } from "@/lib/analytics/math/boundary";
import type { CashFlow } from "@/lib/analytics/math/xirr";
import type { LocalDate } from "@/lib/analytics/types";
import { Decimal } from "@/lib/decimal";

export type ShadowResult = {
  points: Array<{ date: LocalDate; value: Decimal }>; // coverageStart − 1 .. end
  final: Decimal;
  units: Decimal;
  clampedWithdrawals: number;
  coverageStart: LocalDate;
  openingSeed: Decimal;
  /** The flows actually applied (+ in): a clamped withdrawal is the value it could sell. */
  appliedFlows: Array<{ date: LocalDate; amount: Decimal }>;
  firstQuoteDate: LocalDate;
};

type Close = { date: LocalDate; close: Decimal };

/** Carry-forward lookup over ascending closes. */
function closeLookup(benchmark: Close[]): (d: LocalDate) => Decimal | null {
  const sorted = [...benchmark].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return (d) => {
    let lo = 0;
    let hi = sorted.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid].date <= d) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found >= 0 ? sorted[found].close : null;
  };
}

/** Returns null when the proxy has no usable close inside the window. */
export function shadowPortfolio(params: {
  flows: Array<{ date: LocalDate; amount: Decimal }>; // external flows in base (+ in)
  benchmark: Close[]; // daily closes in base; carried forward over gaps
  openingValue: Decimal;
  start: LocalDate;
  end: LocalDate;
  /** Actual portfolio value at a close, used to seed a late-starting comparison. */
  valueAt?: (date: LocalDate) => Decimal;
}): ShadowResult | null {
  const { start, end } = params;
  const usable = params.benchmark.filter((b) => b.close.gt(0));
  if (usable.length === 0) return null;
  const closeOn = closeLookup(usable);
  const firstQuoteDate = usable.reduce((min, b) => (b.date < min ? b.date : min), usable[0].date);

  const openingDate = addDays(start, -1);
  let coverageStart = start;
  let openingSeed = params.openingValue;
  if (closeOn(openingDate) === null) {
    coverageStart = addDays(firstQuoteDate, 1);
    if (coverageStart > end) return null;
    openingSeed = params.valueAt ? params.valueAt(firstQuoteDate) : params.openingValue;
  }
  const seedDate = addDays(coverageStart, -1);
  const seedClose = closeOn(seedDate) as Decimal;

  const flowByDate = new Map<LocalDate, Decimal>();
  for (const f of params.flows) {
    if (f.date < coverageStart || f.date > end || f.amount.isZero()) continue;
    flowByDate.set(f.date, (flowByDate.get(f.date) ?? new Decimal(0)).plus(f.amount));
  }

  let units = openingSeed.div(seedClose);
  let clampedWithdrawals = 0;
  const appliedFlows: ShadowResult["appliedFlows"] = [];
  const points: ShadowResult["points"] = [{ date: seedDate, value: openingSeed }];
  for (let d = coverageStart; d <= end; d = addDays(d, 1)) {
    const close = closeOn(d) as Decimal;
    const flow = flowByDate.get(d);
    if (flow) {
      const after = units.plus(flow.div(close));
      if (after.lt(0)) {
        appliedFlows.push({ date: d, amount: units.mul(close).neg() });
        units = new Decimal(0);
        clampedWithdrawals += 1;
      } else {
        appliedFlows.push({ date: d, amount: flow });
        units = after;
      }
    }
    points.push({ date: d, value: units.mul(close) });
  }
  const final = units.mul(closeOn(end) as Decimal);
  return { points, final, units, clampedWithdrawals, coverageStart, openingSeed, appliedFlows, firstQuoteDate };
}

/** The shadow's XIRR flows: the seed paid in, the applied flows, the final value out. */
export function shadowCashFlows(result: ShadowResult, end: LocalDate): CashFlow[] {
  const flows: CashFlow[] = [];
  if (!result.openingSeed.isZero()) flows.push({ date: addDays(result.coverageStart, -1), amount: -toStatFloat(result.openingSeed) });
  for (const f of result.appliedFlows) flows.push({ date: f.date, amount: -toStatFloat(f.amount) });
  flows.push({ date: end, amount: toStatFloat(result.final) });
  return flows;
}
