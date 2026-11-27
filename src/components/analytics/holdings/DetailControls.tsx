"use client";

import Link from "next/link";
import { useId, useSyncExternalStore } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import type { HoldingDetail } from "@/lib/analytics/types";
import { useAnalyticsNavigation } from "@/components/analytics/shell/AnalyticsNavigation";
import { hrefWith, withLocalParam } from "@/components/analytics/shell/url-state";
import { globalQueryOf, holdingsReturnHref, PARAM } from "@/components/analytics/holdings/register";
import { loadRegisterLocal } from "@/components/analytics/holdings/useRegisterState";

const subscribeNever = () => () => {};
const serverSnapshot = () => null;

/**
 * "Holdings ↗ / NVDA": back to the register with the current scope, period and benchmark,
 * and the register's own state (tab, search, grouping, columns, sort) as the owner left it.
 */
export function DetailBreadcrumb({ label }: { label: string }) {
  const searchParams = useSearchParams();
  const globalQuery = globalQueryOf(searchParams);
  // Read after hydration: the server has no session storage, so it links with the global parameters only.
  const saved = useSyncExternalStore(subscribeNever, loadRegisterLocal, serverSnapshot);
  return (
    <nav aria-label="Breadcrumb">
      <Link href={holdingsReturnHref(globalQuery, saved)} className="link-action !text-[12px]">
        Holdings ↗
      </Link>{" "}
      / <span aria-current="page">{label}</span>
    </nav>
  );
}

/**
 * The local account filter (DESIGN_SPEC "Routes and controls"): shown when the instrument
 * is held in several accounts in scope. "All" combines them; an account narrows every
 * figure on the page to that account's position. The server reads it, so it navigates.
 */
export function AccountFilter({ accounts, selected }: { accounts: HoldingDetail["accounts"]; selected: string | null }) {
  const pathname = usePathname() ?? "/holdings";
  const searchParams = useSearchParams();
  const { navigate } = useAnalyticsNavigation();
  const id = useId();
  if (accounts.length < 2) return null;
  return (
    <div className="flex items-center gap-2">
      <label htmlFor={id} className="text-legend font-[600] text-muted">
        Position in
      </label>
      <select
        id={id}
        className="select"
        value={selected ?? ""}
        onChange={(event) => {
          const value = event.target.value || null;
          const name = value ? accounts.find((a) => a.id === value)?.name : `all ${accounts.length} accounts`;
          navigate(hrefWith(pathname, withLocalParam(searchParams, PARAM.account, value)), { replace: true, label: name });
        }}
      >
        <option value="">All {accounts.length} accounts</option>
        {accounts.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
            {a.isOpen ? "" : " (closed)"}
          </option>
        ))}
      </select>
    </div>
  );
}
