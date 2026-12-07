/**
 * How often a listing or a currency pair is asked for again (WP31, docs/PLAN.md "WP31" design
 * decision 3). Nothing polls: every request follows a user's action, a page opening or a press of
 * the refresh control, and each kind of action has its own minimum gap per listing and per pair,
 * measured from when the listing or pair was last asked for (by anyone).
 */

/** On page open: a user who opens a page expects prices of the last few minutes; it also bounds rebuilds from moving between pages. */
export const LIVE_OPEN_GAP_MS = 5 * 60_000;
/** On a press of refresh: the user asked, and the floor still keeps repeated presses from reaching the provider more than once a minute. */
export const LIVE_MANUAL_GAP_MS = 60_000;

export const REFRESH_TRIGGERS = ["open", "manual"] as const;
export type RefreshTrigger = (typeof REFRESH_TRIGGERS)[number];

/** The minimum gap of a trigger. */
export function liveGapMs(trigger: RefreshTrigger): number {
  return trigger === "manual" ? LIVE_MANUAL_GAP_MS : LIVE_OPEN_GAP_MS;
}

/**
 * Whether a listing or pair is asked for: never asked (null), or asked at least the trigger's gap
 * ago. A time more than a gap in the future (a clock that moved back) counts as due, so a wrong
 * clock cannot silence a listing; a time slightly in the future is another request's claim made a
 * moment ago, and is not due. The claims in `top-up.ts` apply the same rule in SQL.
 */
export function liveDue(lastAskedAt: Date | null, now: Date, trigger: RefreshTrigger): boolean {
  if (lastAskedAt === null) return true;
  const gap = liveGapMs(trigger);
  const elapsed = now.getTime() - lastAskedAt.getTime();
  return elapsed >= gap || elapsed < -gap;
}
