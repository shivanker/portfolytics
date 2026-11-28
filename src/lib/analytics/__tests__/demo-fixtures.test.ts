import { describe, expect, it } from "vitest";
import { D, Decimal } from "@/lib/decimal";
import {
  demoClosedHoldingDetail,
  demoDiversification as diversification,
  demoEstimatedHoldingDetail,
  demoFilters as filters,
  demoHoldingDetail as detail,
  demoHoldingDetailFor,
  demoHoldingsFor,
  demoOverTime,
  demoOverview as overview,
  demoPerformance as performance,
  demoTrust as trust
} from "@/lib/analytics/fixtures/demo";
import { DIMENSIONS, PRICE_SOURCES, type PeriodRow } from "@/lib/analytics/types";

const sum = (values: Array<string | Decimal>) => values.reduce<Decimal>((s, v) => s.plus(D(v)), new Decimal(0));
const eq = (a: string | Decimal, b: string | Decimal) => expect(D(a).toFixed(2)).toBe(D(b).toFixed(2));
const close = (a: number, b: number, tolerance: number) => expect(Math.abs(a - b)).toBeLessThanOrEqual(tolerance);

describe("demo overview", () => {
  const h = overview.headline;

  it("headline figures tie out", () => {
    eq(h.value, D(h.securitiesValue).plus(h.cashValue));
    eq(h.netFlows, D(h.grossDeposits).minus(h.grossWithdrawals));
    eq(h.periodGain, D(h.value).minus(h.opening).minus(h.netFlows));
    eq(h.gainAllTime, D(h.value).minus(h.netInvested));
    eq(h.netInvested, D(h.lifetimeDeposits).minus(h.lifetimeWithdrawals));
    close(h.gainOnCapital!, Number(D(h.periodGain).div(D(h.opening).plus(h.grossDeposits))), 1e-6);
    close(h.timing.effect!, h.irr.value! - h.twr.value!, 1e-6);
    expect(h.benchmark?.aheadBy).toBe(D(h.value).minus(h.benchmark!.shadowValue!).toFixed(2));
    close(h.benchmark!.irrGap!, h.irr.value! - h.benchmark!.irr.value!, 1e-6);
  });

  it("the waterfall adds up exactly", () => {
    const w = overview.waterfall;
    eq(D(w.opening).plus(w.netDeposits).plus(w.marketGain).plus(w.fxEffect).plus(w.income).minus(w.fees), w.closing);
    eq(w.closing, h.value);
    eq(w.netDeposits, h.netFlows);
  });

  it("growth points: value = reference + period gain, ending at the headline", () => {
    for (const point of overview.growth.points) {
      close(point.value!, point.reference! + point.periodGain!, 0.011);
      close(point.value!, point.netInvested! + point.gain!, 0.011);
    }
    const last = overview.growth.points.at(-1)!;
    expect(last.date).toBe(overview.query.period.end);
    close(last.value!, Number(h.value), 0.005);
    close(last.netInvested!, Number(h.netInvested), 0.005);
    close(last.shadow!, Number(h.benchmark!.shadowValue), 0.005);
    expect(overview.growth.points[0].twrIndex).toBeGreaterThan(0);
  });

  it("flow markers carry every deposit and withdrawal", () => {
    eq(sum(overview.growth.flows.filter((f) => f.kind === "DEPOSIT").map((f) => f.amountBase)), h.grossDeposits);
    eq(sum(overview.growth.flows.filter((f) => f.kind === "WITHDRAWAL").map((f) => f.amountBase)), h.grossWithdrawals);
  });

  it("allocation slices sum to the portfolio", () => {
    for (const slices of [overview.allocation, overview.instrumentTypes]) {
      eq(sum(slices.map((s) => s.value)), h.value);
      close(slices.reduce((s, x) => s + x.weight, 0), 1, 1e-5);
    }
  });

  it("movers rank by signed contribution, which is realised + Δ unrealised + income", () => {
    const { top, bottom } = overview.movers;
    expect(top.length).toBeGreaterThanOrEqual(2);
    expect(bottom.length).toBeGreaterThanOrEqual(2);
    for (const row of [...top, ...bottom]) eq(row.contribution, D(row.realised).plus(row.unrealisedChange).plus(row.income));
    expect(top.every((r, i) => D(r.contribution).gt(0) && (i === 0 || D(top[i - 1].contribution).gte(r.contribution)))).toBe(true);
    expect(bottom.every((r, i) => D(r.contribution).lt(0) && (i === 0 || D(bottom[i - 1].contribution).lte(r.contribution)))).toBe(true);
    expect(bottom.some((r) => !r.isOpen)).toBe(true);
  });
});

describe("demo performance", () => {
  it("attribution ties to the period gain", () => {
    const a = performance.attribution;
    eq(D(a.holdings).plus(a.cashInterest).plus(a.cashFx).minus(a.accountFees).plus(a.other), a.total);
    eq(a.total, overview.headline.periodGain);
    eq(a.holdings, sum(performance.holdings.map((r) => r.contribution)));
  });

  it("holding rows are internally consistent", () => {
    for (const r of performance.holdings) {
      eq(r.total, D(r.realised).plus(r.unrealisedChange).plus(r.income));
      eq(r.total, r.contribution);
      eq(r.unrealisedChange, D(r.unrealised).minus(r.unrealisedStart));
      eq(r.capitalDeployed, D(r.openingValue).plus(r.purchaseOutlay));
      expect(r.lastDate >= r.firstDate).toBe(true);
    }
    expect(performance.holdings.some((r) => !r.isOpen)).toBe(true);
  });

  function checkRow(row: PeriodRow) {
    eq(row.gain, D(row.closing).minus(row.opening).minus(row.deposits).plus(row.withdrawals));
  }

  it("period table: years chain, and months sum to their year", () => {
    const years = [...performance.periodTable].reverse();
    eq(years[0].opening, "0");
    eq(years.at(-1)!.closing, overview.headline.value);
    years.forEach((year, i) => {
      checkRow(year);
      if (i > 0) eq(year.opening, years[i - 1].closing);
      const months = [...(year.children ?? [])].reverse();
      expect(months.length).toBeGreaterThan(0);
      eq(months[0].opening, year.opening);
      eq(months.at(-1)!.closing, year.closing);
      months.forEach((m, j) => {
        checkRow(m);
        if (j > 0) eq(m.opening, months[j - 1].closing);
      });
      for (const key of ["deposits", "withdrawals", "gain", "income", "fees"] as const) eq(sum(months.map((m) => m[key])), year[key]);
      expect(months.reduce((s, m) => s + m.flowCount, 0)).toBe(year.flowCount);
    });
    eq(sum(years.map((y) => y.deposits)), overview.headline.grossDeposits);
    eq(sum(years.map((y) => y.income)), overview.waterfall.income);
    eq(sum(years.map((y) => y.fees)), overview.waterfall.fees);
  });

  it("monthly cells match the period table", () => {
    const months = performance.periodTable.flatMap((y) => y.children ?? []);
    expect(performance.monthly).toHaveLength(months.length);
    for (const cell of performance.monthly) {
      const row = months.find((m) => m.start === cell.start)!;
      expect(row.end).toBe(cell.end);
      eq(cell.opening, row.opening);
      eq(cell.closing, row.closing);
      eq(cell.netFlows, D(row.deposits).minus(row.withdrawals));
      expect(cell.mwr).toBe(row.irr.value);
      expect(row.irr.annualised).toBe(false);
    }
    expect(performance.monthly[0].partial).toBe(true);
    expect(performance.monthly.at(-1)!.partial).toBe(true);
  });

  it("contribution buckets sum to gross flows at both granularities", () => {
    for (const buckets of [performance.contributions.monthly, performance.contributions.yearly]) {
      eq(sum(buckets.map((b) => b.deposits)), overview.headline.grossDeposits);
      eq(sum(buckets.map((b) => b.withdrawals)), overview.headline.grossWithdrawals);
      for (const b of buckets) eq(b.net, D(b.deposits).minus(b.withdrawals));
    }
  });

  it("accounts sum to the portfolio", () => {
    eq(sum(performance.byAccount.map((a) => a.value)), overview.headline.value);
    eq(sum(performance.byAccount.map((a) => a.netInvested)), overview.headline.netInvested);
    eq(sum(performance.byAccount.map((a) => a.gain)), overview.headline.gainAllTime);
    expect(performance.byAccount.some((a) => a.archived)).toBe(true);
  });

  it("the duel, timing, and drawdown agree with the overview", () => {
    const duel = performance.benchmarkDuel!;
    eq(duel.actualFinal, overview.headline.value);
    eq(duel.aheadBy!, D(duel.actualFinal).minus(duel.shadowFinal!));
    expect(duel.points).toHaveLength(overview.growth.points.length);
    expect(performance.timing.effect).toBe(overview.headline.timing.effect);
    const max = performance.drawdown.max!;
    expect(max.depth).toBeLessThan(0);
    expect(max.peak < max.trough).toBe(true);
    expect(performance.drawdown.series.every((p) => p.drawdown! <= 0 && p.peakDate <= p.date)).toBe(true);
  });

  it("rolling IRR is blank until a full year exists", () => {
    const first = performance.rollingIrr[0];
    expect(first.irr12m).toBeNull();
    expect(first.sinceInceptionAnnualised).toBe(false);
    const withYear = performance.rollingIrr.find((r) => r.irr12m !== null)!;
    expect(withYear.windowStart! >= overview.query.period.start).toBe(true);
    expect(performance.rollingIrr.at(-1)!.date).toBe(overview.query.period.end);
  });
});

describe("demo holdings", () => {
  const all = demoHoldingsFor("ALL");
  const open = demoHoldingsFor("OPEN");
  const summary = open.summary;

  it("open rows plus cash make the portfolio, and weights sum to 1", () => {
    eq(D(sum(open.rows.map((r) => r.value))).plus(summary.cashValue), summary.totalValue);
    eq(summary.totalValue, overview.headline.value);
    eq(summary.securitiesValue, overview.headline.securitiesValue);
    close(open.rows.reduce((s, r) => s + (r.weight ?? 0), 0) + summary.cashWeight!, 1, 1e-5);
    eq(sum(summary.cash.map((c) => c.value!)), summary.cashValue);
  });

  it("counts and filters agree", () => {
    expect(summary.openCount).toBe(open.rows.length);
    expect(summary.closedCount).toBe(demoHoldingsFor("CLOSED").rows.length);
    expect(all.rows).toHaveLength(summary.openCount + summary.closedCount);
  });

  it("row identities hold, closed rows are zeroed", () => {
    for (const r of all.rows) {
      eq(r.unrealised, D(r.value).minus(r.costBasis));
      eq(r.totalReturn, D(r.realised).plus(r.unrealised).plus(r.income));
      expect(r.key).toBe(`${r.accountId}:${r.instrumentId}`);
      if (!r.isOpen) {
        expect(r.quantity).toBe("0");
        eq(r.value, "0");
        expect(r.weight).toBe(0);
        expect(r.averageCost).toBeNull();
        expect(r.unrealisedPct).toBeNull();
        expect(r.lastDisposed).not.toBeNull();
      } else {
        expect(D(r.averageCost!).mul(r.quantity).minus(r.costBasis).abs().lte("0.01")).toBe(true);
      }
    }
  });

  it("covers an estimated price, a delisted dash, and one instrument in two accounts", () => {
    expect(open.rows.some((r) => r.priceSource !== "MARKET")).toBe(true);
    expect(all.rows.some((r) => r.sparkline === null)).toBe(true);
    const counts = new Map<string, number>();
    for (const r of open.rows) counts.set(r.instrumentId, (counts.get(r.instrumentId) ?? 0) + 1);
    expect([...counts.values()].some((n) => n > 1)).toBe(true);
    expect(open.rows.length).toBeGreaterThanOrEqual(20);
  });
});

describe("demo diversification", () => {
  it("every dimension's slices and members sum to the portfolio", () => {
    for (const dimension of DIMENSIONS) {
      const slices = diversification.breakdowns[dimension];
      expect(slices.length).toBeGreaterThan(0);
      eq(sum(slices.map((s) => s.value)), diversification.total);
      close(slices.reduce((s, x) => s + x.weight, 0), 1, 1e-5);
      for (const slice of slices) {
        expect(slice.dimension).toBe(dimension);
        eq(sum(slice.members.map((m) => m.value)), slice.value);
        expect(slice.periodReturn === null).toBe(slice.isCash);
      }
    }
    expect(diversification.unclassifiedWeight.sector).toBeGreaterThan(0);
  });

  it("treemap and concentration agree with the breakdowns", () => {
    eq(sum(diversification.treemap.map((n) => n.value)), diversification.total);
    const c = diversification.concentration;
    expect(c.top1).toBe(c.largest[0].weight);
    expect(c.top1 <= c.top5 && c.top5 <= c.top10).toBe(true);
    close(c.singleStockWeight + c.fundWeight + c.cashWeight, 1, 1e-5);
    expect(c.overThreshold.every((x) => x.weight > c.threshold)).toBe(true);
    expect(c.instrumentCount).toBe(diversification.breakdowns.holding.filter((s) => !s.isCash).length);
    eq(c.portfolioValue, diversification.total);
    eq(D(c.investedSecuritiesValue).plus(diversification.cashValue), diversification.total);
  });

  it("allocation over time closes every complete stack, in any dimension", () => {
    for (const dimension of ["sector", "currency", "account"] as const) {
      const overTime = dimension === "sector" ? diversification.overTime : demoOverTime(dimension);
      expect(overTime.dimension).toBe(dimension);
      const keys = new Set(overTime.buckets.map((b) => b.bucket));
      for (const point of overTime.points) {
        if (!point.complete) continue;
        eq(sum(Object.values(point.values)), point.total);
        close(Object.values(point.weights).reduce((s, w) => s + w, 0), 1, 1e-5);
        for (const key of Object.keys(point.values)) expect(keys.has(key)).toBe(true);
      }
      eq(overTime.points.at(-1)!.total, diversification.total);
    }
  });

  it("the classification editor shows overrides and their supplied values", () => {
    const overridden = diversification.classifications.filter((r) => r.override);
    expect(overridden.length).toBeGreaterThan(0);
    for (const row of overridden) {
      for (const [field, value] of Object.entries(row.override!)) {
        expect(row.resolved[field as keyof typeof row.resolved]).toEqual({ value, source: "user" });
        expect(row.supplied[field as keyof typeof row.supplied].source).not.toBe("user");
      }
    }
    expect(diversification.classificationOptions.sector.some((o) => o.value === "UNCLASSIFIED")).toBe(true);
  });
});

describe("demo trust, filters, and holding detail", () => {
  it("coverage sums to the securities value", () => {
    const c = trust.coverage;
    eq(sum(PRICE_SOURCES.map((s) => c.bySource[s])), c.securitiesValue);
    eq(D(c.marketValue).plus(c.estimatedValue), c.securitiesValue);
    eq(c.cashValue, overview.headline.cashValue);
    expect(c.estimated.length).toBeGreaterThan(0);
    expect(trust.issues.length).toBeGreaterThan(0);
    expect(trust.accounts.some((a) => a.reconciliation === "NONE") && trust.accounts.some((a) => a.reconciliation === "MATCHED")).toBe(true);
  });

  it("filters list every account, archived ones included", () => {
    expect(filters.accounts.map((a) => a.id).sort()).toEqual(overview.query.accountIds);
    expect(filters.accounts.some((a) => a.archived)).toBe(true);
    expect(filters.benchmarks.filter((b) => b.isDefault)).toHaveLength(1);
  });

  it("holding detail ties to the register", () => {
    const rows = demoHoldingsFor("ALL").rows.filter((r) => r.instrumentId === detail.instrument.id);
    eq(detail.summary.value, sum(rows.map((r) => r.value)));
    expect(D(detail.summary.quantity).eq(sum(rows.map((r) => r.quantity)))).toBe(true);
    eq(detail.summary.unrealised, D(detail.summary.value).minus(detail.summary.costBasis));
    expect(detail.splits).toEqual([{ date: "2024-06-10", ratio: 10, source: "both" }]);
    expect(detail.priceSeries.find((p) => p.date < "2024-06-10")!.splitFactor).toBe(10);
    expect(detail.priceSeries.at(-1)!.splitFactor).toBe(1);
    expect(detail.transactions.some((t) => t.type === "SPLIT")).toBe(true);
    expect(detail.transactions[0].date >= detail.transactions.at(-1)!.date).toBe(true);
    expect(detail.irrFlows.at(-1)).toEqual({ date: overview.query.period.end, amount: detail.summary.value, kind: "TERMINAL" });
  });

  it("detail variants cover estimated and closed positions, and unknown ids are null", () => {
    expect(demoEstimatedHoldingDetail.summary.lastPrice?.source).toBe("TRADE_CARRIED");
    expect(demoEstimatedHoldingDetail.summary.irr.annualised).toBe(false);
    expect(demoClosedHoldingDetail.summary.status).toBe("CLOSED");
    expect(demoClosedHoldingDetail.summary.lastDate).not.toBeNull();
    expect(demoHoldingDetailFor("no-such-instrument")).toBeNull();
    expect(demoHoldingDetailFor(detail.instrument.id, "demo-acc-pension")).toBeNull();
  });
});
