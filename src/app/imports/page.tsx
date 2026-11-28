import { ImportForm } from "@/components/ImportForm";
import { Nav } from "@/components/Nav";
import { prisma } from "@/lib/prisma";
import { requirePageSession } from "@/lib/security/auth";
import { listImportBatches } from "@/lib/vault/repos/import-batches";
import { formatDate } from "@/lib/ui/format";

/** Private: rendered per request, never cached (docs/PRIVACY_MODEL.md "Rules for code" 2). */
export const dynamic = "force-dynamic";

export default async function ImportsPage() {
  const { user, vault } = await requirePageSession();
  const batches = await listImportBatches(prisma, vault, { take: 20 });

  return (
    <>
      <Nav user={user} />
      <main className="mx-auto max-w-7xl px-6 py-8">
        <h1 className="text-3xl font-semibold">Imports</h1>
        <p className="mt-2 text-slate-600">
          Preview runs the same dedupe/conflict engine as commit, without writing ledger transactions.
        </p>
        <div className="mt-6">
          <ImportForm />
        </div>
        <section className="mt-8 rounded-lg border border-line bg-panel">
          <div className="border-b border-line px-5 py-4">
            <h2 className="text-lg font-semibold">Recent batches</h2>
          </div>
          <table className="min-w-full text-left text-sm">
            <thead className="bg-paper text-slate-600">
              <tr>
                <th className="px-5 py-3">Created</th>
                <th className="px-5 py-3">File</th>
                <th className="px-5 py-3">Status</th>
                <th className="px-5 py-3">New</th>
                <th className="px-5 py-3">Dupes</th>
                <th className="px-5 py-3">Conflicts</th>
              </tr>
            </thead>
            <tbody>
              {batches.map((batch) => (
                <tr className="border-t border-line" key={batch.id}>
                  <td className="px-5 py-3">{formatDate(batch.createdAt)}</td>
                  <td className="px-5 py-3">{batch.filename ?? "-"}</td>
                  <td className="px-5 py-3">{batch.status}</td>
                  <td className="px-5 py-3">{batch.insertedCount}</td>
                  <td className="px-5 py-3">{batch.duplicateCount}</td>
                  <td className="px-5 py-3">{batch.conflictCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </main>
    </>
  );
}
