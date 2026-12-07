/**
 * Performance DTO variants for the shared-behaviour states (DESIGN_SPEC "Behaviour shared by
 * every figure"), derived from the demo fixture so the demo ledger itself stays untouched.
 * Synthetic values only.
 */
import { demoPerformance, demoQuery } from "@/lib/analytics/fixtures/demo";
import type { PerformanceData, ReturnFigure, SectionError } from "@/lib/analytics/types";

export function returnFigure(value: number | null, options: Partial<ReturnFigure> = {}): ReturnFigure {
  return {
    value,
    annualised: false,
    basis: "MWR",
    status: value === null ? "INSUFFICIENT_DATA" : "OK",
    window: value === null ? null : { start: "2026-11-01", end: "2026-11-20", days: 20 },
    estimated: false,
    ...options
  };
}

export function sectionErrors(sections: string[]): SectionError[] {
  return sections.map((section) => ({ section, message: `The ${section} section could not be computed.`, lastSuccessfulAt: "2026-11-19T06:00:00.000Z" }));
}

/** Every section failed. */
export const demoPerformanceAllErrors: PerformanceData = {
  ...demoPerformance,
  errors: sectionErrors(["timing", "benchmarkDuel", "calendarYears", "rollingIrr", "monthly", "periodTable", "contributions", "drawdown", "holdings", "attribution", "byAccount"])
};

/** No benchmark selected: the duel is null and calendar years carry no shadow. */
export const demoPerformanceNoBenchmark: PerformanceData = {
  ...demoPerformance,
  query: { ...demoQuery, benchmark: null },
  benchmarkDuel: null,
  calendarYears: demoPerformance.calendarYears.map((y) => ({ ...y, benchmarkReturn: null, benchmarkShadowIrr: null }))
};

const duel = demoPerformance.benchmarkDuel!;

/** The proxy has no usable history for the window: the shadow path, gap and IRR are hidden. */
export const demoPerformanceBenchmarkUnavailable: PerformanceData = {
  ...demoPerformance,
  benchmarkDuel: {
    ...duel,
    coverage: { status: "UNAVAILABLE", reason: "STARTS_AFTER_PERIOD_START", firstQuoteDate: "2027-01-04", coverageStart: null, clampedWithdrawals: 0, live: null },
    points: duel.points.map((p) => ({ ...p, shadow: null })),
    shadowFinal: null,
    aheadBy: null,
    shadowIrr: returnFigure(null, { status: "NO_BENCHMARK" }),
    irrGap: null,
    matchedIrr: null,
    matchedNetFlows: null
  },
  calendarYears: demoPerformance.calendarYears.map((y) => ({ ...y, benchmarkShadowIrr: returnFigure(null, { status: "NO_BENCHMARK" }) }))
};

/**
 * The proxy starts after the window starts: the comparison begins later, with the portfolio
 * IRR measured on the same shorter window (synthetic rates; the gap is their difference).
 */
const PARTIAL_MATCHED: ReturnFigure = { ...duel.actualIrr, value: 0.1523, window: { start: "2021-03-02", end: duel.actualIrr.window!.end, days: 2090 } };
export const demoPerformanceBenchmarkPartial: PerformanceData = {
  ...demoPerformance,
  benchmarkDuel: {
    ...duel,
    coverage: { status: "PARTIAL", reason: "STARTS_AFTER_PERIOD_START", firstQuoteDate: "2021-03-01", coverageStart: "2021-03-02", clampedWithdrawals: 1, live: null },
    points: duel.points.map((p) => (p.date < "2021-03-01" ? { ...p, shadow: null } : p)),
    matchedIrr: PARTIAL_MATCHED,
    irrGap: PARTIAL_MATCHED.value! - duel.shadowIrr.value!,
    matchedNetFlows: "250000.00"
  }
};

const shortWindow = { start: "2026-11-01", end: "2026-11-20", days: 20 };
const holding = demoPerformance.holdings.find((h) => h.isOpen)!;
const account = demoPerformance.byAccount[0];

/**
 * A 20-day window with one holding and one account: one partial month, period returns, no
 * rolling year yet, one drawdown point, an undefined account IRR and an undefined timing.
 */
export const demoPerformanceShortWindow: PerformanceData = {
  ...demoPerformance,
  query: {
    ...demoQuery,
    accountIds: [account.accountId],
    scope: { kind: "accounts", value: null, empty: false },
    scopeLabel: account.name,
    period: { ...demoQuery.period, key: "1M", start: shortWindow.start, end: shortWindow.end, days: 20, requestedStart: "2026-10-21", openingDate: "2026-10-31", annualised: false, clampedToInception: false }
  },
  calendarYears: [
    {
      year: 2026,
      start: shortWindow.start,
      end: shortWindow.end,
      partial: true,
      irr: returnFigure(0.0123),
      twr: returnFigure(0.0119, { basis: "TWR" }),
      benchmarkReturn: null,
      benchmarkShadowIrr: returnFigure(null, { status: "NO_BENCHMARK" })
    }
  ],
  rollingIrr: [{ date: shortWindow.end, irr12m: null, windowStart: null, sinceInception: 0.1854, sinceInceptionAnnualised: true }],
  rollingIrrMeta: { inception: "2020-08-17", basisTransitionDate: "2021-08-16" },
  benchmarkDuel: {
    ...demoPerformanceBenchmarkUnavailable.benchmarkDuel!,
    points: [{ date: shortWindow.end, actual: 1234.5, shadow: null }],
    actualFinal: "1234.50"
  },
  flows: [],
  timing: { irr: returnFigure(null, { status: "NO_SIGN_CHANGE" }), twr: returnFigure(0.0119, { basis: "TWR" }), effect: null, comparable: "PERIOD" },
  monthly: [
    {
      year: 2026,
      month: 11,
      start: shortWindow.start,
      end: shortWindow.end,
      partial: true,
      mwr: null,
      twr: 0.0119,
      opening: "1200.00",
      closing: "1234.50",
      netFlows: "0.00",
      estimated: false
    }
  ],
  periodTable: [
    {
      label: "2026 to date",
      start: shortWindow.start,
      end: shortWindow.end,
      partial: true,
      opening: "1200.00",
      deposits: "0.00",
      withdrawals: "0.00",
      flowCount: 0,
      gain: "34.50",
      income: "0.00",
      fees: "0.00",
      closing: "1234.50",
      irr: returnFigure(null, { status: "NO_SIGN_CHANGE" }),
      twr: returnFigure(0.0119, { basis: "TWR" }),
      estimated: false,
      children: [
        {
          label: "Nov 2026",
          start: shortWindow.start,
          end: shortWindow.end,
          partial: true,
          opening: "1200.00",
          deposits: "0.00",
          withdrawals: "0.00",
          flowCount: 0,
          gain: "34.50",
          income: "0.00",
          fees: "0.00",
          closing: "1234.50",
          irr: returnFigure(null, { status: "NO_SIGN_CHANGE" }),
          twr: returnFigure(0.0119, { basis: "TWR" }),
          estimated: false
        }
      ]
    }
  ],
  contributions: {
    monthly: [{ period: "2026-11", start: shortWindow.start, end: shortWindow.end, partial: true, deposits: "0.00", withdrawals: "0.00", net: "0.00", flowCount: 0 }],
    yearly: [{ period: "2026", start: shortWindow.start, end: shortWindow.end, partial: true, deposits: "0.00", withdrawals: "0.00", net: "0.00", flowCount: 0 }],
    defaultGranularity: "MONTH"
  },
  drawdown: { series: [{ date: shortWindow.end, drawdown: 0, wealthIndex: 1, peakDate: shortWindow.end }], max: null, current: 0 },
  holdings: [
    {
      ...holding,
      firstDate: shortWindow.start,
      lastDate: shortWindow.end,
      holdingDays: 20,
      irr: returnFigure(0.0123, { window: shortWindow })
    }
  ],
  attribution: { holdings: "34.50", cashInterest: "0.00", cashFx: "0.00", accountFees: "0.00", other: "0.00", total: "34.50" },
  byAccount: [{ ...account, gain: "34.50", value: "1234.50", irr: returnFigure(null, { status: "NO_SIGN_CHANGE" }), twr: returnFigure(0.0119, { basis: "TWR" }) }],
  errors: []
};

/** Not built yet (`query.run === null`). */
export const demoPerformanceNotBuilt: PerformanceData = { ...demoPerformance, query: { ...demoQuery, run: null } };

/** An explicit selection matching none of the user's accounts. */
export const demoPerformanceEmptyScope: PerformanceData = {
  ...demoPerformance,
  query: { ...demoQuery, accountIds: [], scope: { kind: "accounts", value: null, empty: true }, scopeLabel: "No matching accounts" }
};
