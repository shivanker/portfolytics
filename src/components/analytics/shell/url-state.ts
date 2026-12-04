/**
 * URL state shared by every analytics page (BUILD_NOTES ruling 1, DESIGN_SPEC "URL and back
 * behaviour"). Pure and client-safe; parsing and serialising live in
 * src/lib/analytics/search-params.ts.
 *
 * Global parameters (accounts, period, from, to, benchmark) travel between analytics pages.
 * Every other parameter is page-local (chart mode, sort, status, …) and is kept when a
 * global control changes on the same page, but dropped when moving to another page.
 */
import { parseAnalyticsSearchParams, toAnalyticsSearchParams, type SearchParamsRecord } from "@/lib/analytics/search-params";
import type { AccountScopeInput, AnalyticsQueryInput, LocalDate, PeriodKey } from "@/lib/analytics/types";

export const GLOBAL_PARAM_KEYS = ["accounts", "period", "from", "to", "benchmark"] as const;

/** The four analytics destinations, in navigation order. */
export const ANALYTICS_ROUTES = [
  { href: "/", label: "Overview" },
  { href: "/performance", label: "Performance" },
  { href: "/diversification", label: "Diversification" },
  { href: "/holdings", label: "Holdings" }
] as const;

/** Ledger destinations (existing operational pages). */
export const LEDGER_ROUTES = [
  { href: "/imports", label: "Imports", description: "CSV imports and sync batches" },
  { href: "/transactions", label: "Transactions", description: "Every ledger entry" },
  { href: "/reconciliation", label: "Reconciliation", description: "Broker evidence and mismatches" },
  { href: "/instruments", label: "Instrument prices", description: "Which market listing prices each instrument" },
  { href: "/settings", label: "Settings", description: "Accounts, export and preferences" }
] as const;

type ParamsLike = { get(name: string): string | null; forEach(callback: (value: string, key: string) => void): void };

/** True for the analytics pages, including holding detail. */
export function isAnalyticsPath(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return pathname === "/" || ANALYTICS_ROUTES.some((route) => route.href !== "/" && (pathname === route.href || pathname.startsWith(`${route.href}/`)));
}

/** The analytics route a pathname belongs to ("/holdings/abc" → "/holdings"). */
export function activeAnalyticsRoute(pathname: string | null | undefined): string | null {
  if (!pathname) return null;
  if (pathname === "/") return "/";
  return ANALYTICS_ROUTES.find((route) => route.href !== "/" && (pathname === route.href || pathname.startsWith(`${route.href}/`)))?.href ?? null;
}

export function isLedgerPath(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return LEDGER_ROUTES.some((route) => pathname === route.href || pathname.startsWith(`${route.href}/`));
}

function toRecord(params: ParamsLike): SearchParamsRecord {
  const record: SearchParamsRecord = {};
  params.forEach((value, key) => {
    if (record[key] === undefined) record[key] = value;
  });
  return record;
}

/** Only the global parameters, exactly as they appear in the current URL. */
export function pickGlobalParams(params: ParamsLike): URLSearchParams {
  const picked = new URLSearchParams();
  for (const key of GLOBAL_PARAM_KEYS) {
    const value = params.get(key);
    if (value !== null && value !== "") picked.set(key, value);
  }
  return picked;
}

/** The query the current URL asks for (invalid values fall back to defaults). */
export function readQuery(params: ParamsLike): AnalyticsQueryInput {
  return parseAnalyticsSearchParams(toRecord(params));
}

/**
 * Replaces the global parameters with `next`, keeping page-local ones. Stale `from`/`to`
 * disappear on a preset change because `toAnalyticsSearchParams` writes them only for
 * CUSTOM. Defaults are omitted so links stay short.
 */
export function withGlobalQuery(current: ParamsLike, next: AnalyticsQueryInput): URLSearchParams {
  const result = new URLSearchParams();
  current.forEach((value, key) => {
    if (!(GLOBAL_PARAM_KEYS as readonly string[]).includes(key)) result.append(key, value);
  });
  toAnalyticsSearchParams(next).forEach((value, key) => result.set(key, value));
  return result;
}

export function hrefWith(pathname: string, params: URLSearchParams): string {
  const query = params.toString();
  return query ? `${pathname}?${query}` : pathname;
}

/** Link to another analytics page carrying the current global parameters only. */
export function analyticsLink(pathname: string, current: ParamsLike | null, extra?: Record<string, string>): string {
  const params = current ? pickGlobalParams(current) : new URLSearchParams();
  if (extra) for (const [key, value] of Object.entries(extra)) params.set(key, value);
  return hrefWith(pathname, params);
}

/** A link for a period preset from the current URL (keeps scope, benchmark and page-local state). */
export function periodHref(pathname: string, current: ParamsLike, period: Exclude<PeriodKey, "CUSTOM">): string {
  const query = readQuery(current);
  return hrefWith(pathname, withGlobalQuery(current, { ...query, period, from: undefined, to: undefined }));
}

export function customPeriodHref(pathname: string, current: ParamsLike, from: LocalDate, to: LocalDate): string {
  const query = readQuery(current);
  return hrefWith(pathname, withGlobalQuery(current, { ...query, period: "CUSTOM", from, to }));
}

/**
 * Scope for a set of checked accounts: all selectable accounts → "all" (omitted from the
 * URL), otherwise the sorted ids. An empty selection is never applied (the control
 * disables Apply), so this never produces an empty explicit scope.
 */
export function scopeForSelection(selected: readonly string[], allIds: readonly string[]): AccountScopeInput {
  const unique = [...new Set(selected)].sort();
  const all = new Set(allIds);
  if (unique.length > 0 && unique.length === all.size && unique.every((id) => all.has(id))) return "all";
  return { accountIds: unique };
}

/** Changing scope preserves the period and any valid custom dates (DESIGN_SPEC). */
export function scopeHref(pathname: string, current: ParamsLike, scope: AccountScopeInput): string {
  const query = readQuery(current);
  return hrefWith(pathname, withGlobalQuery(current, { ...query, accounts: scope }));
}

/** The benchmark choice; the user's default is omitted from the URL. */
export function benchmarkHref(pathname: string, current: ParamsLike, code: string, defaultCode: string | null): string {
  const query = readQuery(current);
  return hrefWith(pathname, withGlobalQuery(current, { ...query, benchmark: code === defaultCode ? undefined : code }));
}

/** Sets or clears one page-local parameter, keeping everything else. */
export function withLocalParam(current: ParamsLike, key: string, value: string | null): URLSearchParams {
  const result = new URLSearchParams();
  current.forEach((v, k) => {
    if (k !== key) result.append(k, v);
  });
  if (value !== null && value !== "") result.set(key, value);
  return result;
}
