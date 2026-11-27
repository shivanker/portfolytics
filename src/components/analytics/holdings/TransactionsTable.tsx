"use client";

import Link from "next/link";
import { Fragment, useId, useMemo } from "react";
import type { HoldingDetail } from "@/lib/analytics/types";
import { useLocalParam } from "@/components/analytics/shared/SegmentedControl";
import { ExpandButton, TableScroller } from "@/components/analytics/shared/table";
import { changesPosition, hasTradePrice, rawFieldLabels, transactionLabel } from "@/components/analytics/holdings/detail";
import { withLedgerEvent } from "@/lib/ledger/transaction-filter";
import { formatAmount, formatGbp, formatLocalDate, formatPrice, formatQuantity } from "@/lib/ui/format";

type Tx = HoldingDetail["transactions"][number];
type TransactionSource = Tx["source"];

const SOURCE_LABELS: Record<TransactionSource, string> = { SNAPTRADE: "SnapTrade sync", CSV: "CSV import", MANUAL: "Manual entry" };

/** Decimal places a decimal string carries, so raw values print at their full precision. */
function places(value: string): number {
  const fraction = value.split(".")[1];
  return fraction ? fraction.replace(/0+$/, "").length : 0;
}

/** The full-precision detail of one ledger event (DESIGN_SPEC "Transactions": raw precision and source reference). */
export function transactionDetailRows(tx: Tx, accountName: string): Array<{ key: string; label: string; value: string }> {
  const raw = rawFieldLabels(tx.type);
  const rows = [
    { key: "id", label: "Event ID", value: tx.id },
    { key: "account", label: "Account", value: accountName },
    { key: "source", label: "Source", value: SOURCE_LABELS[tx.source] ?? tx.source },
    { key: "external", label: "Source reference", value: tx.externalId ?? "—" },
    {
      key: "quantity",
      label: raw.quantity,
      value: tx.quantity === null ? "—" : formatQuantity(tx.quantity, { signed: changesPosition(tx.type), maxDecimals: 20 })
    },
    { key: "price", label: raw.price, value: tx.price === null ? "—" : formatAmount(tx.price, tx.currency, { decimals: Math.max(2, places(tx.price)) }) },
    { key: "amount", label: `Amount (${tx.currency})`, value: formatAmount(tx.amount, tx.currency, { signed: true, decimals: Math.max(2, places(tx.amount)) }) },
    {
      key: "fees",
      label: "Fees and taxes",
      value:
        tx.fees === "0" || /^0(\.0+)?$/.test(tx.fees)
          ? "None"
          : `${formatAmount(tx.fees, tx.currency, { decimals: Math.max(2, places(tx.fees)) })}${tx.feesBase !== null ? ` (${formatGbp(tx.feesBase, { decimals: 2 })})` : ""}, included in the amount`
    },
    { key: "base", label: "Net cash in pounds", value: tx.amountBase === null ? "No exchange rate" : formatGbp(tx.amountBase, { signed: true, decimals: 2 }) }
  ];
  return rows;
}

function netCash(tx: Tx) {
  return tx.amountBase === null ? <span title="No exchange rate for this date">—</span> : formatGbp(tx.amountBase, { signed: true, decimals: 2 });
}

/**
 * Transactions (DESIGN_SPEC "Transactions"): newest first, the account when the instrument
 * spans several, event type, signed quantity, native execution price, net cash in pounds,
 * and an expandable full-precision detail with the event ID and source reference. On phones
 * the answer comes first: date, activity and net cash, then account, quantity and price in
 * the local scroller (UX review item 9). The expanded row is a page-local URL parameter, so
 * Back restores it.
 */
export function TransactionsTable({
  transactions,
  accountNames,
  showAccount,
  transactionsHref
}: {
  transactions: HoldingDetail["transactions"];
  accountNames: Record<string, string>;
  showAccount: boolean;
  /** The existing Transactions view, filtered to this holding; each expanded event adds its `event` id. */
  transactionsHref: string;
}) {
  const ids = useMemo(() => transactions.map((t) => t.id), [transactions]);
  const [expanded, setExpanded] = useLocalParam<string>("tx", "", ids);
  const baseId = useId();
  // Net cash appears twice in the DOM: third on phones (sm:hidden), last from 641px
  // (max-sm:hidden). display:none keeps header and cell order matching at each width.
  const columns = showAccount ? 7 : 6;
  return (
    <TableScroller label="Transactions for this holding" className="max-sm:max-h-[72vh]" overflowCue>
      <table className="data-table is-flush pin-first has-sticky-head">
        <caption className="sr-only">Ledger events for this holding, newest first. Expand a date for full precision and the source reference.</caption>
        <thead>
          <tr>
            <th scope="col">Date</th>
            <th scope="col" className="is-left sm:hidden">
              Activity
            </th>
            <th scope="col" className="sm:hidden">
              Net cash (GBP)
            </th>
            {showAccount ? (
              <th scope="col" className="is-left">
                Account
              </th>
            ) : null}
            <th scope="col" className="max-sm:hidden">
              Activity
            </th>
            <th scope="col">Quantity</th>
            <th scope="col">Trade price</th>
            <th scope="col" className="max-sm:hidden">
              Net cash (GBP)
            </th>
          </tr>
        </thead>
        <tbody>
          {transactions.map((tx) => {
            const open = expanded === tx.id;
            const detailId = `${baseId}-${tx.id}`;
            const account = accountNames[tx.accountId] ?? "Account";
            return (
              <Fragment key={tx.id}>
                <tr className="is-hoverable">
                  <th scope="row">
                    <ExpandButton expanded={open} onToggle={() => setExpanded(open ? "" : tx.id)} controls={detailId}>
                      <span className="whitespace-nowrap">{formatLocalDate(tx.date)}</span>
                    </ExpandButton>
                  </th>
                  <td className="is-left sm:hidden">{transactionLabel(tx.type)}</td>
                  <td className={`sm:hidden ${tx.amountBase === null ? "text-muted" : ""}`}>{netCash(tx)}</td>
                  {showAccount ? <td className="is-left">{account}</td> : null}
                  <td className="max-sm:hidden">{transactionLabel(tx.type)}</td>
                  <td>{tx.quantity === null || !changesPosition(tx.type) ? <span className="text-muted">—</span> : formatQuantity(tx.quantity, { signed: true })}</td>
                  <td>{tx.price === null || !hasTradePrice(tx.type) ? <span className="text-muted">—</span> : formatPrice(tx.price, tx.currency)}</td>
                  <td className={`max-sm:hidden ${tx.amountBase === null ? "text-muted" : ""}`}>{netCash(tx)}</td>
                </tr>
                {open ? (
                  <tr id={detailId}>
                    <td colSpan={columns} className="!whitespace-normal !bg-paper !text-left">
                      <dl className="grid grid-cols-[repeat(auto-fill,minmax(190px,1fr))] gap-x-6 gap-y-2 py-1 text-compact">
                        {transactionDetailRows(tx, account).map((row) => (
                          <div key={row.key} className="min-w-0">
                            <dt className="text-legend text-muted">{row.label}</dt>
                            <dd className="m-0 break-words tabular-nums">{row.value}</dd>
                          </div>
                        ))}
                      </dl>
                      <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
                        <Link href={withLedgerEvent(transactionsHref, tx.id)} className="link-action">
                          Open this event in Transactions ↗
                        </Link>
                        <Link href={transactionsHref} className="link-action">
                          All transactions for this holding ↗
                        </Link>
                      </p>
                    </td>
                  </tr>
                ) : (
                  <tr id={detailId} hidden />
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </TableScroller>
  );
}
