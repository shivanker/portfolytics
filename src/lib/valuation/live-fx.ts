/**
 * The rule for using a live exchange rate (WP31; docs/PLAN.md "WP31", "The rule for using a live
 * rate"). Pure. A live rate converts only on the valuation date, only when it traded on that date
 * in the user's valuation time zone and after the newest daily rate was fixed, and only within a
 * band of that daily rate: a live rate is never a daily rate, and every earlier day is converted
 * exactly as without it.
 */
import { toLocalDate, zonedInstant } from "@/lib/analytics/dates";
import type { LocalDate } from "@/lib/analytics/types";
import { D, type Decimal } from "@/lib/decimal";

export type ValuationLiveRate = { quote: string; rate: Decimal; quotedAt: Date; sessionEnd: Date };

/** A live rate off by more than this ratio either way from the last daily rate is set aside. */
export const LIVE_FX_BAND = 0.9; // kept when 0.9 < live / daily < 1 / 0.9
const BAND_LOW = D(LIVE_FX_BAND);
const BAND_HIGH = D(1).div(LIVE_FX_BAND);
/** The European Central Bank fixes its reference rates at 14:15 Frankfurt time on their date. */
export const ECB_FIXING = { timeZone: "Europe/Berlin", hour: 14, minute: 15 } as const;

export const LIVE_RATE_SET_ASIDE = ["NOT_VALUATION_DATE", "NO_LIVE_RATE", "NOT_TODAY", "NO_DAILY_RATE", "OLDER_THAN_DAILY", "OUT_OF_BAND"] as const;
export type LiveRateSetAside = (typeof LIVE_RATE_SET_ASIDE)[number];
export type LiveRateDecision = { use: true; rate: Decimal } | { use: false; reason: LiveRateSetAside };

/** The instant the daily reference rate of `date` was fixed (14:15 Frankfurt time, summer time included). */
export function ecbFixingInstant(date: LocalDate): Date {
  return zonedInstant(date, ECB_FIXING.hour, ECB_FIXING.minute, ECB_FIXING.timeZone);
}

/**
 * One euro leg on the valuation date: the live rate (units of `quote` per euro) or why the daily
 * rate stays. For a currency C (not EUR) on day D, the first rule that fails is the reason:
 *
 * 1. D is the valuation date (`NOT_VALUATION_DATE`) and C has a live rate (`NO_LIVE_RATE`);
 * 2. it traded on D in the user's valuation time zone (`NOT_TODAY`: Friday evening's rate is not
 *    Saturday's, so a weekend keeps Friday's daily rate carried);
 * 3. C has a daily rate on or before D (`NO_DAILY_RATE`: with nothing to compare, no live rate);
 * 4. it traded after that daily rate's fixing, 14:15 Frankfurt time on its date
 *    (`OLDER_THAN_DAILY`: of the two, the newer is used);
 * 5. it lies strictly within `LIVE_FX_BAND` of that daily rate (`OUT_OF_BAND`).
 */
export function decideLiveRate(input: {
  date: LocalDate;
  valuationDate: LocalDate;
  /** The user's valuation time zone. */
  timeZone: string;
  live: ValuationLiveRate | null;
  /** The newest daily rate of the same currency on or before `date`. */
  daily: { date: LocalDate; rate: Decimal } | null;
}): LiveRateDecision {
  const { live, daily } = input;
  if (input.date !== input.valuationDate) return { use: false, reason: "NOT_VALUATION_DATE" };
  if (!live) return { use: false, reason: "NO_LIVE_RATE" };
  if (toLocalDate(live.quotedAt, input.timeZone) !== input.date) return { use: false, reason: "NOT_TODAY" };
  if (!daily || !daily.rate.gt(0)) return { use: false, reason: "NO_DAILY_RATE" };
  if (live.quotedAt.getTime() <= ecbFixingInstant(daily.date).getTime()) return { use: false, reason: "OLDER_THAN_DAILY" };
  const ratio = live.rate.div(daily.rate);
  if (!ratio.gt(BAND_LOW) || !ratio.lt(BAND_HIGH)) return { use: false, reason: "OUT_OF_BAND" };
  return { use: true, rate: live.rate };
}
