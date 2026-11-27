"use client";

import { usePathname, useSearchParams } from "next/navigation";
import type { PerformanceData, ReturnFigure, SectionError } from "@/lib/analytics/types";
import { Panel, PanelHeader } from "@/components/analytics/shared/Panel";
import { EmptyState, SectionErrorState } from "@/components/analytics/shared/states";
import { TableScroller } from "@/components/analytics/shared/table";
import { useAnalyticsNavigation } from "@/components/analytics/shell/AnalyticsNavigation";
import { scopeHref } from "@/components/analytics/shell/url-state";
import { formatGbp, formatLocalDate, formatReturn, moneyTone, returnReason, toneClass } from "@/lib/ui/format";

type AccountRow = PerformanceData["byAccount"][number];

/** A later start than the window's, shown under the name (DESIGN_SPEC "By account"). */
export function accountStartNote(row: AccountRow, periodStart: string): string | null {
  const start = row.irr.window?.start ?? row.firstActivity;
  if (!start || start <= periodStart) return null;
  return `From ${formatLocalDate(start)}`;
}

function IrrCell({ figure }: { figure: ReturnFigure }) {
  if (figure.value === null) {
    const reason = returnReason(figure);
    return (
      <td title={reason}>
        <span aria-hidden="true">—</span>
        <small className="ml-auto max-w-[180px] whitespace-normal text-right">{reason}</small>
      </td>
    );
  }
  return (
    <td>
      {formatReturn(figure)}
      {!figure.annualised ? <span className="ml-1 text-[11px] text-muted">period</span> : null}
    </td>
  );
}

/**
 * By account (DESIGN_SPEC "By account"): each account's IRR on its own dated cash flows and
 * funded period, its gain and value. Selecting a row scopes this page to that account. The
 * portfolio IRR above is the aggregate; account IRRs do not add up.
 */
export function ByAccount({
  rows,
  periodStart,
  portfolioIrr,
  error,
  scopedToOne
}: {
  rows: PerformanceData["byAccount"];
  periodStart: string;
  portfolioIrr: ReturnFigure | null;
  error: SectionError | null;
  /** The page is already scoped to a single account. */
  scopedToOne: boolean;
}) {
  const pathname = usePathname() ?? "/performance";
  const searchParams = useSearchParams();
  const { navigate } = useAnalyticsNavigation();
  return (
    <Panel aria-labelledby="perf-accounts-title">
      <PanelHeader title="By account" titleId="perf-accounts-title" subtitle="Returns use each account’s dated cash flows." />
      {error ? (
        <SectionErrorState name="returns by account" error={error} />
      ) : rows.length === 0 ? (
        <EmptyState>No accounts in this scope.</EmptyState>
      ) : (
        <>
          <TableScroller label="Returns by account">
            <table className="data-table pin-first">
              <thead>
                <tr>
                  <th scope="col">Account</th>
                  <th scope="col">IRR</th>
                  <th scope="col">Gain</th>
                  <th scope="col">Value</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const href = scopeHref(pathname, searchParams, { accountIds: [row.accountId] });
                  const note = accountStartNote(row, periodStart);
                  return (
                    <tr key={row.accountId}>
                      <th scope="row">
                        {scopedToOne ? (
                          <span className="font-[620]">{row.name}</span>
                        ) : (
                          <a
                            href={href}
                            className="row-link"
                            aria-label={`${row.name}: show this page for this account only`}
                            onClick={(event) => {
                              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                              event.preventDefault();
                              navigate(href, { label: row.name });
                            }}
                          >
                            {row.name}
                          </a>
                        )}
                        {row.archived || note ? <small>{[row.archived ? "Closed account" : null, note].filter(Boolean).join(" · ")}</small> : null}
                      </th>
                      <IrrCell figure={row.irr} />
                      <td className={toneClass(moneyTone(row.gain))}>{formatGbp(row.gain, { signed: true, approx: row.irr.estimated })}</td>
                      <td>{formatGbp(row.value, { approx: row.irr.estimated })}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TableScroller>
          <p className="text-meta mt-2">
            {rows.length > 1 ? (
              <>
                Portfolio IRR across these accounts <b className="font-[650] text-ink">{formatReturn(portfolioIrr)}</b>. Account IRRs are not added or averaged.
              </>
            ) : (
              "Showing one account."
            )}
            {scopedToOne ? null : " Select an account to see this page for it alone."}
          </p>
        </>
      )}
    </Panel>
  );
}
