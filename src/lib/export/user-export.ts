import type { PrismaClient } from "@prisma/client";
import { accountView, withAccounts } from "@/lib/ledger/accounts";
import { institutionNames } from "@/lib/ledger/institutions";
import type { VaultContext } from "@/lib/vault/context";
import { listAccounts } from "@/lib/vault/repos/accounts";

export async function buildUserExport(prisma: PrismaClient, vault: VaultContext) {
  const userId = vault.userId;
  const [
    user,
    accounts,
    transactions,
    instruments,
    aliases,
    importBatches,
    reconciliationRuns
  ] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, baseCurrency: true, role: true, createdAt: true }
    }),
    listAccounts(prisma, vault),
    prisma.transaction.findMany({ where: { userId }, include: { instrument: true } }).then((rows) => withAccounts(prisma, vault, rows)),
    prisma.instrument.findMany({ where: { transactions: { some: { userId } } } }),
    prisma.instrumentAlias.findMany({
      where: { instrument: { transactions: { some: { userId } } } }
    }),
    prisma.importBatch.findMany({ where: { userId }, include: { rows: true } }),
    prisma.reconciliationRun.findMany({ where: { userId }, include: { items: true } })
  ]);

  const names = await institutionNames(prisma, accounts.map((account) => account.institutionSlug));
  return {
    exportedAt: new Date().toISOString(),
    user,
    accounts: accounts.map((account) => ({ ...accountView(account), institution: { slug: account.institutionSlug, name: names.get(account.institutionSlug) ?? account.institutionSlug } })),
    transactions,
    instruments,
    aliases,
    importBatches,
    reconciliationRuns
  };
}
