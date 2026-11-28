import type { PrismaClient } from "@prisma/client";
import { ReconciliationItemKind, ReconciliationStatus } from "@prisma/client";
import { D, Decimal, isEffectivelyZero } from "@/lib/decimal";
import { withAccounts } from "@/lib/ledger/accounts";
import { getLedgerHoldings } from "@/lib/ledger/holdings";
import type { VaultContext } from "@/lib/vault/context";

const tolerance = {
  quantity: "0.000001",
  cash: "0.01"
};

type ReconciliationDraft = {
  accountId: string;
  brokerSnapshotSetId?: string;
  instrumentId?: string;
  kind: ReconciliationItemKind;
  currency?: string;
  ledgerQuantity?: Decimal;
  brokerQuantity?: Decimal;
  ledgerAmount?: Decimal;
  brokerAmount?: Decimal;
  deltaQuantity?: Decimal;
  deltaAmount?: Decimal;
  status: ReconciliationStatus;
};

export async function runReconciliation(prisma: PrismaClient, vault: VaultContext) {
  const userId = vault.userId;
  const ledger = await getLedgerHoldings(prisma, vault);
  const latestPositionSets = await prisma.brokerSnapshotSet.findMany({
    where: { userId, positionsComplete: true },
    orderBy: [
      { accountId: "asc" },
      { asOf: "desc" },
      { createdAt: "desc" },
      { id: "desc" }
    ],
    distinct: ["accountId"],
    include: { positions: true }
  });
  const latestCashSets = await prisma.brokerSnapshotSet.findMany({
    where: { userId, cashComplete: true },
    orderBy: [
      { accountId: "asc" },
      { asOf: "desc" },
      { createdAt: "desc" },
      { id: "desc" }
    ],
    distinct: ["accountId"],
    include: { cashBalances: true }
  });

  const items: ReconciliationDraft[] = [];
  const positionSetsByAccount = new Map(
    latestPositionSets.map((set) => [set.accountId, set])
  );
  const cashSetsByAccount = new Map(latestCashSets.map((set) => [set.accountId, set]));

  for (const set of latestPositionSets) {
    const ledgerByInstrument = new Map(
      ledger.holdings
        .filter((holding) => holding.accountId === set.accountId)
        .map((holding) => [holding.instrumentId, holding])
    );

    for (const broker of set.positions) {
      const ledgerHolding = ledgerByInstrument.get(broker.instrumentId);
      ledgerByInstrument.delete(broker.instrumentId);
      const ledgerQuantity = ledgerHolding?.quantity ?? new Decimal(0);
      const brokerQuantity = D(broker.quantity);
      const deltaQuantity = ledgerQuantity.minus(brokerQuantity);
      items.push({
        accountId: set.accountId,
        brokerSnapshotSetId: set.id,
        instrumentId: broker.instrumentId,
        kind: ReconciliationItemKind.POSITION,
        ledgerQuantity,
        brokerQuantity,
        deltaQuantity,
        status: isEffectivelyZero(deltaQuantity, tolerance.quantity)
          ? ReconciliationStatus.MATCHED
          : ReconciliationStatus.MISMATCHED
      });
    }

    for (const missingBroker of ledgerByInstrument.values()) {
      items.push({
        accountId: set.accountId,
        brokerSnapshotSetId: set.id,
        instrumentId: missingBroker.instrumentId,
        kind: ReconciliationItemKind.POSITION,
        ledgerQuantity: missingBroker.quantity,
        brokerQuantity: new Decimal(0),
        deltaQuantity: missingBroker.quantity,
        status: isEffectivelyZero(missingBroker.quantity, tolerance.quantity)
          ? ReconciliationStatus.MATCHED
          : ReconciliationStatus.MISMATCHED
      });
    }
  }

  for (const holding of ledger.holdings) {
    if (positionSetsByAccount.has(holding.accountId)) continue;
    items.push({
      accountId: holding.accountId,
      instrumentId: holding.instrumentId,
      kind: ReconciliationItemKind.POSITION,
      ledgerQuantity: holding.quantity,
      status: ReconciliationStatus.STALE
    });
  }

  for (const set of latestCashSets) {
    const ledgerByCurrency = new Map(
      ledger.cash
        .filter((cash) => cash.accountId === set.accountId)
        .map((cash) => [cash.currency, cash])
    );

    for (const broker of set.cashBalances) {
      const ledgerCash = ledgerByCurrency.get(broker.currency);
      ledgerByCurrency.delete(broker.currency);
      const ledgerAmount = ledgerCash?.balance ?? new Decimal(0);
      const brokerAmount = D(broker.balance);
      const deltaAmount = ledgerAmount.minus(brokerAmount);
      items.push({
        accountId: set.accountId,
        brokerSnapshotSetId: set.id,
        kind: ReconciliationItemKind.CASH,
        currency: broker.currency,
        ledgerAmount,
        brokerAmount,
        deltaAmount,
        status: isEffectivelyZero(deltaAmount, tolerance.cash)
          ? ReconciliationStatus.MATCHED
          : ReconciliationStatus.MISMATCHED
      });
    }

    for (const missingBroker of ledgerByCurrency.values()) {
      items.push({
        accountId: set.accountId,
        brokerSnapshotSetId: set.id,
        kind: ReconciliationItemKind.CASH,
        currency: missingBroker.currency,
        ledgerAmount: missingBroker.balance,
        brokerAmount: new Decimal(0),
        deltaAmount: missingBroker.balance,
        status: isEffectivelyZero(missingBroker.balance, tolerance.cash)
          ? ReconciliationStatus.MATCHED
          : ReconciliationStatus.MISMATCHED
      });
    }
  }

  for (const cash of ledger.cash) {
    if (cashSetsByAccount.has(cash.accountId)) continue;
    items.push({
      accountId: cash.accountId,
      kind: ReconciliationItemKind.CASH,
      currency: cash.currency,
      ledgerAmount: cash.balance,
      status: ReconciliationStatus.STALE
    });
  }

  const status = items.some((item) => item.status === ReconciliationStatus.MISMATCHED)
    ? ReconciliationStatus.MISMATCHED
    : items.some((item) => item.status === ReconciliationStatus.STALE)
      ? ReconciliationStatus.STALE
      : ReconciliationStatus.MATCHED;

  const run = await prisma.reconciliationRun.create({
    data: {
      userId,
      status,
      tolerance,
      items: {
        create: items.map((item) => ({
          accountId: item.accountId,
          brokerSnapshotSetId: item.brokerSnapshotSetId,
          instrumentId: item.instrumentId,
          kind: item.kind,
          currency: item.currency,
          ledgerQuantity: item.ledgerQuantity?.toString(),
          brokerQuantity: item.brokerQuantity?.toString(),
          ledgerAmount: item.ledgerAmount?.toString(),
          brokerAmount: item.brokerAmount?.toString(),
          deltaQuantity: item.deltaQuantity?.toString(),
          deltaAmount: item.deltaAmount?.toString(),
          status: item.status
        }))
      }
    },
    include: { items: { include: { instrument: true } } }
  });
  return { ...run, items: await withAccounts(prisma, vault, run.items) };
}
