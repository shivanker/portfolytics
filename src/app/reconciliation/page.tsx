import { RunReconciliationButton } from "@/components/RunReconciliationButton";
import { ManualSnapshotForm } from "@/components/ManualSnapshotForm";
import { Nav } from "@/components/Nav";
import { TransferReview } from "@/components/TransferReview";
import { prisma } from "@/lib/prisma";
import { compareNames } from "@/lib/ledger/accounts";
import { requirePageSession } from "@/lib/security/auth";
import { loadTransactions } from "@/lib/ledger/loader";
import { latestPresentedRun } from "@/lib/ledger/reconciliation";
import { loadTransferSection } from "@/lib/ledger/transfer-section";
import { listAccounts } from "@/lib/vault/repos/accounts";
import { evidenceInstrumentIds } from "@/lib/vault/repos/broker-evidence";
import { formatDecimal, formatMoney, formatDate } from "@/lib/ui/format";

/** Private: rendered per request, never cached (docs/PRIVACY_MODEL.md "Rules for code" 2). */
export const dynamic = "force-dynamic";

const statusPresentation = {
  MATCHED: {
    label: "Matched",
    className: "rounded bg-emerald-100 px-2 py-1 text-emerald-900",
  },
  MISMATCHED: {
    label: "Warning",
    className: "rounded bg-amber-100 px-2 py-1 text-amber-900",
  },
  STALE: {
    label: "No evidence",
    className: "rounded bg-slate-200 px-2 py-1 text-slate-700",
  },
} as const;

function formatOptionalDecimal(value: unknown, places = 2) {
  return value === null || value === undefined ? "-" : formatDecimal(value, places);
}

function formatOptionalMoney(value: unknown, currency?: string | null) {
  return value === null || value === undefined ? "-" : formatMoney(value, currency);
}

/** Which ledger an item was compared with: its evidence's day, or the present ledger. */
function ledgerAsOf(through: string | null | undefined) {
  if (through) return `End of ${through} (UTC)`;
  return through === null ? "Now (the evidence has no usable date)" : "Now";
}

export default async function ReconciliationPage() {
  const { user, vault } = await requirePageSession();
  const ledgerRows = loadTransactions(prisma, vault);
  const [latestRun, allAccounts, instruments, ledger] = await Promise.all([
    latestPresentedRun(prisma, vault),
    listAccounts(prisma, vault),
    // Instruments in the user's ledger or broker positions (both decrypted).
    Promise.all([ledgerRows, evidenceInstrumentIds(prisma, vault)]).then(([ledger, evidenced]) =>
      prisma.instrument.findMany({
        where: { id: { in: [...new Set([...ledger.map((tx) => tx.instrumentId).filter((id): id is string => id !== null), ...evidenced])] } },
        orderBy: { name: "asc" },
        select: { id: true, name: true, symbol: true },
      }),
    ),
    ledgerRows,
  ]);
  const transfers = await loadTransferSection(prisma, vault, ledger, new Map(allAccounts.map((account) => [account.id, account.name])));
  const accounts = allAccounts
    .filter((account) => account.isActive)
    .sort((a, b) => compareNames(a.name, b.name))
    .map((account) => ({ id: account.id, name: account.name, currency: account.currency }));
  const latest = latestRun;

  return (
    <>
      <Nav user={user} />
      <main className="mx-auto max-w-7xl px-6 py-8">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-3xl font-semibold">Reconciliation</h1>
            <p className="mt-2 text-slate-600">
              Compare ledger-derived positions and cash against broker snapshots, each as of the
              end of its snapshot&apos;s day.
            </p>
          </div>
          <RunReconciliationButton />
        </div>
        <div className="mt-6">
          <ManualSnapshotForm accounts={accounts} instruments={instruments} />
        </div>
        <section className="mt-6 rounded-lg border border-line bg-panel">
          <div className="border-b border-line px-5 py-4">
            <h2 className="text-lg font-semibold">
              Latest run {latest ? `(${formatDate(latest.createdAt)})` : ""}
            </h2>
          </div>
          <table className="min-w-full text-left text-sm">
            <thead className="bg-paper text-slate-600">
              <tr>
                <th className="px-5 py-3">Status</th>
                <th className="px-5 py-3">Account</th>
                <th className="px-5 py-3">Item</th>
                <th className="px-5 py-3">Ledger</th>
                <th className="px-5 py-3">Broker</th>
                <th className="px-5 py-3">Delta</th>
                <th className="px-5 py-3">Ledger as of</th>
              </tr>
            </thead>
            <tbody>
              {latest?.items.map((item, index) => {
                const presentation = statusPresentation[item.status];
                return (
                  <tr className="border-t border-line" key={index}>
                  <td className="px-5 py-3">
                    <span className={presentation.className}>
                      {presentation.label}
                    </span>
                  </td>
                  <td className="px-5 py-3">{item.account?.name ?? ""}</td>
                  <td className="px-5 py-3">{item.instrument?.name ?? item.currency ?? item.kind}</td>
                  <td className="px-5 py-3">
                    {item.kind === "CASH"
                      ? formatOptionalMoney(item.ledgerAmount, item.currency)
                      : formatOptionalDecimal(item.ledgerQuantity, 6)}
                  </td>
                  <td className="px-5 py-3">
                    {item.kind === "CASH"
                      ? formatOptionalMoney(item.brokerAmount, item.currency)
                      : formatOptionalDecimal(item.brokerQuantity, 6)}
                  </td>
                  <td className="px-5 py-3">
                    {item.kind === "CASH"
                      ? formatOptionalMoney(item.deltaAmount, item.currency)
                      : formatOptionalDecimal(item.deltaQuantity, 6)}
                  </td>
                  <td className="px-5 py-3">{ledgerAsOf(item.ledgerThrough)}</td>
                </tr>
                );
              })}
              {!latest ? (
                <tr>
                  <td className="px-5 py-8 text-center text-slate-500" colSpan={7}>
                    No reconciliation run yet.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </section>
        <TransferReview section={transfers} />
      </main>
    </>
  );
}
