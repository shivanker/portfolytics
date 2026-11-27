/**
 * Server-side page setup shared by the analytics pages. Import only from server components
 * (it reads the session and the environment).
 */
import type { User } from "@prisma/client";
import { requireUser } from "@/lib/security/auth";
import { env } from "@/lib/env";
import { prisma } from "@/lib/prisma";
import { getLedgerHoldings } from "@/lib/ledger/holdings";
import { parseAnalyticsSearchParams, type SearchParamsRecord } from "@/lib/analytics/search-params";
import type { AnalyticsFilters, AnalyticsQueryInput } from "@/lib/analytics/types";
import { hrefWith, pickGlobalParams } from "@/components/analytics/shell/url-state";
import type { LedgerHoldingRow } from "@/components/analytics/shared/ValuationStates";

export type AnalyticsPageContext = {
  user: User;
  /** Only the email and base currency go to client components. */
  identity: Pick<User, "email" | "baseCurrency">;
  /** The raw search parameters (page-local ones included). */
  params: URLSearchParams;
  /** The parsed global query to pass to the services. */
  input: AnalyticsQueryInput;
  /** Global parameters only, for links to other analytics pages ("" when all default). */
  linkQuery: string;
  /** The services are serving synthetic demo fixtures. */
  demo: boolean;
  /** The user has SnapTrade credentials (the evidence strip embeds the sync panel). */
  snapTrade: boolean;
};

export function recordToParams(record: SearchParamsRecord): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(record)) {
    if (Array.isArray(value)) value.forEach((v) => params.append(key, v));
    else if (value !== undefined) params.append(key, value);
  }
  return params;
}

export async function loadAnalyticsContext(searchParams: Promise<SearchParamsRecord> | SearchParamsRecord): Promise<AnalyticsPageContext> {
  const user = await requireUser();
  const record = await searchParams;
  const params = recordToParams(record);
  return {
    user,
    identity: { email: user.email, baseCurrency: user.baseCurrency },
    params,
    input: parseAnalyticsSearchParams(record),
    linkQuery: pickGlobalParams(params).toString(),
    demo: env.ANALYTICS_DEMO_DATA,
    snapTrade: Boolean(user.snapTradeClientIdEnc)
  };
}

/** `/path?<global params>`. */
export function pageHref(pathname: string, linkQuery: string): string {
  return linkQuery ? `${pathname}?${linkQuery}` : pathname;
}

/** The current page with the account selection removed (the empty-scope state's way out). */
export function allAccountsHref(pathname: string, params: URLSearchParams): string {
  const next = new URLSearchParams(params);
  next.delete("accounts");
  return hrefWith(pathname, next);
}

export function accountNames(filters: AnalyticsFilters): Record<string, string> {
  return Object.fromEntries(filters.accounts.map((a) => [a.id, a.name]));
}

/** Ledger-only holdings for the not-built state, as serialisable rows. */
export async function loadLedgerHoldings(userId: string): Promise<{ holdings: LedgerHoldingRow[]; hasTransactions: boolean }> {
  const [{ holdings }, transactions] = await Promise.all([getLedgerHoldings(prisma, userId), prisma.transaction.count({ where: { userId } })]);
  return {
    hasTransactions: transactions > 0,
    holdings: holdings.map((h) => ({
      accountId: h.accountId,
      accountName: h.accountName,
      instrumentId: h.instrumentId,
      instrumentName: h.instrumentName,
      symbol: h.symbol ?? null,
      quantity: h.quantity.toString(),
      bookCost: h.bookCost.toString(),
      averageCost: h.averageCost.toString(),
      costCurrency: h.costCurrency
    }))
  };
}
