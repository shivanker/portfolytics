import type { PrismaClient } from "@prisma/client";

export async function buildUserExport(prisma: PrismaClient, userId: string) {
  const [
    user,
    accounts,
    brokerConnections,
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
    prisma.account.findMany({ where: { userId }, include: { institution: true } }),
    prisma.brokerConnection.findMany({
      where: { userId },
      select: {
        id: true,
        institutionId: true,
        method: true,
        status: true,
        displayName: true,
        externalId: true,
        lastSyncedAt: true,
        createdAt: true,
        updatedAt: true
      }
    }),
    prisma.transaction.findMany({ where: { userId }, include: { account: true, instrument: true } }),
    prisma.instrument.findMany({ where: { transactions: { some: { userId } } } }),
    prisma.instrumentAlias.findMany({
      where: { instrument: { transactions: { some: { userId } } } }
    }),
    prisma.importBatch.findMany({ where: { userId }, include: { rows: true } }),
    prisma.reconciliationRun.findMany({ where: { userId }, include: { items: true } })
  ]);

  return {
    exportedAt: new Date().toISOString(),
    user,
    accounts,
    brokerConnections,
    transactions,
    instruments,
    aliases,
    importBatches,
    reconciliationRuns
  };
}
