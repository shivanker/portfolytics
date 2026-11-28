/**
 * The signed-in user's data as JSON, decrypted through the vault (WP5b finishes the export:
 * broker evidence and reconciliation are still read as stored).
 */
import type { PrismaClient } from "@prisma/client";
import { accountView, withAccounts } from "@/lib/ledger/accounts";
import { institutionNames } from "@/lib/ledger/institutions";
import type { VaultContext } from "@/lib/vault/context";
import { listAccounts } from "@/lib/vault/repos/accounts";
import { listImportBatchesWithRows } from "@/lib/vault/repos/import-batches";
import { listLedger } from "@/lib/vault/repos/transactions";
import { listReconciliationRuns } from "@/lib/vault/repos/reconciliation-runs";

export async function buildUserExport(prisma: PrismaClient, vault: VaultContext) {
  const userId = vault.userId;
  const [user, accounts, ledger, importBatches, reconciliationRuns] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, baseCurrency: true, role: true, createdAt: true }
    }),
    listAccounts(prisma, vault),
    listLedger(prisma, vault),
    listImportBatchesWithRows(prisma, vault),
    listReconciliationRuns(prisma, vault)
  ]);

  // The instruments the ledger refers to, from the shared catalogue.
  const instrumentIds = [...new Set(ledger.map((tx) => tx.instrumentId).filter((id): id is string => id !== null))];
  const [instruments, aliases, names] = await Promise.all([
    instrumentIds.length ? prisma.instrument.findMany({ where: { id: { in: instrumentIds } } }) : Promise.resolve([]),
    instrumentIds.length ? prisma.instrumentAlias.findMany({ where: { instrumentId: { in: instrumentIds } } }) : Promise.resolve([]),
    institutionNames(prisma, accounts.map((account) => account.institutionSlug))
  ]);
  const instrumentById = new Map(instruments.map((instrument) => [instrument.id, instrument]));
  const transactions = (await withAccounts(prisma, vault, ledger)).map(({ userId: _userId, ...tx }) => {
    void _userId;
    return { ...tx, instrument: tx.instrumentId ? instrumentById.get(tx.instrumentId) ?? null : null };
  });

  return {
    exportedAt: new Date().toISOString(),
    user,
    accounts: accounts.map((account) => ({ ...accountView(account), institution: { slug: account.institutionSlug, name: names.get(account.institutionSlug) ?? account.institutionSlug } })),
    transactions,
    instruments,
    aliases,
    importBatches: importBatches.map(({ userId: _userId, ...batch }) => {
      void _userId;
      return batch;
    }),
    reconciliationRuns: reconciliationRuns.map(({ userId: _userId, ...run }) => {
      void _userId;
      return run;
    })
  };
}
