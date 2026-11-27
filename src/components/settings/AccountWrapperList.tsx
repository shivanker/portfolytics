"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import type { AccountType } from "@/lib/analytics/types";
import { patchAccountWrapper, WRAPPER_OPTIONS } from "@/components/settings/settings-api";

export type WrapperAccount = { id: string; name: string; broker: string; accountType: AccountType; archived: boolean; currency: string | null };

type RowState = { saved: AccountType; draft: AccountType; status: "idle" | "pending" | "saved" | "error"; message: string | null };

function wrapperName(value: AccountType): string {
  return WRAPPER_OPTIONS.find((o) => o.value === value)?.label ?? value;
}

/**
 * One wrapper select per account (ISA, GIA, pension, equity comp, other), each saved
 * explicitly through `PATCH /api/accounts/[accountId]`. Changing the wrapper relabels the
 * account for analytics grouping only; transactions are untouched. A failed save keeps the
 * chosen value so it can be retried.
 */
export function AccountWrapperList({ accounts, fetchImpl }: { accounts: readonly WrapperAccount[]; fetchImpl?: typeof fetch }) {
  const router = useRouter();
  const ids = useId();
  const [rows, setRows] = useState<Record<string, RowState>>(() =>
    Object.fromEntries(accounts.map((a) => [a.id, { saved: a.accountType, draft: a.accountType, status: "idle", message: null }]))
  );

  function update(id: string, patch: Partial<RowState>) {
    setRows((current) => ({ ...current, [id]: { ...current[id], ...patch } }));
  }

  async function save(account: WrapperAccount) {
    const row = rows[account.id];
    if (!row || row.status === "pending" || row.draft === row.saved) return;
    const target = row.draft;
    update(account.id, { status: "pending", message: null });
    const result = await patchAccountWrapper(account.id, target, fetchImpl);
    if (result.ok) {
      update(account.id, { saved: target, status: "saved", message: `Saved as ${wrapperName(target)}. Valuations regroup at the next check.` });
      router.refresh();
    } else {
      update(account.id, { status: "error", message: result.message });
    }
  }

  return (
    <section className="rounded-lg border border-line bg-panel p-5" aria-labelledby={`${ids}-title`}>
      <h2 id={`${ids}-title`} className="text-lg font-semibold">
        Accounts
      </h2>
      <p className="mt-2 text-sm text-muted">
        The wrapper groups accounts on the Diversification page and in account filters. It is a label only: transactions and balances don’t change.
      </p>
      {accounts.length === 0 ? (
        <p className="mt-4 rounded border border-dashed border-line px-4 py-5 text-center text-sm text-muted">
          No accounts yet. Accounts appear after a CSV import or a broker sync.
        </p>
      ) : (
        <ul className="m-0 mt-4 list-none divide-y divide-list-rule border-y border-list-rule p-0">
          {accounts.map((account) => {
            const row = rows[account.id];
            const selectId = `${ids}-${account.id}`;
            const changed = row.draft !== row.saved;
            return (
              <li key={account.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
                <div className="min-w-[200px] flex-1">
                  <label htmlFor={selectId} className="font-medium">
                    {account.name}
                  </label>
                  <p className="text-xs text-muted">
                    {account.broker}
                    {account.currency ? ` · ${account.currency}` : ""}
                    {account.archived ? " · Closed" : ""}
                  </p>
                </div>
                <select
                  id={selectId}
                  className="select min-w-[220px] max-sm:w-full"
                  value={row.draft}
                  disabled={row.status === "pending"}
                  onChange={(event) => update(account.id, { draft: event.target.value as AccountType, status: "idle", message: null })}
                >
                  {WRAPPER_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="btn btn-solid min-h-[40px]"
                  disabled={!changed || row.status === "pending"}
                  aria-label={`Save wrapper for ${account.name}`}
                  onClick={() => void save(account)}
                >
                  {row.status === "pending" ? "Saving…" : row.status === "error" ? "Retry" : "Save"}
                </button>
                <p
                  className={`basis-full text-sm ${row.status === "error" ? "text-loss-ink" : "text-muted"} ${row.message ? "" : "sr-only"}`}
                  role={row.status === "error" ? "alert" : "status"}
                >
                  {row.message ?? ""}
                </p>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
