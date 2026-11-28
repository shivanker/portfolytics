import Link from "next/link";
import type { LocalDate, ResolvedPeriod, TrustSummary } from "@/lib/analytics/types";
import { Panel, PanelHeader } from "@/components/analytics/shared/Panel";
import { EmptyLedgerState, EmptyState } from "@/components/analytics/shared/states";
import { ValuationStatusPoller } from "@/components/analytics/shared/ValuationStatusPoller";
import { UpdateNowButton } from "@/components/analytics/shared/UpdateNow";
import { TableScroller } from "@/components/analytics/shared/table";
import { formatAmount, formatDateRange, formatInstant, formatLocalDate, formatQuantity } from "@/lib/ui/format";

/** One ledger-derived position with decimal strings (serialise Decimal with `.toString()`). */
export type LedgerHoldingRow = {
  accountId: string;
  accountName: string;
  instrumentId: string;
  instrumentName: string;
  symbol: string | null;
  quantity: string;
  bookCost: string;
  averageCost: string;
  costCurrency: string | null;
};

/** The ledger-only holdings table (today's home page content), shown before valuations exist. */
export function LedgerHoldingsTable({ holdings }: { holdings: readonly LedgerHoldingRow[] }) {
  return (
    <Panel variant="flush">
      <div className="px-5 py-4 max-sm:px-3.5">
        <h2 className="text-section max-sm:text-section-phone">Ledger-derived holdings</h2>
        <p className="text-sub mt-1">Quantities and book cost from your transactions. Market values appear once the valuation is built.</p>
      </div>
      <TableScroller label="Ledger-derived holdings">
        <table className="data-table is-flush pin-first">
          <thead>
            <tr>
              <th scope="col">Holding</th>
              <th scope="col" className="is-left">
                Account
              </th>
              <th scope="col">Quantity</th>
              <th scope="col">Book cost</th>
              <th scope="col">Average cost</th>
            </tr>
          </thead>
          <tbody>
            {holdings.map((h) => (
              <tr key={`${h.accountId}:${h.instrumentId}`}>
                <th scope="row">
                  {h.instrumentName}
                  {h.symbol ? <small>{h.symbol}</small> : null}
                </th>
                <td className="is-left">{h.accountName}</td>
                <td>{formatQuantity(h.quantity)}</td>
                <td>{h.costCurrency ? formatAmount(h.bookCost, h.costCurrency, { decimals: 2 }) : "Mixed currencies"}</td>
                <td>{h.costCurrency ? formatAmount(h.averageCost, h.costCurrency, { decimals: 2 }) : "—"}</td>
              </tr>
            ))}
            {!holdings.length ? (
              <tr>
                <td colSpan={5} className="!text-center text-muted">
                  No open positions in the ledger.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </TableScroller>
    </Panel>
  );
}

/**
 * The not-built state (TECH_PLAN 7.4): shown when `query.run` is null. Nothing builds in the
 * background, so it offers "Build valuation" (an import builds one too); while a first build
 * is already running in another request it says so and polls for the run. It keeps the
 * ledger-only holdings available. With no transactions at all it shows the new-ledger empty
 * state instead.
 */
export function NotBuiltState({
  holdings,
  hasTransactions,
  valuation,
  unavailable = false
}: {
  holdings: readonly LedgerHoldingRow[];
  hasTransactions: boolean;
  valuation: TrustSummary["valuation"] | null;
  /** The analytics services are not available on this deployment yet. */
  unavailable?: boolean;
}) {
  if (!hasTransactions) {
    return (
      <div className="grid gap-4">
        <EmptyLedgerState />
      </div>
    );
  }
  const building = valuation?.state === "UPDATING";
  return (
    <div className="grid gap-4">
      <Panel variant="wash">
        <PanelHeader
          title={unavailable ? "Valuations aren’t available yet" : building ? "Valuation is being built" : "Valuation not built yet"}
          subtitle={
            unavailable
              ? "Portfolio values, returns and charts will appear here once valuations are switched on for this installation."
              : building
                ? "Portfolytics is pricing your ledger day by day. Returns, growth and allocation appear when the first build finishes; this page updates by itself."
                : "Portfolytics prices your ledger day by day. Build the valuation to see returns, growth and allocation."
          }
        />
        <p className="text-meta">
          {valuation?.builtAt ? <>Last valuation built {formatInstant(valuation.builtAt)}. </> : null}
          Your transactions, holdings and cash are already available below and on the Ledger pages.
        </p>
        {!unavailable ? (
          <div className="mt-3">
            <ValuationStatusPoller valuation={valuation} />
            <UpdateNowButton valuation={valuation} className="btn btn-solid" label="Build valuation" />
          </div>
        ) : null}
      </Panel>
      <LedgerHoldingsTable holdings={holdings} />
    </div>
  );
}

/** A slim notice while a newer valuation is building, or after a failed build. */
export function UpdatingNotice({ valuation }: { valuation: TrustSummary["valuation"] }) {
  if (valuation.state === "CURRENT" || valuation.state === "NOT_BUILT") return null;
  const date = valuation.valuationDate ? formatLocalDate(valuation.valuationDate) : null;
  const text =
    valuation.state === "UPDATING"
      ? `Updating valuations. The figures below are from ${date ?? "the previous build"}${valuation.builtAt ? `, built ${formatInstant(valuation.builtAt)}` : ""}.`
      : valuation.state === "STALE"
        ? `These valuations run to ${date ?? "an earlier date"}. Newer ledger activity or prices are not included yet.`
        : `The latest valuation build failed. The figures below are from ${date ?? "the previous build"}.`;
  return (
    <div
      className={`mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-panel border px-4 py-2 text-compact ${valuation.state === "FAILED" ? "border-berry/40 bg-heat-neg-1 text-loss-ink" : "border-wash-line bg-wash text-ink"}`}
    >
      <p role="status" className="m-0">
        {text}
      </p>
      <ValuationStatusPoller valuation={valuation} />
      <UpdateNowButton valuation={valuation} />
    </div>
  );
}

/** An explicit account selection that matches none of the user's accounts (BUILD_NOTES ruling 1). */
export function EmptyScopeState({ allAccountsHref }: { allAccountsHref: string }) {
  return (
    <EmptyState
      title="No accounts match this selection"
      actions={
        <Link href={allAccountsHref} className="btn btn-solid">
          Show all accounts
        </Link>
      }
    >
      The link names accounts that aren’t yours or no longer exist. Choose accounts with the account control, or show all accounts.
    </EmptyState>
  );
}

/** A requested window that ends before the first transaction: the dated empty view. */
export function BeforeInceptionState({ period, inception }: { period: Pick<ResolvedPeriod, "requestedStart" | "end">; inception: LocalDate | null }) {
  return (
    <EmptyState title="Nothing to show for these dates">
      {formatDateRange(period.requestedStart, period.end)} ends before your first transaction
      {inception ? ` on ${formatLocalDate(inception)}` : ""}. No deposits, holdings or prices exist before then.
    </EmptyState>
  );
}
