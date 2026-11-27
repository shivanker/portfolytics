/** Account-scope labels shared by the scope control, the shell and the pages. Pure. */
import type { AnalyticsFilters, ResolvedQuery } from "@/lib/analytics/types";

export type ScopeAccount = AnalyticsFilters["accounts"][number];

const WRAPPER_LABELS: Record<string, string> = { ISA: "ISA", GIA: "GIA", PENSION: "Pension", EQUITY_COMP: "Equity comp", OTHER: "Other" };

export function wrapperLabel(wrapper: string): string {
  return WRAPPER_LABELS[wrapper] ?? wrapper;
}

/** The trigger text: "All accounts", the account name, "3 accounts" or the group label. */
export function scopeButtonLabel(query: Pick<ResolvedQuery, "scope" | "accountIds" | "scopeLabel">, accounts: readonly ScopeAccount[]): string {
  if (query.scope.empty) return "No matching accounts";
  if (query.scope.kind === "all") return "All accounts";
  if (query.scope.kind === "wrapper" || query.scope.kind === "broker") return query.scopeLabel;
  if (query.accountIds.length === 1) return accounts.find((a) => a.id === query.accountIds[0])?.name ?? query.scopeLabel;
  if (accounts.length > 0 && query.accountIds.length === accounts.length) return "All accounts";
  return `${query.accountIds.length} accounts`;
}

/** Account names, with the wrapper added where two accounts share a name. */
export function accountOptionLabels(accounts: readonly ScopeAccount[]): Map<string, string> {
  const counts = new Map<string, number>();
  for (const a of accounts) counts.set(a.name, (counts.get(a.name) ?? 0) + 1);
  return new Map(accounts.map((a) => [a.id, (counts.get(a.name) ?? 0) > 1 ? `${a.name} · ${wrapperLabel(a.wrapper)}` : a.name]));
}
