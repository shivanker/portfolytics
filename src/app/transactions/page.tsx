import Link from "next/link";
import { Nav } from "@/components/Nav";
import { loadTransactionsView, parseLedgerEvent, parseTransactionFilter, TRANSACTIONS_PAGE_LIMIT } from "@/lib/ledger/transaction-filter";
import { prisma } from "@/lib/prisma";
import { requirePageSession } from "@/lib/security/auth";
import { formatDate, formatMoney } from "@/lib/ui/format";

export const dynamic = "force-dynamic";

const SOURCE_LABELS: Record<string, string> = { CSV: "CSV import", MANUAL: "Manual entry" };

/**
 * The ledger's transactions, newest first. Optional `instrument` (the user's instrument token) and `accountId` narrow it to
 * one holding (the holding detail links here); `event` names one ledger event, shown on
 * arrival with its date, account and source even when it is older than the rows listed. All
 * are scoped to the signed-in user.
 */
export default async function TransactionsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { user, vault } = await requirePageSession();
  const params = await searchParams;
  const input = parseTransactionFilter(params);
  const { filter, transactions, event, eventListed, eventMissing } = await loadTransactionsView(prisma, vault, input, parseLedgerEvent(params));

  return (
    <>
      <Nav user={user} />
      <main className="mx-auto max-w-7xl px-6 py-8">
        <h1 className="text-3xl font-semibold">Transactions</h1>
        {filter.active ? (
          <div className="mt-4 flex flex-wrap items-center gap-2 text-sm" role="group" aria-label="Active filter">
            <span className="text-muted">Filtered to</span>
            {filter.instrument ? (
              <span className="rounded-full border border-line bg-panel px-3 py-1">
                <span className="text-muted">Holding: </span>
                {filter.instrument.label}
              </span>
            ) : null}
            {filter.account ? (
              <span className="rounded-full border border-line bg-panel px-3 py-1">
                <span className="text-muted">Account: </span>
                {filter.account.label}
              </span>
            ) : null}
            <Link href="/transactions" className="link-action">
              Clear filter
            </Link>
          </div>
        ) : null}
        {event ? (
          <section className="mt-4 rounded-lg border border-wash-line bg-wash px-5 py-4" aria-labelledby="selected-event">
            <h2 id="selected-event" className="text-base font-semibold">
              Selected ledger event
            </h2>
            <dl className="mt-2 grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-x-6 gap-y-2 text-sm">
              <div>
                <dt className="text-muted">Date</dt>
                <dd className="m-0 font-medium">{formatDate(event.tradeDate)}</dd>
              </div>
              <div>
                <dt className="text-muted">Account</dt>
                <dd className="m-0 font-medium">{event.account.name}</dd>
              </div>
              <div>
                <dt className="text-muted">Source</dt>
                <dd className="m-0 font-medium">{SOURCE_LABELS[event.source] ?? event.source}</dd>
              </div>
              <div>
                <dt className="text-muted">Type</dt>
                <dd className="m-0">{event.type}</dd>
              </div>
              <div>
                <dt className="text-muted">Instrument</dt>
                <dd className="m-0">{event.instrument ? `${event.instrument.name}${event.instrument.symbol ? ` (${event.instrument.symbol})` : ""}` : "-"}</dd>
              </div>
              <div>
                <dt className="text-muted">Amount</dt>
                <dd className="m-0">{formatMoney(event.amount, event.currency)}</dd>
              </div>
              <div>
                <dt className="text-muted">Source reference</dt>
                <dd className="m-0 break-all">{event.externalId ?? "-"}</dd>
              </div>
              <div>
                <dt className="text-muted">Event ID</dt>
                <dd className="m-0 break-all">{event.id}</dd>
              </div>
            </dl>
            <p className="mt-2 text-sm text-muted">
              {eventListed
                ? "It is highlighted in the list below."
                : `It is not among the ${transactions.length === TRANSACTIONS_PAGE_LIMIT ? `${TRANSACTIONS_PAGE_LIMIT} most recent rows` : "rows"} listed below${filter.active ? " for this filter" : ""}.`}
            </p>
          </section>
        ) : eventMissing ? (
          <p className="mt-4 rounded-lg border border-line bg-panel px-5 py-3 text-sm text-muted" role="status">
            No event with that reference in your ledger.
          </p>
        ) : null}
        <section className="mt-6 overflow-hidden rounded-lg border border-line bg-panel">
          <table className="min-w-full text-left text-sm">
            <thead className="bg-paper text-slate-600">
              <tr>
                <th className="px-5 py-3">Date</th>
                <th className="px-5 py-3">Account</th>
                <th className="px-5 py-3">Type</th>
                <th className="px-5 py-3">Instrument</th>
                <th className="px-5 py-3">Amount</th>
                <th className="px-5 py-3">Source</th>
              </tr>
            </thead>
            <tbody>
              {transactions.map((tx) => (
                <tr className={`border-t border-line ${event?.id === tx.id ? "bg-wash" : ""}`} key={tx.id} aria-current={event?.id === tx.id ? "true" : undefined}>
                  <td className="px-5 py-3">{formatDate(tx.tradeDate)}</td>
                  <td className="px-5 py-3">{tx.account.name}</td>
                  <td className="px-5 py-3">{tx.type}</td>
                  <td className="px-5 py-3">{tx.instrument?.name ?? "-"}</td>
                  <td className="px-5 py-3">{formatMoney(tx.amount, tx.currency)}</td>
                  <td className="px-5 py-3">{tx.source}</td>
                </tr>
              ))}
              {transactions.length === 0 ? (
                <tr className="border-t border-line">
                  <td colSpan={6} className="px-5 py-6 text-center text-muted">
                    {filter.active ? "No transactions match this filter." : "No transactions yet."}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </section>
      </main>
    </>
  );
}
