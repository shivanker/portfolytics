/**
 * The analytics URL contract (TECH_PLAN 7.1, BUILD_NOTES ruling 1), shared by the page shell
 * and the services. Pure and client-safe.
 *
 *   accounts=all | <id>,<id> | wrapper:ISA | broker:trading212   (omitted: all accounts)
 *   period=1M|3M|6M|YTD|1Y|3Y|5Y|ALL|CUSTOM                       (omitted or invalid: ALL)
 *   from=YYYY-MM-DD&to=YYYY-MM-DD                                 (only with CUSTOM)
 *   benchmark=<Benchmark.code>                                    (omitted: the user's default)
 *
 * Parsing never widens an explicit account selection: an unusable `accounts` value becomes
 * an empty id list, which the services resolve to the empty-scope state. Dates are checked
 * for shape and order only; `resolvePeriod` (WP3) clamps them to inception and today.
 */
import { isLocalDate } from "@/lib/analytics/dates";
import {
  ACCOUNT_TYPES,
  DEFAULT_PERIOD,
  PERIOD_KEYS,
  type AccountScopeInput,
  type AccountType,
  type AnalyticsQueryInput,
  type PeriodKey
} from "@/lib/analytics/types";

export type SearchParamsRecord = Record<string, string | string[] | undefined>;

const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const BROKER_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const BENCHMARK_CODE_PATTERN = /^[A-Za-z0-9_]{1,40}$/;

function first(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

export function parseAccountScope(raw: string | undefined): AccountScopeInput | undefined {
  if (raw === undefined) return undefined;
  if (raw.toLowerCase() === "all") return "all";
  const none: AccountScopeInput = { accountIds: [] };
  if (raw.startsWith("wrapper:")) {
    const wrapper = raw.slice("wrapper:".length).toUpperCase();
    return (ACCOUNT_TYPES as readonly string[]).includes(wrapper) ? { wrapper: wrapper as AccountType } : none;
  }
  if (raw.startsWith("broker:")) {
    const broker = raw.slice("broker:".length).toLowerCase();
    return BROKER_SLUG_PATTERN.test(broker) ? { broker } : none;
  }
  const ids = raw.split(",").map((id) => id.trim()).filter(Boolean);
  if (ids.length === 0 || ids.some((id) => !ACCOUNT_ID_PATTERN.test(id))) return none;
  return { accountIds: [...new Set(ids)].sort() };
}

export function parseAnalyticsSearchParams(sp: SearchParamsRecord): AnalyticsQueryInput {
  const result: AnalyticsQueryInput = {};

  const accounts = parseAccountScope(first(sp.accounts));
  if (accounts !== undefined) result.accounts = accounts;

  const periodRaw = first(sp.period)?.toUpperCase();
  const period = (PERIOD_KEYS as readonly string[]).includes(periodRaw ?? "") ? (periodRaw as PeriodKey) : undefined;
  if (period === "CUSTOM") {
    // "period=custom" alone, or with an invalid range, does not apply.
    const from = first(sp.from);
    const to = first(sp.to);
    if (isLocalDate(from) && isLocalDate(to) && from <= to) {
      result.period = "CUSTOM";
      result.from = from;
      result.to = to;
    }
  } else if (period !== undefined) {
    result.period = period;
  }

  const benchmark = first(sp.benchmark);
  if (benchmark && BENCHMARK_CODE_PATTERN.test(benchmark)) result.benchmark = benchmark.toUpperCase();

  return result;
}

/** Serialises a query back to URL parameters, omitting defaults so links stay short. */
export function toAnalyticsSearchParams(q: AnalyticsQueryInput): URLSearchParams {
  const params = new URLSearchParams();
  const accounts = q.accounts;
  if (accounts && accounts !== "all") {
    if ("accountIds" in accounts) params.set("accounts", [...new Set(accounts.accountIds)].sort().join(","));
    else if ("wrapper" in accounts) params.set("accounts", `wrapper:${accounts.wrapper}`);
    else params.set("accounts", `broker:${accounts.broker}`);
  }
  if (q.period && q.period !== DEFAULT_PERIOD) {
    if (q.period !== "CUSTOM") params.set("period", q.period);
    else if (q.from && q.to) {
      params.set("period", "CUSTOM");
      params.set("from", q.from);
      params.set("to", q.to);
    }
  }
  if (q.benchmark) params.set("benchmark", q.benchmark);
  return params;
}
