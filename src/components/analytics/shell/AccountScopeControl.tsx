"use client";

import { useId, useState, type FormEvent } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import type { ResolvedQuery } from "@/lib/analytics/types";
import { usePopover } from "@/components/analytics/shared/usePopover";
import { useAnalyticsNavigation } from "@/components/analytics/shell/AnalyticsNavigation";
import { scopeForSelection, scopeHref } from "@/components/analytics/shell/url-state";
import { accountOptionLabels, scopeButtonLabel, type ScopeAccount } from "@/components/analytics/shell/scope";

function CalendarIcon() {
  return (
    <svg className="h-[17px] w-[17px] flex-none" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <rect x="2.5" y="4.5" width="15" height="12" rx="2" />
      <path d="M6 4V3h8v1M3 9h14" />
    </svg>
  );
}

/**
 * Account scope (DESIGN_SPEC "Account control"). Checkboxes edit a draft; Apply commits it
 * in one navigation; Escape or an outside click discards it. A one-account owner gets a
 * static, labelled scope instead of a menu.
 */
export function AccountScopeControl({ accounts, query }: { accounts: readonly ScopeAccount[]; query: ResolvedQuery }) {
  const pathname = usePathname() ?? "/";
  const searchParams = useSearchParams();
  const { navigate } = useAnalyticsNavigation();
  const committed = query.scope.empty ? [] : query.accountIds;
  const [draft, setDraft] = useState<string[]>(committed);
  const { close, containerRef, open, panelId, panelRef, toggle, triggerProps, triggerRef } = usePopover({ onDismiss: () => setDraft(committed) });
  const statusId = useId();
  const label = scopeButtonLabel(query, accounts);
  const labels = accountOptionLabels(accounts);
  const active = accounts.filter((a) => !a.archived);
  const archived = accounts.filter((a) => a.archived);
  const allIds = accounts.map((a) => a.id);

  if (accounts.length <= 1 && !query.scope.empty) {
    return (
      <p className="btn cursor-default hover:bg-panel" aria-label={`Account scope: ${label}`}>
        <CalendarIcon />
        {accounts[0]?.name ?? label}
      </p>
    );
  }

  function toggleAccount(id: string, checked: boolean) {
    setDraft((current) => (checked ? [...new Set([...current, id])] : current.filter((value) => value !== id)));
  }

  function apply(event: FormEvent) {
    event.preventDefault();
    if (draft.length === 0) return;
    const scope = scopeForSelection(draft, allIds);
    const nextLabel = scope === "all" ? "All accounts" : draft.length === 1 ? (labels.get(draft[0]) ?? "1 account") : `${draft.length} accounts`;
    close("commit");
    navigate(scopeHref(pathname, searchParams, scope), { label: nextLabel });
  }

  const renderOption = (account: ScopeAccount) => (
    <label key={account.id} className="flex min-h-[36px] cursor-pointer items-start gap-2 rounded px-1.5 py-1.5 hover:bg-rail">
      <input
        type="checkbox"
        className="mt-0.5 rounded border-line text-teal focus:ring-teal"
        checked={draft.includes(account.id)}
        onChange={(event) => toggleAccount(account.id, event.target.checked)}
      />
      <span className="min-w-0">
        <span className="block text-compact font-medium">{labels.get(account.id)}</span>
        <span className="block text-legend text-muted">
          {account.broker.name}
          {account.archived ? " · closed" : ""}
        </span>
      </span>
    </label>
  );

  return (
    <div className="relative" ref={containerRef}>
      <button
        type="button"
        ref={triggerRef}
        className="btn"
        {...triggerProps}
        aria-haspopup="dialog"
        onClick={toggle}
      >
        <CalendarIcon />
        <span className="sr-only">Account scope: </span>
        {label}
        <span aria-hidden="true" className="text-[11px]">⌄</span>
      </button>
      {open ? (
        <div id={panelId} ref={panelRef} role="dialog" aria-label="Account scope" className="popover left-0 w-[min(300px,calc(100vw-30px))]">
          <form onSubmit={apply}>
            <div className="mb-1 flex items-center justify-between gap-2 px-1.5">
              <b className="text-compact">Account scope</b>
              <span className="flex gap-3 text-legend">
                <button type="button" className="text-action text-gain-ink" onClick={() => setDraft(allIds)}>
                  Select all
                </button>
                <button type="button" className="text-action text-gain-ink" onClick={() => setDraft([])}>
                  Clear
                </button>
              </span>
            </div>
            <fieldset>
              <legend className="sr-only">Accounts</legend>
              {active.map(renderOption)}
            </fieldset>
            {archived.length ? (
              <fieldset className="mt-1 border-t border-list-rule pt-1">
                <legend className="px-1.5 pt-1 text-legend text-muted">Closed accounts</legend>
                {archived.map(renderOption)}
              </fieldset>
            ) : null}
            <button type="submit" className="btn btn-solid mt-2 w-full" disabled={draft.length === 0} aria-describedby={statusId}>
              Apply scope
            </button>
            <small id={statusId} role="status" className="mt-1 block min-h-[1.2em] px-1.5 text-legend text-loss-ink">
              {draft.length === 0 ? "Select at least one account" : ""}
            </small>
          </form>
        </div>
      ) : null}
    </div>
  );
}
