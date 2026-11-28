/**
 * Wall-clock budgets for market-data work that runs inside a request (the cron route and the
 * post-import backfill). A budgeted run checks `hasTimeFor` before starting each unit of
 * provider work (one listing fetch, one instrument resolution, the FX pass) and stops cleanly
 * when less than `reserveMs` remains, so a unit that starts can usually finish inside the
 * caller's time limit. Work that did not start stays due and the next run picks it up.
 *
 * A unit is never interrupted once started: a slow provider can still overrun the budget by
 * up to one unit, which is why callers keep the budget well inside their platform limit.
 */
export type TimeBudget = {
  /** Epoch milliseconds after which no new unit starts. */
  readonly deadline: number;
  /** A new unit starts only while at least this much time remains. */
  readonly reserveMs: number;
  readonly now: () => number;
};

export function timeBudget(budgetMs: number, options: { reserveMs?: number; now?: () => number } = {}): TimeBudget {
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) throw new Error("A time budget must be a positive number of milliseconds");
  const now = options.now ?? Date.now;
  return { deadline: now() + budgetMs, reserveMs: Math.max(0, options.reserveMs ?? 0), now };
}

/** Whether another unit of work may start. An absent budget never runs out (scripts). */
export function hasTimeFor(budget: TimeBudget | undefined): boolean {
  if (!budget) return true;
  return budget.deadline - budget.now() > budget.reserveMs;
}
