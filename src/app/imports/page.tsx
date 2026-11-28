import { ImportBatchStatus } from "@prisma/client";
import { BrokerGuides } from "@/components/BrokerGuides";
import { ImportForm } from "@/components/ImportForm";
import { Nav } from "@/components/Nav";
import { DiscardImportButton } from "@/components/DiscardImportButton";
import { RollbackImportButton } from "@/components/RollbackImportButton";
import { compareNames } from "@/lib/ledger/accounts";
import { institutionName, institutionNames } from "@/lib/ledger/institutions";
import { prisma } from "@/lib/prisma";
import { requirePageSession } from "@/lib/security/auth";
import { listAccounts } from "@/lib/vault/repos/accounts";
import { loadImportsPageData } from "@/lib/import/imports-page";
import { formatDate } from "@/lib/ui/format";

/** Private: rendered per request, never cached (docs/PRIVACY_MODEL.md "Rules for code" 2). */
export const dynamic = "force-dynamic";

const STATUS_LABEL: Record<ImportBatchStatus, string> = {
  STAGED: "Previewed, not committed",
  COMMITTED: "Committed",
  ROLLED_BACK: "Rolled back",
  FAILED: "Failed"
};

export default async function ImportsPage() {
  const { user, vault } = await requirePageSession();
  const [{ recent: batches, staged, unimported, storage }, accounts, catalogue] = await Promise.all([
    loadImportsPageData(prisma, vault),
    listAccounts(prisma, vault),
    prisma.institution.findMany({ orderBy: { name: "asc" }, select: { slug: true, name: true } })
  ]);
  const names = await institutionNames(prisma, accounts.map((account) => account.institutionSlug));
  const accountOptions = accounts
    .filter((account) => account.isActive)
    .sort((a, b) => compareNames(a.name, b.name))
    .map((account) => ({
      id: account.id,
      name: account.name,
      institutionSlug: account.institutionSlug,
      institution: institutionName(names, account.institutionSlug),
      currency: account.currency
    }));

  return (
    <>
      <Nav user={user} />
      <main className="mx-auto max-w-7xl px-6 py-8">
        <h1 className="text-3xl font-semibold">Imports</h1>
        <p className="mt-2 text-slate-600">
          Preview runs the same checks as commit without writing to the ledger: which rows are new, which are already there, which conflict with a
          stored row (never overwritten), and which the importer holds out, with the reason.
        </p>
        <div className="mt-6">
          <BrokerGuides />
        </div>
        <div className="mt-6">
          <ImportForm accounts={accountOptions} institutions={catalogue} baseCurrency={user.baseCurrency} />
        </div>
        {staged.length ? (
          <section className="mt-8 rounded-lg border border-line bg-panel" aria-labelledby="staged-imports">
            <div className="border-b border-line px-5 py-4">
              <h2 className="text-lg font-semibold" id="staged-imports">
                Previews not committed
              </h2>
              <p className="mt-1 text-sm text-slate-600">
                Every preview you have not committed, however old. Discarding one deletes it and its uploaded file; the ledger is not changed. ({storage.staged} of
                at most {storage.maxStaged}.)
              </p>
            </div>
            <ul className="divide-y divide-line text-sm">
              {staged.map((batch) => (
                <li className="flex flex-wrap items-center gap-4 px-5 py-3" key={batch.id}>
                  <span>{formatDate(batch.createdAt)}</span>
                  <span className="flex-1">{batch.filename ?? "-"}</span>
                  <span className="tabular-nums">{batch.insertedCount} new</span>
                  <DiscardImportButton batchId={batch.id} />
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {unimported.length ? (
          <section className="mt-8 rounded-lg border border-line bg-panel" aria-labelledby="unimported-uploads">
            <div className="border-b border-line px-5 py-4">
              <h2 className="text-lg font-semibold" id="unimported-uploads">
                Uploads that were not imported
              </h2>
              <p className="mt-1 text-sm text-slate-600">Files that could not be read, or whose preview never finished. Nothing in your ledger uses them; delete them when you no longer need them.</p>
            </div>
            <ul className="divide-y divide-line text-sm">
              {unimported.map((upload) => (
                <li className="flex flex-wrap items-center gap-4 px-5 py-3" key={upload.id}>
                  <span>{formatDate(upload.createdAt)}</span>
                  <span>{upload.sourceRef ?? "-"}</span>
                  <span className="flex-1 text-slate-600">{upload.replayStatus === "FAILED" ? (upload.errorMessage ?? "Could not be read.") : "The preview did not finish."}</span>
                  <DiscardImportButton
                    batchId={upload.id}
                    path={`/api/uploads/${encodeURIComponent(upload.id)}/delete`}
                    question="Delete this uploaded file? The ledger is not changed."
                    failure="The upload could not be deleted."
                    action="Delete"
                  />
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        <section className="mt-8 rounded-lg border border-line bg-panel">
          <div className="border-b border-line px-5 py-4">
            <h2 className="text-lg font-semibold">Recent imports</h2>
            <p className="mt-1 text-sm text-slate-600">
              Stored uploads: {Math.ceil(storage.usedBytes / (1024 * 1024))} MB of {Math.round(storage.maxBytes / (1024 * 1024))} MB.
            </p>
          </div>
          <div className="overflow-x-auto">
            <table className="min-w-full text-left text-sm">
              <thead className="bg-paper text-slate-600">
                <tr>
                  <th className="px-5 py-3">Created</th>
                  <th className="px-5 py-3">File</th>
                  <th className="px-5 py-3">Status</th>
                  <th className="px-5 py-3">New</th>
                  <th className="px-5 py-3">Already in ledger</th>
                  <th className="px-5 py-3">Conflicts</th>
                  <th className="px-5 py-3">Held out</th>
                  <th className="px-5 py-3"></th>
                </tr>
              </thead>
              <tbody>
                {batches.map((batch) => (
                  <tr className="border-t border-line" key={batch.id}>
                    <td className="px-5 py-3">{formatDate(batch.createdAt)}</td>
                    <td className="px-5 py-3">{batch.filename ?? "-"}</td>
                    <td className="px-5 py-3">{STATUS_LABEL[batch.status]}</td>
                    <td className="px-5 py-3 tabular-nums">{batch.insertedCount}</td>
                    <td className="px-5 py-3 tabular-nums">{batch.duplicateCount}</td>
                    <td className="px-5 py-3 tabular-nums">{batch.conflictCount}</td>
                    <td className="px-5 py-3 tabular-nums">{batch.heldOutCount}</td>
                    <td className="px-5 py-3">
                      {batch.status === ImportBatchStatus.COMMITTED ? (
                        <RollbackImportButton batchId={batch.id} />
                      ) : batch.status === ImportBatchStatus.STAGED ? (
                        <DiscardImportButton batchId={batch.id} />
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </main>
    </>
  );
}
